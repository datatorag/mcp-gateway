/**
 * The zero-diff command's own check on rows outside the personal space, on
 * a real Postgres and unmodified product code: nothing here stands in for
 * any module, and every FAIL is made by data alone.
 *
 * Both sides of the comparison read the personal space only, so a personal
 * row that is given an organization (as a wrong backfill would) is read by
 * neither: its user is listed less, and the listings still agree. The
 * command therefore checks every row outside the personal space itself
 * (`before-access-view-space-check.ts`): the row's user must be a member of
 * that organization, and the row must be older neither than the organization
 * nor than that membership. A row that fails any of these is unexplained,
 * and the run FAILs with exit 1.
 *
 * It also always prints how many users hold a connection outside the
 * personal space and how many of those hold no personal one: the size of
 * what the personal filter leaves out.
 *
 * Each test makes its own users and organization and removes them.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { eq, inArray, sql } from "drizzle-orm";
import {
  connectedAccounts,
  mcpServers,
  organizationMembers,
  organizations,
  serviceConnections,
  tools,
  users,
  type Database,
} from "@datatorag-mcp/db";
import { getTestDb, insertTestUser, isDockerAvailable, stopTestDb } from "../../test-utils/db";
import { seedConnection, seedOrganization } from "../../test-utils/seed-connection";

vi.mock("../../lib/posthog-server", () => ({ getPosthog: () => null, shutdownPosthog: vi.fn() }));
vi.mock("../../lib/slack", () => ({ sendSlack: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../lib/brevo", () => ({ isInternalEmail: () => false }));

const { zeroDiffCommand, listedForUser } = await import("./zero-diff");
const { REGISTRY_CLASSIFICATION } = await import("../playground/registry-snapshot");
const { CONNECTOR_REGISTRY } = await import("../connectors/registry");
const { NAMESPACE_SEPARATOR } = await import("../plugin-manager");

const GOOGLE = "google-workspace";
const ATLASSIAN = "atlassian";
const NOTION = "notion";
const ofSlug = (slug: string) => (name: string) => name.startsWith(`${slug}${NAMESPACE_SEPARATOR}`);

async function seedRegistry(db: Database) {
  const slugs = new Set<string>(REGISTRY_CLASSIFICATION.map(([name]) => name.slice(0, name.indexOf(NAMESPACE_SEPARATOR))));
  for (const c of CONNECTOR_REGISTRY) slugs.add(c.pluginSlug);
  const ids = new Map<string, string>();
  let port = 46000;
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
const OUTSIDE = "outside personal space users";
const UNEXPLAINED = "unexplained organization rows";

describe.skipIf(!isDockerAvailable())("the zero-diff command's check on rows outside the personal space", () => {
  let db: Database;
  const savedList = process.env.GWS_RUN_ALLOWED_ACCOUNTS;
  /** What one test made, removed after it. */
  const made = { users: [] as string[], organizations: [] as string[] };

  const user = async () => {
    const id = await insertTestUser(db);
    made.users.push(id);
    return id;
  };
  const organization = async () => {
    const id = await seedOrganization(db);
    made.organizations.push(id);
    return id;
  };
  const join = (organizationId: string, userId: string) => db.insert(organizationMembers).values({ organizationId, userId, role: "member" });
  const connect = (userId: string, service: string, organizationId: string | null = null) =>
    seedConnection(db, { userId, service, email: `${service}-${userId}@example.test`, organizationId });
  /** A connection with no account row. */
  async function connectLegacy(userId: string, service: string, organizationId: string | null = null) {
    const { connectionId } = await seedConnection(db, { userId, service, email: `legacy-${service}-${userId}@example.test`, organizationId });
    await db.delete(connectedAccounts).where(eq(connectedAccounts.serviceConnectionId, connectionId));
    return connectionId;
  }
  /** What a wrong backfill does: an organization is made, and rows that
   * were there before it are given its id, in both tables. */
  async function stamp(organizationId: string, connectionIds: readonly string[]) {
    await db.update(connectedAccounts).set({ organizationId }).where(inArray(connectedAccounts.serviceConnectionId, [...connectionIds]));
    await db.update(serviceConnections).set({ organizationId }).where(inArray(serviceConnections.id, [...connectionIds]));
  }

  async function run() {
    const lines: string[] = [];
    const code = await zeroDiffCommand(db, [], { log: (l) => lines.push(l), error: (l) => lines.push(l) });
    const value = (prefix: string) => lines.find((l) => l.startsWith(`access zero-diff: ${prefix} `))?.slice(`access zero-diff: ${prefix} `.length);
    return { code, lines, value, verdict: lines.at(-1), text: lines.join("\n") };
  }

  /** The comparison itself found nothing: every FAIL here is the check's. */
  const expectListingsAgree = (value: (prefix: string) => string | undefined) => {
    expect(value("users differing")).toBe("0");
    expect(value("unexpected listed_before_only")).toBe("0");
    expect(value("unexpected listed_now_only")).toBe("0");
    expect(value("unexpected offered_services")).toBe("0");
    expect(value("unexpected gate_outcome")).toBe("0");
  };

  beforeAll(async () => {
    delete process.env.GWS_RUN_ALLOWED_ACCOUNTS;
    db = await getTestDb();
    await seedRegistry(db);
    // One user who is always there, with a personal connection and nothing else.
    const settled = await insertTestUser(db);
    await seedConnection(db, { userId: settled, service: GOOGLE, email: `${GOOGLE}-${settled}@example.test` });
  }, 120_000);

  afterEach(async () => {
    // Users first: their connections and memberships go with them.
    if (made.users.length > 0) await db.delete(users).where(inArray(users.id, made.users));
    if (made.organizations.length > 0) await db.delete(organizations).where(inArray(organizations.id, made.organizations));
    made.users = [];
    made.organizations = [];
  });

  afterAll(async () => {
    if (savedList === undefined) delete process.env.GWS_RUN_ALLOWED_ACCOUNTS;
    else process.env.GWS_RUN_ALLOWED_ACCOUNTS = savedList;
    await stopTestDb();
  });

  it("prints zeros and passes when no row is outside the personal space", async () => {
    const { code, lines, value, verdict } = await run();
    expectListingsAgree(value);
    // The two lines sit after the approved line and before the verdict, so
    // no line above them moves and the verdict stays last.
    expect(lines.slice(-3)).toEqual([
      `access zero-diff: ${OUTSIDE} 0 without personal connection 0`,
      `access zero-diff: ${UNEXPLAINED} 0 users 0`,
      "access zero-diff: PASS",
    ]);
    expect(lines).toHaveLength(12);
    expect(code).toBe(0);
  });

  it("passes members' organization rows made after the organization, and counts them", async () => {
    const org = await organization();
    const onlyThere = await user();
    await join(org, onlyThere);
    await connect(onlyThere, GOOGLE, org);
    const bothSpaces = await user();
    await join(org, bothSpaces);
    await connect(bothSpaces, NOTION);
    await connect(bothSpaces, ATLASSIAN, org);
    const legacyThere = await user();
    await join(org, legacyThere);
    await connectLegacy(legacyThere, ATLASSIAN, org);

    const { code, value, verdict } = await run();
    expectListingsAgree(value);
    // Three users hold a connection outside the personal space; two of them
    // hold no personal one.
    expect(value(OUTSIDE)).toBe("3 without personal connection 2");
    expect(value(UNEXPLAINED)).toBe("0 users 0");
    expect(verdict).toBe("access zero-diff: PASS");
    expect(code).toBe(0);
  });

  it("FAILs on a backfill that gives every row of a personal user an organization", async () => {
    const victim = await user();
    const google = await connect(victim, GOOGLE);
    const atlassian = await connect(victim, ATLASSIAN);
    const before = await listedForUser(db, victim);
    expect(before.now.filter(ofSlug("gws-mcp")).length).toBeGreaterThan(0);
    expect(before.now.filter(ofSlug("atlassian-mcp")).length).toBeGreaterThan(0);

    await stamp(await organization(), [google.connectionId, atlassian.connectionId]);

    // The loss is real and the comparison cannot see it: both sides now list
    // this user no tool of either service.
    const after = await listedForUser(db, victim);
    expect(after.now).toEqual(after.before);
    expect(after.now.filter(ofSlug("gws-mcp"))).toEqual([]);
    expect(after.now.filter(ofSlug("atlassian-mcp"))).toEqual([]);

    const { code, value, verdict, text } = await run();
    expectListingsAgree(value);
    expect(value(OUTSIDE)).toBe("1 without personal connection 1");
    // Two connections, each one row in each table.
    expect(value(UNEXPLAINED)).toBe("4 users 1");
    expect(verdict).toBe("access zero-diff: FAIL");
    expect(code).toBe(1);
    // Counts only, as every line of the command is.
    expect(text).not.toContain(victim);
    expect(text).not.toContain("@");
    expect(text).not.toMatch(UUID);
  });

  it("FAILs on a backfill of one service of two", async () => {
    const victim = await user();
    const google = await connect(victim, GOOGLE);
    await connect(victim, ATLASSIAN);
    await stamp(await organization(), [google.connectionId]);

    const listed = await listedForUser(db, victim);
    expect(listed.now).toEqual(listed.before);
    expect(listed.now.filter(ofSlug("gws-mcp"))).toEqual([]);
    expect(listed.now.filter(ofSlug("atlassian-mcp")).length).toBeGreaterThan(0);

    const { code, value, verdict } = await run();
    expectListingsAgree(value);
    expect(value(OUTSIDE)).toBe("1 without personal connection 0");
    expect(value(UNEXPLAINED)).toBe("2 users 1");
    expect(verdict).toBe("access zero-diff: FAIL");
    expect(code).toBe(1);
  });

  it("FAILs on a backfill of a connection with no account row", async () => {
    const victim = await user();
    const connectionId = await connectLegacy(victim, NOTION);
    await stamp(await organization(), [connectionId]);

    const { code, value, verdict } = await run();
    expectListingsAgree(value);
    expect(value(OUTSIDE)).toBe("1 without personal connection 1");
    expect(value(UNEXPLAINED)).toBe("1 users 1");
    expect(verdict).toBe("access zero-diff: FAIL");
    expect(code).toBe(1);
  });

  it("FAILs on a backfill even when its user is a member of the organization", async () => {
    const victim = await user();
    const google = await connect(victim, GOOGLE);
    const org = await organization();
    await join(org, victim);
    await stamp(org, [google.connectionId]);

    const { code, value, verdict } = await run();
    // A member, but the rows are older than the organization.
    expect(value(UNEXPLAINED)).toBe("2 users 1");
    expect(verdict).toBe("access zero-diff: FAIL");
    expect(code).toBe(1);
  });

  it("FAILs on an organization row whose user is not a member", async () => {
    const org = await organization();
    const member = await user();
    await join(org, member);
    await connect(member, GOOGLE, org);
    // Made after the organization, like the member's, and no membership.
    const stranger = await user();
    await connect(stranger, GOOGLE, org);

    const { code, value, verdict } = await run();
    expectListingsAgree(value);
    expect(value(OUTSIDE)).toBe("2 without personal connection 2");
    expect(value(UNEXPLAINED)).toBe("2 users 1");
    expect(verdict).toBe("access zero-diff: FAIL");
    expect(code).toBe(1);
  });

  /** Sets one date of a row to another row's date plus an interval, in the
   * database, so nothing is rounded on the way. */
  const setDate = (table: "connected_accounts" | "service_connections" | "organization_members" | "organizations", column: string, where: ReturnType<typeof sql>, to: ReturnType<typeof sql>) =>
    db.execute(sql`UPDATE ${sql.raw(table)} SET ${sql.raw(column)} = ${to} WHERE ${where}`);
  const organizationDate = (org: string) => sql`(SELECT created_at FROM organizations WHERE id = ${org})`;
  const membershipDate = (org: string, userId: string) =>
    sql`(SELECT created_at FROM organization_members WHERE organization_id = ${org} AND user_id = ${userId})`;

  it("FAILs on a member's organization row that is older than its organization", async () => {
    const org = await organization();
    const member = await user();
    await join(org, member);
    // A membership dated an hour before the organization, as one written
    // with a date of its own would be: every row below is after it, so only
    // the organization's date decides.
    await setDate(
      "organization_members",
      "created_at",
      sql`organization_id = ${org} AND user_id = ${member}`,
      sql`${organizationDate(org)} - interval '1 hour'`
    );
    const { connectionId, accountId } = await connect(member, GOOGLE, org);
    // Explained as made: after the organization, by a member.
    expect((await run()).verdict).toBe("access zero-diff: PASS");

    // The account row alone, one microsecond before the organization.
    await setDate("connected_accounts", "created_at", sql`id = ${accountId}`, sql`${organizationDate(org)} - interval '1 microsecond'`);
    const one = await run();
    expect(one.value(UNEXPLAINED)).toBe("1 users 1");
    expect(one.verdict).toBe("access zero-diff: FAIL");
    expect(one.code).toBe(1);

    // And its connection row, read by its own date.
    await setDate("service_connections", "connected_at", sql`id = ${connectionId}`, sql`${organizationDate(org)} - interval '1 microsecond'`);
    const both = await run();
    expect(both.value(UNEXPLAINED)).toBe("2 users 1");
    expect(both.code).toBe(1);

    // Made at the same instant as the organization is not before it.
    await setDate("connected_accounts", "created_at", sql`id = ${accountId}`, organizationDate(org));
    await setDate("service_connections", "connected_at", sql`id = ${connectionId}`, organizationDate(org));
    const same = await run();
    expect(same.value(UNEXPLAINED)).toBe("0 users 0");
    expect(same.verdict).toBe("access zero-diff: PASS");
  });

  it("FAILs on rows that were there before their user joined the organization", async () => {
    // The organization exists; the user connects personally; the user joins
    // afterwards; the rows are then given the organization.
    const org = await organization();
    const victim = await user();
    const google = await connect(victim, GOOGLE);
    const atlassian = await connect(victim, ATLASSIAN);
    await join(org, victim);
    await stamp(org, [google.connectionId, atlassian.connectionId]);

    const listed = await listedForUser(db, victim);
    expect(listed.now).toEqual(listed.before);
    expect(listed.now.filter(ofSlug("gws-mcp"))).toEqual([]);

    const { code, value, verdict } = await run();
    expectListingsAgree(value);
    // A member, and no row older than the organization: older than the
    // membership is what leaves them unexplained.
    expect(value(OUTSIDE)).toBe("1 without personal connection 1");
    expect(value(UNEXPLAINED)).toBe("4 users 1");
    expect(verdict).toBe("access zero-diff: FAIL");
    expect(code).toBe(1);
  });

  it("reads the membership's date to the microsecond, on each table's own date", async () => {
    const org = await organization();
    const member = await user();
    await join(org, member);
    const { connectionId, accountId } = await connect(member, GOOGLE, org);
    // The organization is well before all of it, so only the membership's
    // date decides below.
    await setDate("organizations", "created_at", sql`id = ${org}`, sql`${membershipDate(org, member)} - interval '1 hour'`);
    const joined = membershipDate(org, member);
    const account = (to: ReturnType<typeof sql>) => setDate("connected_accounts", "created_at", sql`id = ${accountId}`, to);
    const connection = (to: ReturnType<typeof sql>) => setDate("service_connections", "connected_at", sql`id = ${connectionId}`, to);

    // Both rows at the instant of joining: not before it.
    await account(joined);
    await connection(joined);
    expect((await run()).value(UNEXPLAINED)).toBe("0 users 0");

    // The account row one microsecond before the user joined.
    await account(sql`${joined} - interval '1 microsecond'`);
    const one = await run();
    expect(one.value(UNEXPLAINED)).toBe("1 users 1");
    expect(one.verdict).toBe("access zero-diff: FAIL");

    // The connection row too.
    await connection(sql`${joined} - interval '1 microsecond'`);
    expect((await run()).value(UNEXPLAINED)).toBe("2 users 1");

    // One microsecond after joining, both: explained.
    await account(sql`${joined} + interval '1 microsecond'`);
    await connection(sql`${joined} + interval '1 microsecond'`);
    const after = await run();
    expect(after.value(UNEXPLAINED)).toBe("0 users 0");
    expect(after.verdict).toBe("access zero-diff: PASS");
  });

  it("FAILs on a row given an organization its user is no member of, though a member of another", async () => {
    const one = await organization();
    const two = await organization();
    const member = await user();
    await join(one, member);
    // Made after both organizations and after the membership, in the
    // organization the user did not join.
    await connect(member, GOOGLE, two);

    const { code, value, verdict } = await run();
    expectListingsAgree(value);
    expect(value(OUTSIDE)).toBe("1 without personal connection 1");
    expect(value(UNEXPLAINED)).toBe("2 users 1");
    expect(verdict).toBe("access zero-diff: FAIL");
    expect(code).toBe(1);

    // The same rows in the organization the user is a member of are explained.
    await db.update(connectedAccounts).set({ organizationId: one }).where(eq(connectedAccounts.userId, member));
    await db.update(serviceConnections).set({ organizationId: one }).where(eq(serviceConnections.userId, member));
    expect((await run()).value(UNEXPLAINED)).toBe("0 users 0");
  });

  it("counts every user holding an unexplained row, and their rows together", async () => {
    const org = await organization();
    const first = await user();
    const a = await connect(first, GOOGLE);
    const second = await user();
    const b = await connectLegacy(second, NOTION);
    const member = await user();
    await join(org, member);
    await connect(member, ATLASSIAN, org);
    // Stamped onto an organization made before them: only the membership is missing.
    await stamp(org, [a.connectionId, b]);

    const { code, value, verdict } = await run();
    expect(value(OUTSIDE)).toBe("3 without personal connection 3");
    expect(value(UNEXPLAINED)).toBe("3 users 2");
    expect(verdict).toBe("access zero-diff: FAIL");
    expect(code).toBe(1);
  });
});
