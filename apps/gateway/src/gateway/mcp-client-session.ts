import type { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

/**
 * How long the gateway waits for a server to answer the end of a session.
 * A plugin is on this host and answers at once; a vendor's server is a
 * network round trip away. Nothing waits on the answer, so the limit only
 * bounds how long an unanswered request holds a socket.
 */
export const SESSION_END_LIMIT_MS = 2_000;

/**
 * Tells an MCP server that a client's session is over: one HTTP DELETE with
 * the session id, as the protocol asks of a client that is done.
 *
 * Closing a client does not do this. A close only stops the client's own
 * requests, and a server that keeps a session per initialize (every connector
 * plugin does, with the calling user's access token in it) holds that session
 * until it is told, or until it restarts.
 *
 * Sent with its own request rather than the transport's `terminateSession`,
 * which shares the transport's abort signal: once a client is closed, or a
 * failed connect has closed it, that request can no longer go out. This one
 * does not depend on the client's state, so the caller may close first and
 * need not wait.
 *
 * Never rejects and never throws: a server that refuses, answers 405, or
 * does not answer within the limit keeps its session, and that is the
 * server's to expire. Does nothing when the server gave no session id.
 */
export async function endClientSession(
  transport: StreamableHTTPClientTransport,
  url: URL | string,
  /** The headers the transport was built with, so the server sees the same
   * credential on this request as on the others. */
  headers: Record<string, string> = {}
): Promise<void> {
  const sessionId = transport.sessionId;
  if (!sessionId) return;
  try {
    const sent = new Headers(headers);
    sent.set("mcp-session-id", sessionId);
    if (transport.protocolVersion) sent.set("mcp-protocol-version", transport.protocolVersion);
    const response = await fetch(url, { method: "DELETE", headers: sent, signal: AbortSignal.timeout(SESSION_END_LIMIT_MS) });
    await response.body?.cancel();
  } catch {
    // Nothing to do: the call this session served has already answered.
  }
}
