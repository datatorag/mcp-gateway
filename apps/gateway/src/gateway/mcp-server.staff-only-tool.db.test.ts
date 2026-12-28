/**
 * A plugin tool served to staff only, at the real dispatch on a real
 * Postgres (only analytics, tokens, and the plugin are stand-ins).
 *
 * The restricted plugin tool table (`access/restricted-tools.ts`) restricts
 * no tool to staff, so this file stands one in: a made-up tool of the Google
 * plugin, declared restricted to staff in the table the dispatch reads, with
 * a registry row of its own. An account that is not staff is neither listed
 * such a tool nor able to call it by name, and the plugin is not reached.
 *
 * That holds with the tool's registry row and without it: the restriction
 * is decided before the row is read, so an account that is not staff gets
 * the same answer, an unknown server, either way. A plugin tool with no row
 * is neither listed nor called for anyone, so a staff account's call by name
 * to it, and anyone's call to an unrestricted tool with no row, is answered
 * as an unknown tool.
 *
 * A staff account with the row is listed the tool and can call it.
 *
 * One group holds the same when the tool is handed to the dashboard agent
 * anyway. Its listing is a stand-in that offers the tool to an account the
 * real listing leaves it out for, so the dashboard agent of an account that
 * is not staff is handed it. The call is approved and its run named, so the
 * agent's own gate dispatches it, and the dispatch still answers as an
 * unknown server with the plugin not reached.
 *
 * The delete for good of a trashed Drive item is not in the table. Every
 * account that holds Google is listed it and can call it, a test runner
 * built for any account serves the four cases that cover it, and the
 * dashboard agent asks before it runs.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { RequestContext } from "@mastra/core/request-context";
import type { Database } from "@datatorag-mcp/db";
import { tools, users } from "@datatorag-mcp/db";
import { eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { getTestDb, insertTestUser, isDockerAvailable, stopTestDb } from "../test-utils/db";
import { seedConnection } from "../test-utils/seed-connection";
import { seedRegistry } from "../test-utils/seed-registry";

const trackToolCall = vi.fn().mockResolvedValue(undefined);
vi.mock("./track", async (orig) => ({
  ...(await orig<typeof import("./track")>()),
  trackToolCall: (...a: unknown[]) => trackToolCall(...a),
}));
vi.mock("../lib/posthog-server", () => ({ getPosthog: () => null, shutdownPosthog: vi.fn() }));
vi.mock("../lib/slack", () => ({ sendSlack: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../lib/brevo", () => ({ isInternalEmail: () => false }));
vi.mock("./service-token", async (orig) => ({
  ...(await orig<typeof import("./service-token")>()),
  getServiceToken: async () => "token-fixture",
  resolveServiceToken: async () => ({ token: "token-fixture", accountEmail: "a@example.com", scopes: null }),
}));
/** A made-up plugin tool, restricted to staff by a line added to the table,
 * and whether the listing offers it to an account it is not listed for. It
 * is the one restricted stand-in of this file: the table the dispatch reads
 * is the real entries and then this tool. */
const standIn = vi.hoisted(() => ({ tool: "gws-mcp__stand_in_restricted_tool", offered: false }));
vi.mock("./access/restricted-tools", async (orig) => {
  const real = await orig<typeof import("./access/restricted-tools")>();
  const table = new Map([...real.RESTRICTED_PLUGIN_TOOLS, [standIn.tool, { visibility: "restricted", entitledTo: ["staff"] } as const]]);
  return {
    ...real,
    RESTRICTED_PLUGIN_TOOLS: table,
    RESTRICTED_PLUGIN_TOOL_NAMES: [...table.keys()],
    pluginToolVisibility: (name: string) => table.get(name) ?? {},
  };
});
const plugin = vi.fn();
vi.mock("./user-tools", async (orig) => {
  const real = await orig<typeof import("./user-tools")>();
  return {
    ...real,
    callPluginToolOnce: (...a: unknown[]) => plugin(...a),
    // The real listing, and after it the made-up tool when a test offers it
    // and the real listing left it out.
    listUserToolRows: async (...a: Parameters<typeof real.listUserToolRows>) => {
      const rows = await real.listUserToolRows(...a);
      if (!standIn.offered || rows.some((row) => row.namespacedName === standIn.tool)) return rows;
      const offered = {
        namespacedName: standIn.tool,
        description: "A made-up change.",
        schema: { type: "object", properties: {} },
        requiredService: "google-workspace",
        readOnlyHint: null,
        destructiveHint: null,
      };
      return [...rows, offered];
    },
  };
});
// The dashboard agent reads the database through this module.
const held = vi.hoisted(() => ({ db: undefined as unknown }));
vi.mock("@/lib/db", () => ({
  getDb: () => held.db,
  get db() {
    return held.db;
  },
}));

const { createMcpServer } = await import("./mcp-server");
const { GWS_RUN_REFUSAL } = await import("./gws-run-access");
const { GWS_RUN_TOOL, RESTRICTED_PLUGIN_TOOLS } = await import("./access/restricted-tools");
const { createRunnerClient, unservedToolsFor } = await import("./tests/execute");
const { CASES } = await import("./tests/cases");
const { resolveUserPluginTools, USER_ID_CONTEXT_KEY, APPROVED_CALLS_KEY, APPROVED_CALL_RUNS_KEY, NEVER_STEPS_ALLOWED_KEY, UNAPPROVED_CALL_MESSAGE, buildPluginRequestContext } =
  await import("@/mastra/mcp/client");
const { dispatchedBefore, resetRunRegistry } = await import("./playground/run-registry");
type ConnectionPool = import("./pool").ConnectionPool;

const pool = { acquire: vi.fn(), release: vi.fn() } as unknown as ConnectionPool;

const STAND_IN = standIn.tool;
const DELETE = "gws-mcp__drive_delete_trashed_file";
const NEIGHBOR = "gws-mcp__drive_trash_file";
const ARGS = { file_id: "fake-file-id-0123456789", expected_name: "Fixture plan to delete.txt" };
const UNKNOWN_SERVER = { content: [{ type: "text", text: 'Unknown server: "gws-mcp"' }], isError: true };
/** The gateway's answer to a name the registry holds no row for. */
const unknownTool = (name: string) => ({ content: [{ type: "text", text: `Unknown tool: ${JSON.stringify(name)}` }], isError: true });
/** The four runner cases that cover the delete for good. */
const DELETE_CASES = ["DR14", "DR15", "DR16", "DR17"];

/** A tool as the dashboard agent is handed it. */
type Offered = { requireApproval?: unknown; execute: (input: unknown, ctx: unknown) => Promise<unknown> };

/** Approves one call in a request the way the chat route does: the call's
 * id, and beside it the run it was approved under. The agent's gate
 * dispatches an approved call only with its run named. */
function approveCall(requestContext: RequestContext) {
  requestContext.set(APPROVED_CALLS_KEY, new Set(["call-1"]));
  requestContext.set(APPROVED_CALL_RUNS_KEY, new Map([["call-1", new Set(["run-1"])]]));
}

describe.skipIf(!isDockerAvailable())("a plugin tool served to staff only (real Postgres)", { timeout: 120_000 }, () => {
  let db: Database;
  let staff: string;
  let plain: string;
  let serverId: string;
  const savedList = process.env.GWS_RUN_ALLOWED_ACCOUNTS;

  beforeAll(async () => {
    delete process.env.GWS_RUN_ALLOWED_ACCOUNTS;
    db = await getTestDb();
    held.db = db;
    serverId = (await seedRegistry(db)).get("gws-mcp")!;
    await db.insert(tools).values({
      mcpServerId: serverId,
      name: STAND_IN.slice("gws-mcp__".length),
      namespacedName: STAND_IN,
      description: `Fixture description of ${STAND_IN}.`,
    });
    staff = await insertTestUser(db);
    await db.update(users).set({ role: "admin" }).where(eq(users.id, staff));
    plain = await insertTestUser(db);
    for (const userId of [staff, plain]) {
      await seedConnection(db, { userId, service: "google-workspace", email: `g-${userId}@example.test` });
    }
  }, 120_000);
  afterAll(async () => {
    if (savedList === undefined) delete process.env.GWS_RUN_ALLOWED_ACCOUNTS;
    else process.env.GWS_RUN_ALLOWED_ACCOUNTS = savedList;
    await stopTestDb();
  });
  beforeEach(() => {
    vi.clearAllMocks();
    plugin.mockResolvedValue({ content: [{ type: "text", text: "plugin answered" }] });
    // Every approved call here is `call-1` under `run-1`, and a call
    // dispatched once under a run is not dispatched again.
    resetRunRegistry();
  });

  /** One `/mcp` session for a user, as an outside client has it. */
  async function session(userId: string, opts: Parameters<typeof createMcpServer>[3] = { baseUrl: "https://gw.example.test" }) {
    const server = createMcpServer(userId, db, pool, opts);
    const client = new Client({ name: "test-client", version: "0.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    await client.connect(ct);
    return client;
  }
  const listed = async (userId: string, opts?: Parameters<typeof createMcpServer>[3]) => {
    const client = await session(userId, opts);
    const names = (await client.listTools()).tools.map((t) => t.name);
    await client.close();
    return names;
  };
  const call = async (userId: string, name: string, args: Record<string, unknown> = ARGS) => {
    const client = await session(userId);
    const result = await client.callTool({ name, arguments: args });
    await client.close();
    return result;
  };
  /** The calls that reached the plugin: the tool and its arguments. */
  const reached = () => plugin.mock.calls.map(([sent]) => [(sent as { toolName: string }).toolName, (sent as { args: unknown }).args]);

  const withoutTheRow = async (name: string, fn: () => Promise<void>) => {
    const [row] = await db.select().from(tools).where(eq(tools.namespacedName, name));
    await db.delete(tools).where(eq(tools.namespacedName, name));
    try {
      await fn();
    } finally {
      await db.insert(tools).values(row);
    }
  };

  it("stands in a tool restricted to staff, which the real table has none of, and the registry holds its row and its neighbor's", async () => {
    expect(RESTRICTED_PLUGIN_TOOLS.get(STAND_IN)).toEqual({ visibility: "restricted", entitledTo: ["staff"] });
    const real = await vi.importActual<typeof import("./access/restricted-tools")>("./access/restricted-tools");
    expect([...real.RESTRICTED_PLUGIN_TOOLS.keys()]).toEqual([GWS_RUN_TOOL]);
    const names = (await db.select({ name: tools.namespacedName }).from(tools).where(eq(tools.mcpServerId, serverId))).map((r) => r.name);
    expect(names).toEqual(expect.arrayContaining([STAND_IN, NEIGHBOR]));
  });

  describe("with the registry row present", () => {
    it("an account that is not staff is not listed the tool, and is listed its neighbors", async () => {
      const names = await listed(plain);
      expect(names).not.toContain(STAND_IN);
      expect(names).toContain(NEIGHBOR);
    });

    it("a call by name from an account that is not staff answers as an unknown server, and the plugin is not reached", async () => {
      expect(await call(plain, STAND_IN)).toEqual(UNKNOWN_SERVER);
      expect(plugin).not.toHaveBeenCalled();
      // Untracked, as a name with no registered server is: nothing is counted or metered.
      expect(trackToolCall).not.toHaveBeenCalled();
    });

    it("a staff account is listed the tool", async () => {
      expect(await listed(staff)).toEqual(expect.arrayContaining([STAND_IN, NEIGHBOR]));
    });

    it("a staff account's call reaches the plugin once, with the arguments given", async () => {
      expect(await call(staff, STAND_IN)).toMatchObject({ content: [{ text: "plugin answered" }] });
      expect(reached()).toEqual([[STAND_IN.slice("gws-mcp__".length), ARGS]]);
    });

    it("a test runner serves the tool only when it is built for a staff account", async () => {
      const servedTo = async (userId: string, runId: string) => {
        const runner = await createRunnerClient(db, pool, userId, runId);
        const served = new Set((await runner.listTools()).map((t) => t.name));
        await runner.close();
        return served;
      };
      expect((await servedTo(staff, "00000000-0000-4000-8000-000000000001")).has(STAND_IN)).toBe(true);
      expect((await servedTo(plain, "00000000-0000-4000-8000-000000000002")).has(STAND_IN)).toBe(false);
    });
  });

  describe("with no registry row for the tool", () => {
    it("an account that is not staff is not listed it, and a call by name does not reach the plugin", async () => {
      await withoutTheRow(STAND_IN, async () => {
        expect(await listed(plain)).not.toContain(STAND_IN);
        expect(await call(plain, STAND_IN)).toEqual(UNKNOWN_SERVER);
        expect(plugin).not.toHaveBeenCalled();
        expect(trackToolCall).not.toHaveBeenCalled();
      });
    });

    it("the same account's call by name to a tool that is not restricted is answered as an unknown tool, and the plugin is not reached", async () => {
      await withoutTheRow(NEIGHBOR, async () => {
        expect(await listed(plain)).not.toContain(NEIGHBOR);
        expect(await call(plain, NEIGHBOR, { file_id: "fake-file-id-0123456789" })).toEqual(unknownTool(NEIGHBOR));
        expect(plugin).not.toHaveBeenCalled();
        expect(trackToolCall).not.toHaveBeenCalled();
      });
      // With the row back, the same call reaches the plugin.
      expect(await call(plain, NEIGHBOR, { file_id: "fake-file-id-0123456789" })).toMatchObject({ content: [{ text: "plugin answered" }] });
      expect(reached()).toEqual([["drive_trash_file", { file_id: "fake-file-id-0123456789" }]]);
    });

    it("a staff account is not listed it either, and its call by name is answered as an unknown tool", async () => {
      await withoutTheRow(STAND_IN, async () => {
        expect(await listed(staff)).not.toContain(STAND_IN);
        expect(await call(staff, STAND_IN)).toEqual(unknownTool(STAND_IN));
        expect(plugin).not.toHaveBeenCalled();
        expect(trackToolCall).not.toHaveBeenCalled();
      });
      // With the row back, the staff account's call reaches the plugin.
      expect(await call(staff, STAND_IN)).toMatchObject({ content: [{ text: "plugin answered" }] });
      expect(reached()).toEqual([[STAND_IN.slice("gws-mcp__".length), ARGS]]);
    });
  });

  describe("the dashboard agent", () => {
    const agentTools = async (userId: string) => {
      const requestContext = buildPluginRequestContext({ userId });
      expect(requestContext).toBeInstanceOf(RequestContext);
      expect(requestContext.get(USER_ID_CONTEXT_KEY)).toBe(userId);
      return Object.keys(await resolveUserPluginTools({ requestContext }));
    };

    it("is not offered the tool for an account that is not staff, with the row present", async () => {
      const names = await agentTools(plain);
      expect(names).not.toContain(STAND_IN);
      expect(names).toContain(NEIGHBOR);
    });

    it("is not offered it for that account with no row either", async () => {
      await withoutTheRow(STAND_IN, async () => {
        expect(await agentTools(plain)).not.toContain(STAND_IN);
      });
    });

    it("is offered it for a staff account with the row present", async () => {
      expect(await agentTools(staff)).toEqual(expect.arrayContaining([STAND_IN, NEIGHBOR]));
    });

    it("lists the same for the server it is built on", async () => {
      const opts = { surface: "agent" as const, baseUrl: "https://gw.example.test" };
      expect(await listed(plain, opts)).not.toContain(STAND_IN);
      expect(await listed(staff, opts)).toContain(STAND_IN);
    });
  });

  describe("the raw Google call's own entry", () => {
    const RAW_ARGS = { service: "drive", resource: "files", method: "get", params: { fileId: "fake-file-id-0123456789" } };

    it("is still its allowlist: refused to staff and to everyone else off the list, in its own words", async () => {
      expect(RESTRICTED_PLUGIN_TOOLS.get(GWS_RUN_TOOL)).toEqual({ visibility: "restricted", entitledTo: ["env_allowlist"] });
      for (const userId of [plain, staff]) {
        expect(await listed(userId)).not.toContain(GWS_RUN_TOOL);
        expect(await call(userId, GWS_RUN_TOOL, RAW_ARGS)).toEqual({ content: [{ type: "text", text: GWS_RUN_REFUSAL }], isError: true });
      }
      expect(plugin).not.toHaveBeenCalled();
    });

    it("is listed and runs for an account on the list that is not staff, which still is not served the staff-only tool", async () => {
      const [user] = await db.select({ email: users.email }).from(users).where(eq(users.id, plain));
      process.env.GWS_RUN_ALLOWED_ACCOUNTS = user.email;
      try {
        const now = await listed(plain);
        expect(now).toContain(GWS_RUN_TOOL);
        expect(now).not.toContain(STAND_IN);
        expect(await call(plain, GWS_RUN_TOOL, RAW_ARGS)).toMatchObject({ content: [{ text: "plugin answered" }] });
        expect(await call(plain, STAND_IN)).toEqual(UNKNOWN_SERVER);
        expect(reached()).toEqual([["gws_run", RAW_ARGS]]);
      } finally {
        delete process.env.GWS_RUN_ALLOWED_ACCOUNTS;
      }
    });
  });

  describe("any restricted plugin tool, offered to the dashboard agent anyway and approved", () => {
    const CHANGE = { item: "fixture-item-0123456789" };

    // The tool keeps the registry row the file seeds for it, as a tool must
    // have to be called. The real listing gives it to a staff account, and
    // the stand-in listing offers it only where the real one left it out.
    beforeEach(() => {
      standIn.offered = true;
    });
    afterAll(() => {
      standIn.offered = false;
    });

    /** The dashboard agent's tools for a user, with one call approved in the
     * request and the run it was approved under named, and that call made. */
    const approvedCall = async (userId: string) => {
      const requestContext = buildPluginRequestContext({ userId });
      approveCall(requestContext);
      const offered = (await resolveUserPluginTools({ requestContext })) as unknown as Record<string, Offered>;
      const tool = offered[STAND_IN];
      const result = tool ? await tool.execute(CHANGE, { toolCallId: "call-1", requestContext }) : undefined;
      return { tool, result };
    };

    it("is a tool the table restricts to staff, with its row in the registry, that the real listing gives a staff account only", async () => {
      expect(RESTRICTED_PLUGIN_TOOLS.get(STAND_IN)).toEqual({ visibility: "restricted", entitledTo: ["staff"] });
      expect(await db.select({ id: tools.id }).from(tools).where(eq(tools.namespacedName, STAND_IN))).toHaveLength(1);
      standIn.offered = false;
      expect(await listed(plain)).not.toContain(STAND_IN);
      expect((await listed(staff)).filter((name) => name === STAND_IN)).toEqual([STAND_IN]);
    });

    it("an account that is not staff gets nothing changed: the dispatch answers as an unknown server and the plugin is not reached", async () => {
      const { tool, result } = await approvedCall(plain);
      // Offered, and it asks for approval as any change does.
      expect(tool?.requireApproval).toBe(true);
      // The agent's own gate took the approval and dispatched the call.
      expect(dispatchedBefore(["run-1"], "call-1")).toBe(true);
      expect(result).toEqual(UNKNOWN_SERVER);
      expect(JSON.stringify(result)).not.toContain(CHANGE.item);
      expect(plugin).not.toHaveBeenCalled();
      expect(trackToolCall).not.toHaveBeenCalled();
    });

    it("a staff account's same call reaches the plugin once: the refusal is the restriction's and nothing else's", async () => {
      const { result } = await approvedCall(staff);
      expect(result).toMatchObject({ content: [{ text: "plugin answered" }] });
      expect(reached()).toEqual([[STAND_IN.slice("gws-mcp__".length), CHANGE]]);
    });
  });

  describe("the delete for good of a trashed Drive item, which is everyone's", () => {
    it("is not in the table, and the registry holds its row", async () => {
      expect(RESTRICTED_PLUGIN_TOOLS.has(DELETE)).toBe(false);
      const names = (await db.select({ name: tools.namespacedName }).from(tools).where(eq(tools.mcpServerId, serverId))).map((r) => r.name);
      expect(names).toContain(DELETE);
    });

    it("is listed for an account that is not staff and for a staff account", async () => {
      for (const userId of [plain, staff]) expect(await listed(userId)).toEqual(expect.arrayContaining([DELETE, NEIGHBOR]));
    });

    it("a call by name from an account that is not staff reaches the plugin once, with the arguments given", async () => {
      expect(await call(plain, DELETE)).toMatchObject({ content: [{ text: "plugin answered" }] });
      expect(reached()).toEqual([["drive_delete_trashed_file", ARGS]]);
    });

    it("a test runner built for either account serves it, so its four cases are not skipped for want of it", async () => {
      const cases = CASES.filter((c) => DELETE_CASES.includes(c.id));
      expect(cases.map((c) => c.id).sort()).toEqual([...DELETE_CASES].sort());
      for (const [userId, runId] of [
        [staff, "00000000-0000-4000-8000-000000000003"],
        [plain, "00000000-0000-4000-8000-000000000004"],
      ]) {
        const runner = await createRunnerClient(db, pool, userId, runId);
        const served = new Set((await runner.listTools()).map((t) => t.name));
        await runner.close();
        expect(served.has(DELETE)).toBe(true);
        for (const testCase of cases) {
          expect(testCase.covers, testCase.id).toContain(DELETE);
          expect(unservedToolsFor(testCase, served), testCase.id).toEqual([]);
        }
      }
    });

    describe("at the dashboard agent, for an account that is not staff", () => {
      /** The tool as the agent is handed it, and the context of the request. */
      const offeredOn = async (set: (context: RequestContext) => void = () => {}) => {
        const requestContext = buildPluginRequestContext({ userId: plain });
        set(requestContext);
        const handed = await resolveUserPluginTools({ requestContext });
        expect(Object.keys(handed)).toEqual(expect.arrayContaining([DELETE, NEIGHBOR]));
        return { tool: handed[DELETE] as unknown as Offered, requestContext };
      };
      const textOf = (result: unknown) => JSON.stringify(result);

      it("an ordinary conversation's turn asks before it runs: with no approval the plugin is not reached", async () => {
        const { tool, requestContext } = await offeredOn((context) => context.set(NEVER_STEPS_ALLOWED_KEY, true));
        expect(tool.requireApproval).toBe(true);
        const answer = await tool.execute(ARGS, { toolCallId: "call-1", requestContext });
        expect(textOf(answer)).toContain(UNAPPROVED_CALL_MESSAGE);
        expect(plugin).not.toHaveBeenCalled();
      });

      it("the same turn with that call approved reaches the plugin once, and the approval is used up", async () => {
        const { tool, requestContext } = await offeredOn((context) => {
          context.set(NEVER_STEPS_ALLOWED_KEY, true);
          approveCall(context);
        });
        await tool.execute(ARGS, { toolCallId: "call-1", requestContext });
        expect(reached()).toEqual([["drive_delete_trashed_file", ARGS]]);
        expect(textOf(await tool.execute(ARGS, { toolCallId: "call-1", requestContext }))).toContain(UNAPPROVED_CALL_MESSAGE);
        expect(reached()).toHaveLength(1);
      });

      it("a leg nothing says may take the step holds it back, approved or not: the plugin is not reached", async () => {
        // Approved with its run named, so what holds the call is the leg and
        // not an approval the gate could not take.
        const { tool, requestContext } = await offeredOn(approveCall);
        expect(tool.requireApproval).toBe(false);
        await tool.execute(ARGS, { toolCallId: "call-1", requestContext });
        expect(plugin).not.toHaveBeenCalled();
      });
    });
  });
});
