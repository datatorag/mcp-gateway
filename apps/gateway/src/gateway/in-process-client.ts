import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { ClientCapabilities } from "@modelcontextprotocol/sdk/types.js";

/**
 * A client of a server built by `createMcpServer`, in this process, over a
 * linked in-memory transport pair: how the dashboard agent
 * (`mastra/mcp/client.ts`), the tool tester (`playground/tool-tester.ts`)
 * and the test runner (`tests/execute.ts`) reach the gateway's own MCP. Each
 * passes its own client name, version and capabilities, which the server
 * reads at initialize.
 *
 * When either side fails to connect, both transports are closed before the
 * error is thrown, so a failed connect leaves nothing open.
 */
export async function connectInProcess(
  server: Server,
  clientInfo: { name: string; version: string },
  capabilities: ClientCapabilities = {}
): Promise<Client> {
  const client = new Client(clientInfo, { capabilities });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  } catch (err) {
    await Promise.allSettled([clientTransport.close(), serverTransport.close()]);
    throw err;
  }
  return client;
}
