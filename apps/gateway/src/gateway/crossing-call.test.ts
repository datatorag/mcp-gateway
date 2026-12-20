/**
 * Which in-process calls get the crossing timeout: a call that moves a file,
 * and nothing else.
 */
import { describe, expect, it } from "vitest";
import { crossingCallOptions } from "./crossing-call";
import { CROSSING_CALL_TIMEOUT_MS, FILE_CONSUMING_TOOLS } from "./file-crossing";
import { DOWNLOAD_TOOL, UPLOAD_TOOL } from "./file-download";

const LONG = { timeout: CROSSING_CALL_TIMEOUT_MS };
const ref = { type: "gmail_message", message_id: "m1" };

describe("crossingCallOptions", () => {
  it("gives every file-consuming tool the crossing timeout", () => {
    for (const tool of Object.keys(FILE_CONSUMING_TOOLS)) expect(crossingCallOptions(tool, { file: ref }), tool).toEqual(LONG);
  });

  it("gives the download link tool the crossing timeout: it reads the file", () => {
    expect(crossingCallOptions(DOWNLOAD_TOOL, { file: ref })).toEqual(LONG);
  });

  it("gives an email the crossing timeout only when an attachment is a file reference", () => {
    expect(crossingCallOptions("gws-mcp__gmail_send", { to: "a@example.com", attachments: [ref] })).toEqual(LONG);
    expect(crossingCallOptions("gws-mcp__gmail_send", { to: "a@example.com", attachments: ["drive-id"] })).toBeUndefined();
    expect(crossingCallOptions("gws-mcp__gmail_send", { to: "a@example.com" })).toBeUndefined();
  });

  it("leaves every other call on the SDK's default", () => {
    for (const tool of ["gws-mcp__gmail_search", "atlassian-mcp__jira_get_issue", UPLOAD_TOOL, "list_connected_accounts"]) {
      expect(crossingCallOptions(tool, {}), tool).toBeUndefined();
    }
  });
});
