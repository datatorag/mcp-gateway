/**
 * SCRUM-520 against a real Postgres, through the real dispatch: a tool call's
 * usage row stores the names of its arguments, and no column of that row, nor
 * the analytics event, holds any argument value, or any text a caller planted
 * where a name belongs.
 *
 * Only analytics and the plugin are stand-ins. The registry rows, the
 * allowance check, the tracking and the insert are the real ones. The plugin
 * is a generic one (no connected service), so no token is involved and the
 * call goes to the pool, which answers here.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import type { Database } from "@datatorag-mcp/db";
import { mcpServers, tools } from "@datatorag-mcp/db";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { getTestDb, insertTestUser, isDockerAvailable, stopTestDb } from "../../test-utils/db";
import { PLANTED_ARGUMENT_NAMES, PLANTED_NEEDLES } from "../../test-utils/planted-argument-names";

const capture = vi.fn();
vi.mock("../../lib/posthog-server", () => ({
  getPosthog: () => ({ capture, identify: vi.fn() }),
  shutdownPosthog: vi.fn(),
}));
vi.mock("../../lib/slack", () => ({ sendSlack: vi.fn().mockResolvedValue(undefined) }));
// The allowance check asks whether the user is internal, which reads the
// environment; this suite has none, and the answer does not matter here.
vi.mock("../../lib/brevo", () => ({ isInternalEmail: () => false }));

const { createMcpServer } = await import("../mcp-server");
type ConnectionPool = import("../pool").ConnectionPool;

const dockerAvailable = isDockerAvailable();

const SLUG = "fixture-mcp";
const VALIDATED = `${SLUG}__fixture_search`;
const OPEN = `${SLUG}__fixture_open`;
const STAMP = "smoke_value_stamp_520_db";

const pluginCall = vi.fn();
const poolMock = {
  acquire: vi.fn(async () => ({ callTool: pluginCall })),
  release: vi.fn(),
} as unknown as ConnectionPool;

describe.skipIf(!dockerAvailable)("argument names on the usage row (real Postgres)", () => {
  let db: Database;
  let userId: string;

  beforeAll(async () => {
    db = await getTestDb();
    userId = await insertTestUser(db);
    const [server] = await db
      .insert(mcpServers)
      .values({ slug: SLUG, name: "Fixture", containerPort: 40999, status: "active" })
      .returning({ id: mcpServers.id });
    await db.insert(tools).values([
      {
        mcpServerId: server.id,
        name: "fixture_search",
        namespacedName: VALIDATED,
        inputSchemaJson: {
          type: "object",
          properties: { query: { type: "string" }, max_results: { type: "number" } },
          required: ["query"],
        },
      },
      // No schema: today's behaviour is that such a call is not refused, so
      // whatever names it carries reach the plugin and the row.
      { mcpServerId: server.id, name: "fixture_open", namespacedName: OPEN, inputSchemaJson: null },
    ]);
  }, 120_000);

  afterAll(async () => {
    await stopTestDb();
  });

  beforeEach(async () => {
    // Each case reads the one row its own call wrote.
    await db.execute(sql`DELETE FROM usage_events WHERE user_id = ${userId}`);
    capture.mockClear();
    pluginCall.mockReset();
    pluginCall.mockResolvedValue({ content: [{ type: "text", text: "fixture answered" }] });
  });

  async function call(name: string, args: Record<string, unknown>) {
    const server = createMcpServer(userId, db, poolMock, { baseUrl: "https://gw.example.test" });
    const client = new Client({ name: "test-client", version: "0.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    await client.connect(ct);
    return client.callTool({ name, arguments: args });
  }

  /** The one row for this tool, as JSON text of EVERY column, once the
   * fire-and-forget write has landed. */
  async function newestRow(toolName: string) {
    for (let i = 0; i < 50; i++) {
      const rows = await db.execute<{ argument_names: string | null; all_columns: string }>(sql`
        SELECT u.argument_names, row_to_json(u)::text AS all_columns
        FROM usage_events u
        WHERE u.user_id = ${userId} AND u.tool_name = ${toolName}
      `);
      if (rows.length > 1) throw new Error(`more than one usage row for ${toolName}`);
      if (rows.length === 1) return rows[0];
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`no usage row for ${toolName}`);
  }

  function toolCallEvent() {
    const events = capture.mock.calls.map((c) => c[0]).filter((e) => e.event === "tool_call");
    expect(events).toHaveLength(1);
    return events[0];
  }

  it("a successful call stores its names and none of its values", async () => {
    const result = await call(VALIDATED, { query: STAMP, max_results: 1 });
    expect(result.isError).toBeFalsy();
    const row = await newestRow(VALIDATED);
    expect(row.argument_names).toBe("max_results,query");
    expect(row.all_columns).not.toContain(STAMP);
    const event = toolCallEvent();
    expect(event.properties.argument_names).toBe("max_results,query");
    expect(JSON.stringify(event)).not.toContain(STAMP);
  });

  it("an unknown-argument refusal stores account and the undeclared name, and no value", async () => {
    const result = await call(VALIDATED, { query: STAMP, bogus_arg: STAMP, account: "someone@example.com" });
    expect(result.isError).toBe(true);
    expect(pluginCall).not.toHaveBeenCalled();
    const row = await newestRow(VALIDATED);
    expect(row.argument_names).toBe("account,bogus_arg,query");
    expect(row.all_columns).not.toContain(STAMP);
    expect(toolCallEvent().properties.argument_names).toBe("account,bogus_arg,query");
  });

  it("text planted as argument names is counted, and none of it reaches the row or the event", async () => {
    const p = PLANTED_ARGUMENT_NAMES;
    const result = await call(OPEN, {
      query: STAMP,
      [p.email]: STAMP,
      [p.secretKey]: STAMP,
      [p.shortSecretKey]: STAMP,
      [p.hostToken]: STAMP,
      [p.sentence]: STAMP,
    });
    expect(result.isError).toBeFalsy();
    // The plugin was handed the call as sent: the gateway records less, it
    // does not change what runs.
    expect(Object.keys(pluginCall.mock.calls[0][0].arguments)).toHaveLength(6);

    const row = await newestRow(OPEN);
    expect(row.argument_names).toBe("query,+5 invalid");
    const event = toolCallEvent();
    expect(event.properties.argument_names).toBe("query,+5 invalid");
    const eventText = JSON.stringify(event);
    for (const needle of [...PLANTED_NEEDLES, STAMP]) {
      expect(row.all_columns).not.toContain(needle);
      expect(eventText).not.toContain(needle);
    }
  });
});
