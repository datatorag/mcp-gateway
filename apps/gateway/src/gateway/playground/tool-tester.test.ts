/**
 * The tool tester's in-process call outlasts a file crossing's own deadline.
 *
 * With the SDK's default (60 s), the call's clock started before the
 * crossing's (also 60 s), after the token and scope steps, so a slow
 * crossing came back as a generic 500 while the upload could still land,
 * and a retry duplicated it. The client is stubbed, so what is asserted is
 * the timeout the call is made with.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Database } from "@datatorag-mcp/db";

vi.mock("../mcp-server", () => ({ createToolTesterServer: vi.fn(() => ({ marker: "server" })) }));
const callTool = vi.fn();
const close = vi.fn().mockResolvedValue(undefined);
const connectInProcess = vi.fn();
vi.mock("../in-process-client", () => ({
  connectInProcess: (...args: unknown[]) => connectInProcess(...args),
}));

import { TRANSFER_TIMEOUT_MS } from "../file-crossing";
import {
  callAsToolTester,
  PRE_TRANSFER_MARGIN_MS,
  TOOL_TESTER_CALL_TIMEOUT_MS,
  TOOL_TESTER_CLIENT_NAME,
} from "./tool-tester";

const db = {} as Database;

beforeEach(() => {
  vi.clearAllMocks();
  connectInProcess.mockResolvedValue({ callTool, close });
  callTool.mockResolvedValue({ content: [{ type: "text", text: "ok" }] });
});

describe("callAsToolTester", () => {
  it("calls with a timeout that outlasts the crossing's deadline by the stated margin", async () => {
    await callAsToolTester(db, "user-1", "gws-mcp__drive_upload_file", { file: { type: "upload", id: "u" } });
    const options = callTool.mock.calls[0][2] as { timeout?: number };
    expect(options.timeout).toBe(TOOL_TESTER_CALL_TIMEOUT_MS);
    expect(TOOL_TESTER_CALL_TIMEOUT_MS).toBe(TRANSFER_TIMEOUT_MS + PRE_TRANSFER_MARGIN_MS);
    expect(PRE_TRANSFER_MARGIN_MS).toBeGreaterThan(0);
    expect(options.timeout!).toBeGreaterThan(TRANSFER_TIMEOUT_MS);
  });

  it("connects as the tool tester and closes the client after the call, even when it throws", async () => {
    await callAsToolTester(db, "user-1", "gws-mcp__gmail_search", { query: "x" });
    expect(connectInProcess).toHaveBeenCalledWith({ marker: "server" }, { name: TOOL_TESTER_CLIENT_NAME, version: "1.0.0" });
    expect(close).toHaveBeenCalledTimes(1);

    callTool.mockRejectedValueOnce(new Error("request timed out"));
    await expect(callAsToolTester(db, "user-1", "gws-mcp__gmail_search", { query: "x" })).rejects.toThrow("request timed out");
    expect(close).toHaveBeenCalledTimes(2);
  });

  it("answers content and isError only", async () => {
    callTool.mockResolvedValue({ content: [{ type: "text", text: "no" }], isError: true, _meta: { x: 1 } });
    expect(await callAsToolTester(db, "user-1", "gws-mcp__gmail_search", { query: "x" })).toEqual({
      content: [{ type: "text", text: "no" }],
      isError: true,
    });
  });
});
