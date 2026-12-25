/**
 * The zero-diff command and connections outside the personal space, on a
 * real Postgres.
 *
 * The rules before the access view read a user's connections in the
 * personal space only (`listConnectedServiceIds` in `before-access-view.ts`,
 * the one documented exception to "do not edit these rules"), as today's
 * code does. So a user who holds a service only in an organization is no
 * difference: neither side reads that row, and the run passes.
 *
 * The controls prove the exception hides nothing it should not. Each plants
 * a real change on today's side only, by replacing the conditions of
 * `space.ts`, which is the code under comparison and which the before rules
 * do not read (their condition is written out, so a plant here moves
 * today's side only):
 *
 * - a personal user's own connection that today's code stops reading is
 *   listed before only, and the run FAILs;
 * - a row outside the personal space that today's code reads (the personal
 *   filter ignored) is listed now only, and the run FAILs.
 *
 * Asserted on the printed lines and the exit code, and, for which names
 * differ, on both sides' listings for the one user.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { connectedAccounts, mcpServers, organizationMembers, tools, type Database } from "@datatorag-mcp/db";
import { getTestDb, insertTestUser, isDockerAvailable, stopTestDb } from "../../test-utils/db";
import { seedConnection, seedOrganization } from "../../test-utils/seed-connection";

vi.mock("../../lib/posthog-server", () => ({ getPosthog: () => null, shutdownPosthog: vi.fn() }));
vi.mock("../../lib/slack", () => ({ sendSlack: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../lib/brevo", () => ({ isInternalEmail: () => false }));

/** What today's side is made to do wrong, in one test at a time. */
const plant = vi.hoisted(() => ({
  /** Today's code reads every row of the user, whatever its organization. */
  ignoreSpace: false,
  /** Today's code reads none of this user's rows. */
  dropPersonalOf: undefined as string | undefined,
}));
vi.mock("./space", async (orig) => {
  const real = await orig<typeof import("./space")>();
  const { eq, sql } = await import("drizzle-orm");
  const db = await import("@datatorag-mcp/db");
  return {
    ...real,
    personalAccountsOf: (userId: string) => {
      if (plant.dropPersonalOf === userId) return sql`false`;
      return plant.ignoreSpace ? eq(db.connectedAccounts.userId, userId) : real.personalAccountsOf(userId);
    },
    personalConnectionsOf: (userId: string) => {
      if (plant.dropPersonalOf === userId) return sql`false`;
      return plant.ignoreSpace ? eq(db.serviceConnections.userId, userId) : real.personalConnectionsOf(userId);
    },
  };
});

const { zeroDiffCommand, listedForUser } = await import("./zero-diff");
const { REGISTRY_CLASSIFICATION } = await import("../playground/registry-snapshot");
const { CONNECTOR_REGISTRY } = await import("../connectors/registry");
const { NAMESPACE_SEPARATOR } = await import("../plugin-manager");
const { RESTRICTED_PLUGIN_TOOLS } = await import("./restricted-tools");

const GOOGLE = "google-workspace";
const ATLASSIAN = "atlassian";
const NOTION = "notion";
const SLUG = { [GOOGLE]: "gws-mcp", [ATLASSIAN]: "atlassian-mcp", [NOTION]: "notion-mcp" } as const;

const ofSlug = (slug: string) => (name: string) => name.startsWith(`${slug}${NAMESPACE_SEPARATOR}`);
/** The registry tools a holder of the service is listed. Nobody here is on
 * the gws_run allowlist or is staff, so a restricted plugin tool (gws_run,
 * or one served to staff only) is listed to no one. */
const toolsOf = (service: keyof typeof SLUG) =>
  REGISTRY_CLASSIFICATION.map(([n]) => n).filter((n) => ofSlug(SLUG[service])(n) && !RESTRICTED_PLUGIN_TOOLS.has(n));
const GOOGLE_TOOLS = toolsOf(GOOGLE).length;
const ATLASSIAN_TOOLS = toolsOf(ATLASSIAN).length;
const NOTION_TOOLS = toolsOf(NOTION).length;

/** One active server per plugin the snapshot names and per connector, and
 * one tool row per snapshot entry. */
async function seedRegistry(db: Database) {
  const slugs = new Set<string>(REGISTRY_CLASSIFICATION.map(([name]) => name.slice(0, name.indexOf(NAMESPACE_SEPARATOR))));
  for (const c of CONNECTOR_REGISTRY) slugs.add(c.pluginSlug);
  const ids = new Map<string, string>();
  let port = 44000;
  for (const slug of slugs) {
    const [row] = await db.insert(mcpServers).values({ slug, name: slug, containerPort: port++, status: "active" }).returning({ id: mcpServers.id });
    ids.set(slug, row.id);
  }
  await db.insert(tools).values(
    REGISTRY_CLASSIFICATION.map(([namespacedName]) => {
      const slug = namespacedName.slice(0, namespacedName.indexOf(NAMESPACE_SEPARATOR));
      return { mcpServerId: ids.get(slug)!, name: namespacedName.slice(slug.length + NAMESPACE_SEPARATOR.length), namespacedName };
    })
  );
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

describe.skipIf(!isDockerAvailable())("the zero-diff command and rows outside the personal space", () => {
  let db: Database;
  let orgId: string;
  const savedList = process.env.GWS_RUN_ALLOWED_ACCOUNTS;
  const named: string[] = [];
  /** Holds Google, Atlassian, and Notion, all in the personal space. */
  let personal: string;
  /** Holds Google, in an organization only. */
  let orgOnly: string;
  /** Holds Notion in the personal space and Atlassian in an organization. */
  let member: string;
  /** Holds Atlassian in an organization, as a connection with no account row. */
  let orgLegacy: string;
  /** Holds Google in an organization, and Notion in the personal space as a
   * connection with no account row. */
  let mixedLegacy: string;

  /** A connection with no account row: the kind the connected set falls
   * back to when the user has no account row. */
  async function seedLegacy(userId: string, service: string, organizationId: string | null) {
    const { connectionId } = await seedConnection(db, { userId, service, email: `legacy-${service}-${userId}@example.test`, organizationId });
    await db.delete(connectedAccounts).where(eq(connectedAccounts.serviceConnectionId, connectionId));
  }

  const connect = (userId: string, service: string, organizationId: string | null = null) =>
    seedConnection(db, { userId, service, email: `${service}-${userId}@example.test`, organizationId });

  /** Runs the command; `text` is every line it printed. */
  async function run() {
    const lines: string[] = [];
    const code = await zeroDiffCommand(db, [], { log: (l) => lines.push(l), error: (l) => lines.push(l) });
    const value = (prefix: string) => lines.find((l) => l.startsWith(`access zero-diff: ${prefix} `))?.slice(`access zero-diff: ${prefix} `.length);
    return { code, lines, value, verdict: lines.at(-1), text: lines.join("\n") };
  }

  const expectNoOneNamed = (text: string) => {
    for (const value of named) expect(text).not.toContain(value);
    expect(text).not.toContain("@");
    expect(text).not.toMatch(UUID);
  };

  beforeAll(async () => {
    delete process.env.GWS_RUN_ALLOWED_ACCOUNTS;
    db = await getTestDb();
    await seedRegistry(db);
    // An organizations row, and connections that point at it, written
    // directly: no code under comparison wrote them. Each holder joined
    // first and connected there afterwards, so the command's own check on
    // such rows has nothing to say here
    // (`zero-diff.space-rows.db.test.ts` is where it does).
    orgId = await seedOrganization(db);

    personal = await insertTestUser(db);
    orgOnly = await insertTestUser(db);
    member = await insertTestUser(db);
    orgLegacy = await insertTestUser(db);
    mixedLegacy = await insertTestUser(db);
    await db.insert(organizationMembers).values([orgOnly, member, orgLegacy, mixedLegacy].map((userId) => ({ organizationId: orgId, userId, role: "member" as const })));

    for (const service of [GOOGLE, ATLASSIAN, NOTION]) await connect(personal, service);
    await connect(orgOnly, GOOGLE, orgId);
    await connect(member, NOTION);
    await connect(member, ATLASSIAN, orgId);
    await seedLegacy(orgLegacy, ATLASSIAN, orgId);
    await connect(mixedLegacy, GOOGLE, orgId);
    await seedLegacy(mixedLegacy, NOTION, null);

    for (const id of [personal, orgOnly, member, orgLegacy, mixedLegacy]) named.push(id, `test-${id}@example.com`);
  }, 120_000);

  afterAll(async () => {
    if (savedList === undefined) delete process.env.GWS_RUN_ALLOWED_ACCOUNTS;
    else process.env.GWS_RUN_ALLOWED_ACCOUNTS = savedList;
    await stopTestDb();
  });

  it("has something to hide or show: every service here lists tools", () => {
    expect(GOOGLE_TOOLS).toBeGreaterThan(0);
    expect(ATLASSIAN_TOOLS).toBeGreaterThan(0);
    expect(NOTION_TOOLS).toBeGreaterThan(0);
  });

  it("passes while users hold services only in an organization", async () => {
    const { code, lines, value, verdict } = await run();
    expect(lines[0]).toBe("access zero-diff: users checked 5");
    expect(value("users differing")).toBe("0");
    expect(value("unexpected listed_before_only")).toBe("0");
    expect(value("unexpected listed_now_only")).toBe("0");
    expect(value("unexpected offered_services")).toBe("0");
    expect(value("unexpected gate_outcome")).toBe("0");
    // The four who hold a connection in the organization, two of them
    // with no personal connection; every such row explained.
    expect(value("outside personal space users")).toBe("4 without personal connection 2");
    expect(value("unexplained organization rows")).toBe("0 users 0");
    expect(verdict).toBe("access zero-diff: PASS");
    expect(code).toBe(0);
  });

  it("reads no row outside the personal space on either side", async () => {
    // Held in an organization only: not listed, before or now.
    const only = await listedForUser(db, orgOnly);
    expect(only.before.filter(ofSlug(SLUG[GOOGLE]))).toEqual([]);
    expect(only.now).toEqual(only.before);

    // The personal service is listed on both sides, the organization's on neither.
    const both = await listedForUser(db, member);
    expect(both.before.filter(ofSlug(SLUG[NOTION]))).toEqual(toolsOf(NOTION).sort());
    expect(both.before.filter(ofSlug(SLUG[ATLASSIAN]))).toEqual([]);
    expect(both.now).toEqual(both.before);

    // The fallback to a connection with no account row reads the personal
    // space only too.
    const legacy = await listedForUser(db, orgLegacy);
    expect(legacy.before.filter(ofSlug(SLUG[ATLASSIAN]))).toEqual([]);
    expect(legacy.now).toEqual(legacy.before);

    // And whether to fall back is decided by the personal account rows: an
    // account row in an organization does not stand in for one.
    const mixed = await listedForUser(db, mixedLegacy);
    expect(mixed.before.filter(ofSlug(SLUG[NOTION]))).toEqual(toolsOf(NOTION).sort());
    expect(mixed.before.filter(ofSlug(SLUG[GOOGLE]))).toEqual([]);
    expect(mixed.now).toEqual(mixed.before);
  });

  it("FAILs when a personal user's own connections stop being read today", async () => {
    plant.dropPersonalOf = personal;
    try {
      const { code, value, verdict, text } = await run();
      expect(value("users differing")).toBe("1");
      expect(value("unexpected listed_before_only")).toBe(String(GOOGLE_TOOLS + ATLASSIAN_TOOLS + NOTION_TOOLS));
      expect(value("unexpected listed_now_only")).toBe("0");
      expect(value("unexpected offered_services")).toBe("0");
      expect(value("unexpected gate_outcome")).toBe("0");
      expect(verdict).toBe("access zero-diff: FAIL");
      expect(code).toBe(1);
      expectNoOneNamed(text);

      // The difference is that user's: the tools of their own connections,
      // listed before and not now.
      const listed = await listedForUser(db, personal);
      const lost = listed.before.filter((n) => !listed.now.includes(n));
      expect(lost).toEqual([...toolsOf(GOOGLE), ...toolsOf(ATLASSIAN), ...toolsOf(NOTION)].sort());
      expect(listed.now.filter((n) => !listed.before.includes(n))).toEqual([]);
    } finally {
      plant.dropPersonalOf = undefined;
    }
  });

  it("FAILs when a row outside the personal space is read today", async () => {
    plant.ignoreSpace = true;
    try {
      const { code, value, verdict, text } = await run();
      // Everyone with a row in the organization differs; the user with none
      // does not.
      expect(value("users differing")).toBe("4");
      // Listed now and not before: the organization's Google for the two who
      // hold it there, and its Atlassian for the two who hold that there.
      expect(value("unexpected listed_now_only")).toBe(String(2 * GOOGLE_TOOLS + 2 * ATLASSIAN_TOOLS));
      // Listed before and not now: the personal Notion connection with no
      // account row, which the organization's account row now stands in for.
      expect(value("unexpected listed_before_only")).toBe(String(NOTION_TOOLS));
      expect(value("unexpected offered_services")).toBe("0");
      expect(value("unexpected gate_outcome")).toBe("0");
      expect(verdict).toBe("access zero-diff: FAIL");
      expect(code).toBe(1);
      expectNoOneNamed(text);

      // The member who holds the service only in an organization: its tools
      // are listed now, and the before rules never listed them.
      const only = await listedForUser(db, orgOnly);
      expect(only.now.filter((n) => !only.before.includes(n))).toEqual(toolsOf(GOOGLE).sort());
      expect(only.before.filter((n) => !only.now.includes(n))).toEqual([]);

      // A personal user who is also a member: the organization's service
      // leaks into the personal listing, beside what was theirs.
      const both = await listedForUser(db, member);
      expect(both.now.filter((n) => !both.before.includes(n))).toEqual(toolsOf(ATLASSIAN).sort());

      // The user with no row in the organization is untouched.
      const untouched = await listedForUser(db, personal);
      expect(untouched.now).toEqual(untouched.before);
    } finally {
      plant.ignoreSpace = false;
    }
  });

  it("passes again with nothing planted", async () => {
    const { code, verdict } = await run();
    expect(verdict).toBe("access zero-diff: PASS");
    expect(code).toBe(0);
  });
});
