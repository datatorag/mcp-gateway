import { describe, expect, it } from "vitest";
import { normalizeToolResult } from "./engine";
import { NOT_CONNECTED_META_KEY } from "../not-connected";

/* SCRUM-225: the runtime's tool results into the classifier's shape. Three
 * shapes are known; anything else is a call with no text, never a throw. */

describe("normalizeToolResult", () => {
  it("reads the flat shape with an MCP content array", () => {
    expect(
      normalizeToolResult({
        toolName: "gws-mcp__gmail_search",
        result: { content: [{ type: "text", text: "3 messages" }], isError: false },
      })
    ).toEqual({ toolName: "gws-mcp__gmail_search", resultText: "3 messages", isError: false, notConnectedService: null });
  });

  it("reads the payload-wrapped shape and the error flag", () => {
    expect(
      normalizeToolResult({
        type: "tool-result",
        payload: {
          toolName: "gws-mcp__gmail_send",
          result: { content: [{ type: "text", text: "google-workspace is not connected." }], isError: true },
        },
      })
    ).toEqual({
      toolName: "gws-mcp__gmail_send",
      resultText: "google-workspace is not connected.",
      isError: true,
      // The words alone are no mark.
      notConnectedService: null,
    });
  });

  it("stringifies a plain-object result and passes a string result through", () => {
    expect(normalizeToolResult({ toolName: "t", output: { ok: true } })).toEqual({
      toolName: "t",
      resultText: '{"ok":true}',
      isError: false,
      notConnectedService: null,
    });
    expect(normalizeToolResult({ toolName: "t", result: "done" })?.resultText).toBe("done");
  });

  it("reads the gateway's not-connected mark from the result's _meta, in either shape", () => {
    const result = {
      content: [{ type: "text", text: "anything" }],
      isError: true,
      _meta: { [NOT_CONNECTED_META_KEY]: { service: "google-workspace", reason: "not_connected" } },
    };
    expect(normalizeToolResult({ toolName: "t", result })?.notConnectedService).toBe("google-workspace");
    expect(normalizeToolResult({ payload: { toolName: "t", result } })?.notConnectedService).toBe("google-workspace");
  });

  it("ignores a mark that does not name a service id", () => {
    for (const mark of [null, "google-workspace", { service: 7 }, { service: "Google Workspace" }, {}]) {
      const result = { content: [], _meta: { [NOT_CONNECTED_META_KEY]: mark } };
      expect(normalizeToolResult({ toolName: "t", result })?.notConnectedService).toBeNull();
    }
  });

  it("returns null for shapes with no tool name", () => {
    expect(normalizeToolResult(null)).toBeNull();
    expect(normalizeToolResult({ result: "x" })).toBeNull();
    expect(normalizeToolResult("string")).toBeNull();
  });
});
