/**
 * The agent's tool wrapper caps a result for the model's context
 * (`capToolOutput`): a result whose serialized form passes the cap becomes a
 * string, and a string has no `_meta`. The gateway's not-connected mark, the
 * one thing a scheduled run pauses on, is read before that collapse and
 * carried on the capped answer, so an oversized marked result still pauses
 * the schedule. Everything else is capped exactly as before.
 */
import { describe, expect, it } from "vitest";
import { wrapMcpTools } from "./client";
import { TOOL_OUTPUT_CAP } from "@/gateway/playground/cap";
import { NOT_CONNECTED_META_KEY, notConnectedMarkOf } from "@/gateway/not-connected";

const NAME = "gws-mcp__gmail_list";
const big = "x".repeat(TOOL_OUTPUT_CAP + 5_000);

async function run(result: unknown): Promise<unknown> {
  const tools = wrapMcpTools(
    [{ name: NAME, inputSchema: { type: "object", properties: {} } }],
    async () => result,
    { skillRun: true }
  );
  return (tools[NAME] as unknown as { execute: (input: unknown) => Promise<unknown> }).execute({});
}

describe("an oversized tool result", () => {
  it("collapses to capped text when it carries no mark, as before", async () => {
    const out = await run({ content: [{ type: "text", text: "rows" }], structuredContent: { rows: big } });
    expect(typeof out).toBe("string");
    expect((out as string).length).toBe(TOOL_OUTPUT_CAP);
  });

  it("keeps the gateway's mark beside the capped text when it carries one", async () => {
    const mark = { service: "google-workspace", reason: "reconnect" };
    const out = await run({
      content: [{ type: "text", text: "Your Google Workspace account needs reconnecting." }],
      structuredContent: { rows: big },
      isError: true,
      _meta: { [NOT_CONNECTED_META_KEY]: mark, "datatorag.com/error": { kind: "http", status: 401 } },
    });
    expect(notConnectedMarkOf(out)).toEqual(mark);
    const capped = out as { content: Array<{ type: string; text: string }>; isError?: boolean; _meta: Record<string, unknown> };
    expect(capped.isError).toBe(true);
    // The model still reads the same capped text, and only that.
    expect(capped.content).toHaveLength(1);
    expect(capped.content[0]!.text.length).toBe(TOOL_OUTPUT_CAP);
    expect(Object.keys(capped._meta)).toEqual([NOT_CONNECTED_META_KEY]);
    expect(JSON.stringify(out).length).toBeLessThan(TOOL_OUTPUT_CAP + 500);
  });

  it("keeps the access a missing-scope mark names", async () => {
    const mark = { service: "google-workspace", reason: "missing_scope", access: "Gmail" };
    const out = await run({ content: [{ type: "text", text: big }], isError: true, _meta: { [NOT_CONNECTED_META_KEY]: mark } });
    expect(notConnectedMarkOf(out)).toEqual(mark);
  });

  it("leaves a result that fits untouched, mark and all", async () => {
    const result = {
      content: [{ type: "text", text: "not connected" }],
      isError: true,
      _meta: { [NOT_CONNECTED_META_KEY]: { service: "notion", reason: "not_connected" } },
    };
    expect(await run(result)).toBe(result);
  });
});
