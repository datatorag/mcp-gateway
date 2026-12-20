import type { Database } from "@datatorag-mcp/db";
import { createToolTesterServer } from "../mcp-server";
import { connectInProcess } from "../in-process-client";
import { TRANSFER_TIMEOUT_MS } from "../file-crossing";
import { WEB_SESSION_CLIENT_ID } from "@/lib/web-session";

/**
 * The connections page's tool tester (POST /api/playground/call): one
 * CallTool dispatch on an in-process server from `createToolTesterServer`.
 * What it does and does not skip is on `ToolTesterServerOptions` and
 * `TesterDispatch` in mcp-server.ts.
 */

/** How the tester introduces itself at initialize. */
export const TOOL_TESTER_CLIENT_NAME = "datatorag-tool-tester";

/** What may run inside a tester call before a file crossing's own deadline
 * starts: the allowance read, the destination's token resolution (a refresh
 * is bounded at 10 s), the scope pre-check, and the source's token
 * resolution (another refresh). */
export const PRE_TRANSFER_MARGIN_MS = 30_000;

/** The in-process call's timeout. It outlasts the crossing's own deadline,
 * so a slow crossing answers in its own words (which say whether the file
 * may already have arrived) rather than as a timeout of this call while the
 * upload is still going, which a retry would duplicate. */
export const TOOL_TESTER_CALL_TIMEOUT_MS = TRANSFER_TIMEOUT_MS + PRE_TRANSFER_MARGIN_MS;

export type ToolTesterResult = {
  content?: Array<{ type: string; text?: string }>;
  isError?: boolean;
};

/** One tool call through the CallTool dispatch, as the signed-in user.
 * Throws only when the protocol itself refuses the request or the call
 * times out. */
export async function callAsToolTester(
  db: Database,
  userId: string,
  name: string,
  args: Record<string, unknown>
): Promise<ToolTesterResult> {
  const server = createToolTesterServer(userId, db, {
    surface: "mcp",
    // The dashboard session's own client id: nothing is minted for the
    // tester, as nothing is for the agent.
    clientId: WEB_SESSION_CLIENT_ID,
    unmetered: true,
  });
  const client = await connectInProcess(server, { name: TOOL_TESTER_CLIENT_NAME, version: "1.0.0" });
  try {
    const result = await client.callTool({ name, arguments: args }, undefined, {
      timeout: TOOL_TESTER_CALL_TIMEOUT_MS,
    });
    return {
      content: Array.isArray(result.content) ? result.content : undefined,
      isError: result.isError === true,
    };
  } finally {
    await client.close().catch(() => undefined);
  }
}
