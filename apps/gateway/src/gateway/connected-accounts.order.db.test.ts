/**
 * A login's connected accounts are read in connect order: the time the
 * account was first connected, ascending, then the row id. Every read whose
 * order reaches a client, or that picks one row, takes that order from the
 * query, so it cannot follow the plan the database happens to choose.
 *
 * Real Postgres, and each read is made twice: once with index scans switched
 * off and once with sequential scans switched off (`SET LOCAL`, inside the
 * read's own transaction). The fixture is seeded so that connect order,
 * insert order, and connector-and-address order are three different orders:
 * a read with no ORDER BY returns one of the other two under at least one
 * of the plans.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { connectedAccounts, serviceConnections, users, type Database } from "@datatorag-mcp/db";
import { getTestDb, insertTestUser, isDockerAvailable, stopTestDb } from "../test-utils/db";
import { seedConnection } from "../test-utils/seed-connection";
import { sealedColumns } from "./token-crypto";

vi.mock("../lib/posthog-server", () => ({ getPosthog: () => null, shutdownPosthog: vi.fn() }));
vi.mock("./track", async (orig) => ({
  ...(await orig<typeof import("./track")>()),
  trackConnectCardShown: vi.fn(async () => undefined),
  trackSkillApplied: vi.fn(async () => undefined),
}));

const { connectedElsewhere, listConnectedAccounts, maskEmail } = await import("./connected-accounts");
const { loadConnectionsView } = await import("./connections-view");
const { connectToolResult } = await import("./connect-tool");
const { resolveServiceToken } = await import("./service-token");
const { BUILT_IN_TOOLS } = await import("./mcp-server");
const { buildIntrospectionTools } = await import("@/mastra/tools/introspection");

const GWS = "google-workspace";
const ATLASSIAN = "atlassian";
const NOTION = "notion";

const FULL_GRANT = [
  "openid",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/gmail.modify",
  "https://www.googleapis.com/auth/drive",
  "https://www.googleapis.com/auth/calendar",
  "https://www.googleapis.com/auth/documents",
  "https://www.googleapis.com/auth/spreadsheets",
  "https://www.googleapis.com/auth/presentations",
  "https://www.googleapis.com/auth/contacts",
  "https://www.googleapis.com/auth/tasks",
].join(" ");
const IDENTITY_ONLY = "openid https://www.googleapis.com/auth/userinfo.email";

/** The two plans a read of one login's accounts can get. */
const PLANS = [
  { plan: "a sequential scan", settings: ["enable_indexscan = off", "enable_indexonlyscan = off", "enable_bitmapscan = off"] },
  { plan: "an index scan", settings: ["enable_seqscan = off", "enable_bitmapscan = off"] },
] as const;

/** The n-th connect of a fixture, a minute apart, on a fixed day. */
const connectTime = (n: number) => new Date(Date.UTC(2026, 0, 5, 9, n, 0));

/** A uuid whose order among its siblings is `n`, whatever order they are inserted in. */
const idRanked = (n: number) => `${String(n).padStart(8, "0")}-${randomUUID().slice(9)}`;

describe.skipIf(!isDockerAvailable())("connected accounts are read in connect order", () => {
  let db: Database;

  beforeAll(async () => {
    db = await getTestDb();
  }, 120_000);

  afterAll(async () => {
    await stopTestDb();
  });

  /** `read`, made inside a transaction that forces one plan. */
  async function underPlan<T>(settings: readonly string[], read: (planned: Database) => Promise<T>): Promise<T> {
    return db.transaction(async (tx) => {
      for (const setting of settings) await tx.execute(sql.raw(`SET LOCAL ${setting}`));
      return read(tx as unknown as Database);
    });
  }

  /**
   * One login, four accounts.
   *   Connect order: the Notion workspace, zed (Google), amy (Google), bob (Atlassian).
   *   Insert order: amy, bob, the Notion workspace, zed.
   *   Connector-and-address order: bob, amy, zed, the Notion workspace.
   * zed is the Google default.
   */
  async function fourAccounts() {
    const userId = await insertTestUser(db);
    await seedConnection(db, { userId, service: GWS, email: "amy@example.test", isDefault: false, connectedAt: connectTime(3) });
    await seedConnection(db, { userId, service: ATLASSIAN, email: "bob@example.test", isDefault: true, connectedAt: connectTime(4) });
    await seedConnection(db, {
      userId,
      service: NOTION,
      email: "nan@example.test",
      isDefault: true,
      externalAccountId: "ws-household-a",
      label: "Household A",
      connectedAt: connectTime(1),
    });
    await seedConnection(db, { userId, service: GWS, email: "zed@example.test", isDefault: true, connectedAt: connectTime(2) });
    return userId;
  }

  const CONNECT_ORDER = ["nan@example.test", "zed@example.test", "amy@example.test", "bob@example.test"];

  const listTool = BUILT_IN_TOOLS.find((t) => t.definition.name === "list_connected_accounts")!;
  const builtinContext = (planned: Database, userId: string) =>
    ({ db: planned, userId, connectionsUrl: "", baseUrl: "", surface: "mcp" }) as unknown as Parameters<typeof listTool.handler>[1];

  describe.each(PLANS)("under $plan", ({ settings }) => {
    it("the account list is in connect order", async () => {
      const userId = await fourAccounts();
      const rows = await underPlan(settings, (planned) => listConnectedAccounts(planned, userId));
      expect(rows.map((r) => r.accountEmail)).toEqual(CONNECT_ORDER);
    });

    it("list_connected_accounts orders services by their earliest connected account, and accounts by connect time", async () => {
      const userId = await fourAccounts();
      const result = await underPlan(settings, (planned) => listTool.handler({}, builtinContext(planned, userId)));
      expect(result.content[0].text).toBe(
        JSON.stringify({
          notion: [
            {
              email: "nan@example.test",
              label: "Household A",
              is_default: true,
              connected_at: "2026-01-05",
              workspace: "Household A",
              workspace_id: "ws-household-a",
            },
          ],
          "google-workspace": [
            { email: "zed@example.test", label: null, is_default: true, connected_at: "2026-01-05", granted_services: "not recorded" },
            { email: "amy@example.test", label: null, is_default: false, connected_at: "2026-01-05", granted_services: "not recorded" },
          ],
          atlassian: [{ email: "bob@example.test", label: null, is_default: true, connected_at: "2026-01-05" }],
        })
      );
    });

    it("the connect report names a provider's accounts in connect order", async () => {
      const userId = await fourAccounts();
      const result = await underPlan(settings, (planned) => connectToolResult(planned, userId, undefined, async () => null));
      const providers = (result.structuredContent as { providers: Array<{ id: string; accounts: Array<{ email: string }> }> }).providers;
      expect(providers.find((p) => p.id === GWS)!.accounts.map((a) => a.email)).toEqual(["zed@example.test", "amy@example.test"]);
      // Asked about one provider, the words name its accounts too.
      const named = await underPlan(settings, (planned) => connectToolResult(planned, userId, GWS, async () => null));
      expect(named.content[0].text).toContain("zed@example.test (default), amy@example.test");
    });

    it("the connections view lists accounts, and connections with no account row, in connect order", async () => {
      const userId = await fourAccounts();
      // Two connections with no account row, the later one inserted first.
      for (const n of [6, 5]) {
        const id = randomUUID();
        await db.insert(serviceConnections).values({
          id,
          userId,
          service: ATLASSIAN,
          ...sealedColumns("service_connections", { userId, rowId: id }, { accessToken: `a-${id}`, refreshToken: null }),
          connectedAt: connectTime(n),
        });
      }
      const view = await underPlan(settings, (planned) => loadConnectionsView(planned, userId));
      expect(view.accounts.map((a) => a.accountEmail)).toEqual(CONNECT_ORDER);
      expect(view.connections.map((c) => c.connectedAt)).toEqual([connectTime(5).toISOString(), connectTime(6).toISOString()]);
    });

    it("a refusal for an ambiguous account offers the choices in connect order", async () => {
      const userId = await insertTestUser(db);
      const email = "shared@example.test";
      // Connect order: Household B, Household C, Household A. Inserted and
      // keyed (by workspace id) in two other orders.
      for (const [label, ws, n] of [
        ["Household A", "ws-2", 3],
        ["Household B", "ws-3", 1],
        ["Household C", "ws-1", 2],
      ] as const) {
        await seedConnection(db, { userId, service: NOTION, email, externalAccountId: ws, label, isDefault: n === 1, connectedAt: connectTime(n) });
      }
      const resolution = await underPlan(settings, (planned) => resolveServiceToken(planned, userId, NOTION, email));
      expect(resolution && "ambiguous" in resolution ? resolution.choices.map((c) => c.workspace) : null).toEqual([
        "Household B",
        "Household C",
        "Household A",
      ]);
    });

    it("two accounts connected at the same instant are ordered by id", async () => {
      const userId = await insertTestUser(db);
      const tie = connectTime(1);
      // The higher id is inserted first and sorts first by address.
      await seedConnection(db, { userId, service: GWS, email: "a-higher-id@example.test", isDefault: false, connectedAt: tie, accountId: idRanked(2) });
      await seedConnection(db, { userId, service: GWS, email: "z-lower-id@example.test", isDefault: true, connectedAt: tie, accountId: idRanked(1) });
      const rows = await underPlan(settings, (planned) => listConnectedAccounts(planned, userId));
      expect(rows.map((r) => r.accountEmail)).toEqual(["z-lower-id@example.test", "a-higher-id@example.test"]);
    });

    it.each([
      { position: "connected last", defaultAt: 3 },
      { position: "connected first", defaultAt: 1 },
    ])("a call that names no account runs as the account marked default, $position", async ({ defaultAt }) => {
      const userId = await insertTestUser(db);
      // Inserted in the reverse of connect order; the default sorts in the
      // middle by address.
      const emails: Record<number, string> = { 1: "c@example.test", 2: "a@example.test", 3: "b@example.test" };
      emails[defaultAt] = "m-default@example.test";
      for (const n of [3, 2, 1]) {
        await seedConnection(db, { userId, service: GWS, email: emails[n], isDefault: n === defaultAt, connectedAt: connectTime(n) });
      }
      const resolved = await underPlan(settings, (planned) => resolveServiceToken(planned, userId, GWS));
      expect(resolved && "accountEmail" in resolved ? resolved.accountEmail : null).toBe("m-default@example.test");
    });

    it("the other holder named for an account already connected elsewhere is decided by id on a tie", async () => {
      const email = `held-${randomUUID()}@example.test`;
      const tie = connectTime(1);
      const holder = async (signIn: string, rank: number) => {
        const id = randomUUID();
        await db.insert(users).values({ id, email: signIn, emailVerified: true });
        await seedConnection(db, { userId: id, service: GWS, email, connectedAt: tie, accountId: idRanked(rank) });
      };
      // The lower id is inserted second.
      await holder(`higher-${randomUUID()}@example.test`, 2);
      const lower = `lower-${randomUUID()}@example.test`;
      await holder(lower, 1);
      const me = await insertTestUser(db);
      const found = await underPlan(settings, (planned) => connectedElsewhere(planned, me, GWS, email, null));
      expect(found).toEqual({ otherSignIn: maskEmail(lower) });
    });
  });

  it("a reconnect does not move an account in the order", async () => {
    const { upsertServiceAccount } = await import("./connected-accounts");
    const userId = await insertTestUser(db);
    const connect = (email: string) => upsertServiceAccount(db, userId, GWS, email, { access_token: `t-${email}`, refresh_token: "r" }, null, null);
    await connect("first@example.test");
    await connect("second@example.test");
    const [before] = await db.select({ at: connectedAccounts.createdAt }).from(connectedAccounts).where(eq(connectedAccounts.userId, userId)).orderBy(connectedAccounts.createdAt);
    await connect("first@example.test");
    const rows = await listConnectedAccounts(db, userId);
    expect(rows.map((r) => r.accountEmail)).toEqual(["first@example.test", "second@example.test"]);
    expect(rows[0].createdAt).toEqual(before.at);
  });

  // Two default rows for one login and service is a state the migrations'
  // unique index refuses, so no test can plant it while the index is there.
  // A database before that migration can hold it, and these reads must
  // still choose one row the same way every time. They run last, with the
  // index dropped.
  describe.each(PLANS)("with two rows marked default, as a database before the one-default index can hold, under $plan", ({ settings }) => {
    beforeAll(async () => {
      await db.execute(sql.raw("DROP INDEX IF EXISTS connected_accounts_one_default_uq"));
    });

    it("with two rows marked default, a call runs as the earlier connected of them", async () => {
      const userId = await insertTestUser(db);
      // Seeded directly: no writer leaves this state. The earlier connected
      // default is inserted last and sorts last by address.
      await seedConnection(db, { userId, service: GWS, email: "a-later-default@example.test", isDefault: true, connectedAt: connectTime(3) });
      await seedConnection(db, { userId, service: GWS, email: "m-not-default@example.test", isDefault: false, connectedAt: connectTime(1) });
      await seedConnection(db, { userId, service: GWS, email: "z-earlier-default@example.test", isDefault: true, connectedAt: connectTime(2) });
      const resolved = await underPlan(settings, (planned) => resolveServiceToken(planned, userId, GWS));
      expect(resolved && "accountEmail" in resolved ? resolved.accountEmail : null).toBe("z-earlier-default@example.test");
    });

    it("with two rows marked default at the same instant, a call runs as the one with the lower id", async () => {
      const userId = await insertTestUser(db);
      const tie = connectTime(1);
      await seedConnection(db, { userId, service: GWS, email: "a-higher-id@example.test", isDefault: true, connectedAt: tie, accountId: idRanked(2) });
      await seedConnection(db, { userId, service: GWS, email: "z-lower-id@example.test", isDefault: true, connectedAt: tie, accountId: idRanked(1) });
      const resolved = await underPlan(settings, (planned) => resolveServiceToken(planned, userId, GWS));
      expect(resolved && "accountEmail" in resolved ? resolved.accountEmail : null).toBe("z-lower-id@example.test");
    });

    it("request_connection judges the grant of the account a call runs as, with two rows marked default", async () => {
      const userId = await insertTestUser(db);
      await seedConnection(db, { userId, service: GWS, email: "a-later-default@example.test", isDefault: true, scopes: FULL_GRANT, connectedAt: connectTime(2) });
      await seedConnection(db, { userId, service: GWS, email: "z-earlier-default@example.test", isDefault: true, scopes: IDENTITY_ONLY, connectedAt: connectTime(1) });
      const result = await underPlan(settings, (planned) => {
        const execute = buildIntrospectionTools({ db: planned, userId }).request_connection.execute as unknown as (input: {
          service: string;
        }) => Promise<unknown>;
        return execute({ service: GWS });
      });
      // The earlier connected default granted identity only, so the grant is short.
      expect(result).toMatchObject({ alreadyConnected: true, grantComplete: false });
    });

    it("a skill's preface names the account a call will run as, with two rows marked default", async () => {
      const userId = await insertTestUser(db);
      await seedConnection(db, { userId, service: GWS, email: "a-later-default@example.test", isDefault: true, connectedAt: connectTime(3) });
      await seedConnection(db, { userId, service: GWS, email: "m-not-default@example.test", isDefault: false, connectedAt: connectTime(1) });
      await seedConnection(db, { userId, service: GWS, email: "z-earlier-default@example.test", isDefault: true, connectedAt: connectTime(2) });
      const skillsGet = BUILT_IN_TOOLS.find((t) => t.definition.name === "skills_get")!;
      const { text, runsAs } = await underPlan(settings, async (planned) => {
        const applied = await skillsGet.handler({ slug: "morning-brief" }, builtinContext(planned, userId));
        const resolved = await resolveServiceToken(planned, userId, GWS);
        return { text: applied.content[0].text, runsAs: resolved && "accountEmail" in resolved ? resolved.accountEmail : null };
      });
      expect(runsAs).toBe("z-earlier-default@example.test");
      expect(text).toContain(`This run will use ${runsAs}; you also have 2 other Google Workspace accounts connected`);
    });
  });
});
