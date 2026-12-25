import { describe, expect, it } from "vitest";
import { normalizeToolResult } from "./engine";
import { heldForApprovalResult } from "../held-for-approval";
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
    ).toEqual({ toolName: "gws-mcp__gmail_search", resultText: "3 messages", isError: false, succeeded: true, uses: [{ service: "google-workspace", access: "Gmail" }], notConnected: null });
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
      succeeded: false,
      uses: [{ service: "google-workspace", access: "Gmail" }],
      // The words alone are no mark.
      notConnected: null,
    });
  });

  it("stringifies a plain-object result and passes a string result through", () => {
    expect(normalizeToolResult({ toolName: "t", output: { ok: true } })).toEqual({
      toolName: "t",
      resultText: '{"ok":true}',
      isError: false,
      succeeded: true,
      uses: [],
      notConnected: null,
    });
    expect(normalizeToolResult({ toolName: "t", result: "done" })?.resultText).toBe("done");
  });

  it("with no record kept, a string result (what the cap leaves) is not a success", () => {
    expect(normalizeToolResult({ toolName: "t", result: "capped text" })).toMatchObject({ isError: false, succeeded: false });
    expect(normalizeToolResult({ toolName: "t", result: null })?.succeeded).toBe(false);
  });

  it("prefers the record the wrapper kept from the uncapped result, by call id", () => {
    const records = new Map([
      ["call-9", { mark: null, isError: false, succeeded: true, uses: [{ service: "google-workspace", access: "Gmail" }], heldForApproval: false }],
    ]);
    expect(
      normalizeToolResult({ payload: { toolName: "gws-mcp__gmail_list", toolCallId: "call-9", result: "capped" } }, records)
    ).toMatchObject({ succeeded: true, uses: [{ service: "google-workspace", access: "Gmail" }], resultText: "capped" });
  });

  it("reads the gateway's not-connected mark from the result's _meta, in either shape", () => {
    const result = {
      content: [{ type: "text", text: "anything" }],
      isError: true,
      _meta: { [NOT_CONNECTED_META_KEY]: { service: "google-workspace", reason: "not_connected" } },
    };
    const mark = { service: "google-workspace", reason: "not_connected" };
    expect(normalizeToolResult({ toolName: "t", result })?.notConnected).toEqual(mark);
    expect(normalizeToolResult({ payload: { toolName: "t", result } })?.notConnected).toEqual(mark);
  });

  it("says a call was held back when the wrapper's record says so, and leaves the key out otherwise", () => {
    const held = { mark: null, isError: true, succeeded: false, uses: [], heldForApproval: true };
    const records = new Map([["call-1", held], ["call-2", { ...held, heldForApproval: false }]]);
    const raw = (toolCallId: string) => ({ payload: { toolName: "gws-mcp__gmail_send", toolCallId, result: "capped" } });
    expect(normalizeToolResult(raw("call-1"), records)?.heldForApproval).toBe(true);
    expect(normalizeToolResult(raw("call-2"), records)).not.toHaveProperty("heldForApproval");
    // With no record kept, the mark on the result itself is read.
    expect(normalizeToolResult({ toolName: "gws-mcp__gmail_send", result: heldForApprovalResult() })?.heldForApproval).toBe(true);
  });

  it("reads a missing scope's reason and the access it names", () => {
    const result = {
      content: [],
      isError: true,
      _meta: { [NOT_CONNECTED_META_KEY]: { service: "google-workspace", reason: "missing_scope", access: "Gmail" } },
    };
    expect(normalizeToolResult({ toolName: "t", result })?.notConnected).toEqual({
      service: "google-workspace",
      reason: "missing_scope",
      access: "Gmail",
    });
  });

  it("reads a missing scope's account, and only one with no space or control character", () => {
    const of = (account: unknown) =>
      normalizeToolResult({
        toolName: "t",
        result: {
          content: [],
          _meta: { [NOT_CONNECTED_META_KEY]: { service: "google-workspace", reason: "missing_scope", access: "Gmail", account } },
        },
      })?.notConnected;
    expect(of("a@example.com")).toEqual({ service: "google-workspace", reason: "missing_scope", access: "Gmail", account: "a@example.com" });
    for (const bad of ["", "a b@example.com", "a\n@example.com", 7, "x".repeat(255)]) {
      expect(of(bad)).toEqual({ service: "google-workspace", reason: "missing_scope", access: "Gmail" });
    }
  });

  it("keeps an access name only for a missing scope, and only one that reads as a name", () => {
    const of = (mark: unknown) =>
      normalizeToolResult({ toolName: "t", result: { content: [], _meta: { [NOT_CONNECTED_META_KEY]: mark } } })
        ?.notConnected;
    expect(of({ service: "google-workspace", reason: "not_connected", access: "Gmail" })).toEqual({
      service: "google-workspace",
      reason: "not_connected",
    });
    for (const access of ["https://www.googleapis.com/auth/drive", "<b>Gmail</b>", "", 7, "x".repeat(41)]) {
      expect(of({ service: "google-workspace", reason: "missing_scope", access })).toEqual({
        service: "google-workspace",
        reason: "missing_scope",
      });
    }
  });

  it("reads a mark with no known reason as a reconnect, as a bare service always paused", () => {
    expect(
      normalizeToolResult({
        toolName: "t",
        result: { content: [], _meta: { [NOT_CONNECTED_META_KEY]: { service: "notion", reason: "other" } } },
      })?.notConnected
    ).toEqual({ service: "notion", reason: "reconnect" });
  });

  it("ignores a mark that does not name a service id", () => {
    for (const mark of [null, "google-workspace", { service: 7 }, { service: "Google Workspace" }, {}]) {
      const result = { content: [], _meta: { [NOT_CONNECTED_META_KEY]: mark } };
      expect(normalizeToolResult({ toolName: "t", result })?.notConnected).toBeNull();
    }
  });

  it("returns null for shapes with no tool name", () => {
    expect(normalizeToolResult(null)).toBeNull();
    expect(normalizeToolResult({ result: "x" })).toBeNull();
    expect(normalizeToolResult("string")).toBeNull();
  });
});
