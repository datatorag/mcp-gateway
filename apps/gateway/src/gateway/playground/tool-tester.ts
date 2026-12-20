import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Database } from "@datatorag-mcp/db";
import { createMcpServer } from "../mcp-server";
import { ConnectionPool } from "../pool";
import { WEB_SESSION_CLIENT_ID } from "@/lib/web-session";

/**
 * The connections page's tool tester (POST /api/playground/call) as a client
 * of the gateway's own MCP server, built in process for the signed-in user,
 * the way the dashboard agent's client is (`src/mastra/mcp/client.ts`). A
 * tester call is one CallTool dispatch like any other: the carried-link
 * check, the access view, the allowance, argument validation, token and
 * account resolution, the scope pre-check, file crossing, and one tracked,
 * metered `tool_call`.
 *
 * Built on the `mcp` surface with no `baseUrl`: refusals are worded for a
 * person and point at the dashboard by relative path, and no connect link or
 * URL elicitation is made, because this client declares no capabilities.
 */

/** How the tester introduces itself at initialize. Lands as `client_name` on
 * the `tool_call` event and as `client` on the usage row, so tester traffic
 * stays separable from the agent (`datatorag-agent`) and external clients. */
export const TOOL_TESTER_CLIENT_NAME = "datatorag-tool-tester";

/** Credential free by invariant, like the agent's: per-user tokens take the
 * one-shot path inside the server. Only a plugin with no service uses it. */
const testerPool = new ConnectionPool();

/** One tool call through the CallTool dispatch, as the signed-in user. The
 * result is the server's, unchanged. Throws only when the protocol itself
 * refuses the request. */
export async function callAsToolTester(
  db: Database,
  userId: string,
  name: string,
  args: Record<string, unknown>
) {
  const server = createMcpServer(userId, db, testerPool, {
    surface: "mcp",
    // The dashboard session's own client id: nothing is minted for the
    // tester, as nothing is for the agent.
    clientId: WEB_SESSION_CLIENT_ID,
  });
  const client = new Client({ name: TOOL_TESTER_CLIENT_NAME, version: "1.0.0" }, { capabilities: {} });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    return await client.callTool({ name, arguments: args });
  } finally {
    await client.close().catch(() => undefined);
  }
}
