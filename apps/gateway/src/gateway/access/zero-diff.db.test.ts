/**
 * The production zero-diff command against a real Postgres with seeded
 * users: a plain user, staff, a user on the gws_run allowlist, and a
 * non-staff Slack holder. Today's code and the rules before the access view
 * agree on all four except for the one approved change (the Slack holder's
 * Slack tools), which is counted apart and does not fail the run. A
 * connection outside the personal space is a difference nobody approved,
 * and fails it.
 *
 * Asserted on the printed lines and the exit code, which are all an operator
 * sees, and on what the run must never do: name a user, ask a vendor, or
 * resolve a token.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { mcpServers, tools, users, type Database } from "@datatorag-mcp/db";
import { getTestDb, insertTestUser, isDockerAvailable, stopTestDb } from "../../test-utils/db";
import { seedConnection, seedOrganization } from "../../test-utils/seed-connection";

vi.mock("../../lib/posthog-server", () => ({ getPosthog: () => null, shutdownPosthog: vi.fn() }));
vi.mock("../../lib/slack", () => ({ sendSlack: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../lib/brevo", () => ({ isInternalEmail: () => false }));
const listUpstreamTools = vi.fn(async () => []);
vi.mock("../upstream-tools", async (orig) => ({
  ...(await orig<typeof import("../upstream-tools")>()),
  listUpstreamTools: (...a: unknown[]) => listUpstreamTools(...(a as [])),
}));
const resolveServiceToken = vi.fn();
vi.mock("../service-token", async (orig) => {
  const actual = await orig<typeof import("../service-token")>();
  return {
    ...actual,
    resolveServiceToken: (...a: Parameters<typeof actual.resolveServiceToken>) => {
      resolveServiceToken(...a);
      return actual.resolveServiceToken(...a);
    },
  };
});

const { zeroDiffCommand } = await import("./zero-diff");
const { REGISTRY_CLASSIFICATION } = await import("../playground/registry-snapshot");
const { CONNECTOR_REGISTRY } = await import("../connectors/registry");
const { NAMESPACE_SEPARATOR } = await import("../plugin-manager");

const PUBLIC = ["google-workspace", "atlassian", "notion"] as const;

/** One active server per plugin the snapshot names and per connector, and
 * one tool row per snapshot entry. */
async function seedRegistry(db: Database) {
  const slugs = new Set<string>(REGISTRY_CLASSIFICATION.map(([name]) => name.slice(0, name.indexOf(NAMESPACE_SEPARATOR))));
  for (const c of CONNECTOR_REGISTRY) slugs.add(c.pluginSlug);
  const ids = new Map<string, string>();
  let port = 42000;
  for (const slug of slugs) {
    const [row] = await db
      .insert(mcpServers)
      .values({ slug, name: slug, containerPort: port++, status: "active" })
      .returning({ id: mcpServers.id });
    ids.set(slug, row.id);
  }
  await db.insert(tools).values(
    REGISTRY_CLASSIFICATION.map(([namespacedName]) => {
      const slug = namespacedName.slice(0, namespacedName.indexOf(NAMESPACE_SEPARATOR));
      return {
        mcpServerId: ids.get(slug)!,
        name: namespacedName.slice(slug.length + NAMESPACE_SEPARATOR.length),
        namespacedName,
        description: `Fixture description of ${namespacedName}.`,
      };
    })
  );
}

async function connect(db: Database, userId: string, services: readonly string[], organizationId?: string) {
  for (const service of services) {
    await seedConnection(db, { userId, service, email: `${service}-${userId}@example.com`, organizationId: organizationId ?? null });
  }
}

async function run(db: Database) {
  const lines: string[] = [];
  const code = await zeroDiffCommand(db, (line) => lines.push(line));
  return { code, lines, text: lines.join("\n") };
}

const SLACK_TOOLS = REGISTRY_CLASSIFICATION.filter(([n]) => n.startsWith(`slack-mcp${NAMESPACE_SEPARATOR}`)).length;

describe.skipIf(!isDockerAvailable())("the access zero-diff command", () => {
  let db: Database;
  const named: string[] = [];
  const savedList = process.env.GWS_RUN_ALLOWED_ACCOUNTS;

  beforeAll(async () => {
    db = await getTestDb();
    await seedRegistry(db);

    const plain = await insertTestUser(db);
    await connect(db, plain, ["google-workspace"]);

    const staff = await insertTestUser(db);
    await db.update(users).set({ role: "admin" }).where(eq(users.id, staff));
    await connect(db, staff, [...PUBLIC, "slack"]);

    const allowlisted = await insertTestUser(db);
    await connect(db, allowlisted, ["google-workspace"]);
    process.env.GWS_RUN_ALLOWED_ACCOUNTS = `test-${allowlisted}@example.com`;

    const slackHolder = await insertTestUser(db);
    await connect(db, slackHolder, ["slack"]);

    for (const id of [plain, staff, allowlisted, slackHolder]) named.push(id, `test-${id}@example.com`);
  }, 120_000);

  afterAll(async () => {
    if (savedList === undefined) delete process.env.GWS_RUN_ALLOWED_ACCOUNTS;
    else process.env.GWS_RUN_ALLOWED_ACCOUNTS = savedList;
    await stopTestDb();
  });

  it("counts only the approved change on today's world, and passes", async () => {
    expect(SLACK_TOOLS).toBeGreaterThan(0);
    const { code, lines } = await run(db);
    expect(lines).toEqual([
      "access zero-diff: users checked 4",
      "access zero-diff: users differing 0",
      "access zero-diff: unexpected listed_before_only 0",
      "access zero-diff: unexpected listed_now_only 0",
      "access zero-diff: unexpected offered_services 0",
      "access zero-diff: unexpected gate_outcome 0",
      // The Slack holder's Slack tools: each no longer listed, and each call
      // refused as an unknown tool.
      `access zero-diff: approved restricted_connector_hidden users 1 items ${2 * SLACK_TOOLS}`,
      "access zero-diff: PASS",
    ]);
    expect(code).toBe(0);
    expect(listUpstreamTools).not.toHaveBeenCalled();
    expect(resolveServiceToken).not.toHaveBeenCalled();
  });

  it("fails on a difference nobody approved, still naming no one", async () => {
    // A connection outside the personal space: the rules before it read the
    // row, today's code does not.
    const orgOnly = await insertTestUser(db);
    named.push(orgOnly, `test-${orgOnly}@example.com`);
    await connect(db, orgOnly, ["google-workspace"], await seedOrganization(db));

    const { code, lines, text } = await run(db);
    expect(lines[0]).toBe("access zero-diff: users checked 5");
    expect(lines[1]).toBe("access zero-diff: users differing 1");
    expect(lines[2]).toMatch(/^access zero-diff: unexpected listed_before_only [1-9]\d*$/);
    expect(lines.at(-1)).toBe("access zero-diff: FAIL");
    expect(code).toBe(1);

    for (const value of named) expect(text).not.toContain(value);
    expect(text).not.toContain("@");
    expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
  });
});
