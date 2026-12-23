/**
 * A stand-in for a connector plugin's HTTP entry point, for tests of how the
 * gateway ends a session.
 *
 * The session handling mirrors the plugins' own (`plugins/gws-mcp/src/index.ts`
 * and its siblings), step for step: one stateful transport per initialize
 * with a random session id, kept in a map from `onsessioninitialized` until
 * `transport.onclose`, which runs when the server receives a DELETE for the
 * session. A request naming a session the map does not hold gets a 404. Keep
 * it in step with the plugins: a test that passes against a server they do
 * not resemble proves nothing about them.
 *
 * What is the test's own: the tools, and three switches that make the server
 * misbehave (a DELETE never answered, a DELETE answered 405, an initialize
 * whose answer stops after its headers).
 */
import { randomUUID } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from "@modelcontextprotocol/sdk/types.js";

export type SeenDelete = {
  headers: IncomingHttpHeaders;
  /** Milliseconds from the request's arrival to its connection ending or its
   * answer being sent; null while neither has happened. */
  settledAfterMs: number | null;
};

export type PluginSessionServer = {
  url: string;
  /** The sessions the server holds, as a plugin holds them. */
  sessions: Map<string, StreamableHTTPServerTransport>;
  /** Every DELETE that reached `/mcp`. */
  deletes: SeenDelete[];
  /** How a DELETE is answered: as a plugin answers it, never, or with a 405. */
  onDelete: "serve" | "hang" | "405";
  /** The next initialize is answered with its headers, the session id among
   * them, and no body. */
  stallNextInitialize: boolean;
  /** Calls to `waits` that have started and not finished. */
  waiting: number;
  /** Ends every session and puts the switches back. */
  reset(): Promise<void>;
  close(): Promise<void>;
};

const TOOLS = ["echo", "refuses", "waits"].map((name) => ({ name, description: name, inputSchema: { type: "object" as const, properties: {} } }));

/** Lets the headers out and drops everything after them. */
function withholdBody(res: ServerResponse): void {
  res.write = (() => {
    res.flushHeaders();
    return true;
  }) as ServerResponse["write"];
  res.end = (() => {
    res.flushHeaders();
    return res;
  }) as ServerResponse["end"];
}

export async function startPluginSessionServer(): Promise<PluginSessionServer> {
  const sessions = new Map<string, StreamableHTTPServerTransport>();

  const buildServer = () => {
    const server = new Server({ name: "plugin-session-server", version: "0.0.0" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      switch (request.params.name) {
        case "echo":
          return { content: [{ type: "text", text: "echoed" }] };
        case "refuses":
          return { content: [{ type: "text", text: "refused" }], isError: true };
        case "waits":
          // Until the session ends, or far longer than any test waits.
          state.waiting++;
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 60_000);
            extra.signal.addEventListener("abort", () => {
              clearTimeout(timer);
              resolve();
            });
          });
          state.waiting--;
          return { content: [{ type: "text", text: "late" }] };
        default:
          // A protocol error, so a test has a call that rejects. (The
          // plugins answer an unknown tool with an error result instead.)
          throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${request.params.name}`);
      }
    });
    return server;
  };

  const httpServer = createServer(async (req, res) => {
    if (req.url !== "/mcp") {
      res.writeHead(404).end("Not found");
      return;
    }

    if (req.method === "DELETE") {
      const arrived = Date.now();
      const seen: SeenDelete = { headers: req.headers, settledAfterMs: null };
      state.deletes.push(seen);
      res.on("close", () => {
        seen.settledAfterMs = Date.now() - arrived;
      });
      if (state.onDelete === "hang") return;
      if (state.onDelete === "405") {
        res.writeHead(405, { Allow: "GET, POST" }).end();
        return;
      }
    }

    // From here down: the plugins' session handling.
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    if (sessionId) {
      const existing = sessions.get(sessionId);
      if (existing) {
        await existing.handleRequest(req, res);
        return;
      }
      res.writeHead(404).end("Session not found");
      return;
    }

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        sessions.set(id, transport);
      },
    });
    const server = buildServer();

    // Exactly the plugins' handler, including what it costs: closing the
    // server closes the transport, which runs this handler again, and the
    // chain stops only when the stack is full. The session is gone by then,
    // and the runtime prints a RangeError for each. A test run that ends
    // sessions here shows those lines; they are the plugins' behavior, not
    // a failure of the test. Change this handler only together with theirs.
    transport.onclose = () => {
      if (transport.sessionId) {
        sessions.delete(transport.sessionId);
      }
      server.close().catch(() => {});
    };
    await server.connect(transport);
    if (state.stallNextInitialize) {
      state.stallNextInitialize = false;
      withholdBody(res);
    }
    await transport.handleRequest(req, res);
  });

  await new Promise<void>((r) => httpServer.listen(0, "127.0.0.1", r));
  const addr = httpServer.address();
  if (typeof addr === "string" || addr === null) throw new Error("no port");

  const state: PluginSessionServer = {
    url: `http://127.0.0.1:${addr.port}/mcp`,
    sessions,
    deletes: [],
    onDelete: "serve",
    stallNextInitialize: false,
    waiting: 0,
    async reset() {
      await Promise.all([...sessions.values()].map((t) => t.close()));
      sessions.clear();
      state.deletes.length = 0;
      state.onDelete = "serve";
      state.stallNextInitialize = false;
    },
    async close() {
      await state.reset();
      httpServer.closeAllConnections();
      await new Promise<void>((r) => httpServer.close(() => r()));
    },
  };
  return state;
}
