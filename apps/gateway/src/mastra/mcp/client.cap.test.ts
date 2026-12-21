/**
 * The agent's tool wrapper caps a result for the model's context
 * (`capToolOutput`): a result whose serialized form passes the cap becomes a
 * string, and a string has no `_meta`. What the model sees is the capped
 * result and nothing else, on every surface, exactly as before the
 * not-connected mark existed. What a scheduled run needs from the uncapped
 * result (the gateway's mark) is read before the cap and recorded beside it,
 * in the per-call records a skill run puts on its request context
 * (`SKILL_RUN_CALLS_KEY`). A turn without that key records nothing.
 */
import { describe, expect, it } from "vitest";
import { RequestContext } from "@mastra/core/request-context";
import { SKILL_RUN_CALLS_KEY, wrapMcpTools } from "./client";
import { capToolOutput, TOOL_OUTPUT_CAP } from "@/gateway/playground/cap";
import { NOT_CONNECTED_META_KEY } from "@/gateway/not-connected";
import type { CallRecord } from "@/gateway/skills/call-record";

const NAME = "gws-mcp__gmail_list";
const big = "x".repeat(TOOL_OUTPUT_CAP + 5_000);

async function run(result: unknown, requestContext?: RequestContext): Promise<unknown> {
  const tools = wrapMcpTools(
    [{ name: NAME, inputSchema: { type: "object", properties: {} } }],
    async () => result,
    { skillRun: true }
  );
  const execute = (tools[NAME] as unknown as { execute: (input: unknown, ctx?: unknown) => Promise<unknown> }).execute;
  return execute({}, requestContext ? { toolCallId: "call-1", requestContext } : undefined);
}

const MARKED = {
  content: [{ type: "text", text: "Your Google Workspace account needs reconnecting." }],
  structuredContent: { rows: big },
  isError: true,
  _meta: {
    [NOT_CONNECTED_META_KEY]: { service: "google-workspace", reason: "reconnect" },
    "datatorag.com/error": { kind: "http", status: 401 },
  },
};

describe("what the model sees", () => {
  it("an oversized marked result: exactly the capped text it saw before, on chat and on a skill run", async () => {
    const before = capToolOutput(structuredClone(MARKED));
    expect(typeof before).toBe("string");
    expect(await run(structuredClone(MARKED))).toEqual(before);
    const records = new Map<string, CallRecord>();
    const rc = new RequestContext();
    rc.set(SKILL_RUN_CALLS_KEY, records);
    expect(await run(structuredClone(MARKED), rc)).toEqual(before);
  });

  it("an oversized unmarked result: the same capped text as before", async () => {
    const result = { content: [{ type: "text", text: "rows" }], structuredContent: { rows: big } };
    expect(await run(result)).toEqual(capToolOutput(structuredClone(result)));
  });

  it("a result that fits: untouched, mark and all", async () => {
    const result = {
      content: [{ type: "text", text: "not connected" }],
      isError: true,
      _meta: { [NOT_CONNECTED_META_KEY]: { service: "notion", reason: "not_connected" } },
    };
    expect(await run(result)).toBe(result);
  });
});

describe("what a skill run records beside it", () => {
  it("the mark of an oversized result, keyed by the call, read before the cap", async () => {
    const records = new Map<string, CallRecord>();
    const rc = new RequestContext();
    rc.set(SKILL_RUN_CALLS_KEY, records);
    await run(structuredClone(MARKED), rc);
    expect(records.get("call-1")?.mark).toEqual({ service: "google-workspace", reason: "reconnect" });
  });

  it("nothing on a turn whose request context has no records (chat)", async () => {
    const rc = new RequestContext();
    await run(structuredClone(MARKED), rc);
    expect(rc.get(SKILL_RUN_CALLS_KEY)).toBeUndefined();
  });
});
