/**
 * A database throw in tools/list, prompts/list or prompts/get never reaches
 * an MCP client with its detail. The request stays a JSON-RPC error with
 * code -32603, as before, but its message is the generic sentence; the
 * server log keeps the detail. A deliberate McpError (an unknown prompt)
 * keeps its own code and words.
 *
 * Same harness as the thrown-errors test: a real MCP client over an
 * in-memory transport, the reads behind each handler mocked.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { Database } from "@datatorag-mcp/db";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

vi.mock("./track", () => ({
  trackToolCall: vi.fn().mockResolvedValue(undefined),
  trackSkillApplied: vi.fn().mockResolvedValue(undefined),
  trackSkillEvent: vi.fn().mockResolvedValue(undefined),
  trackSkillSearched: vi.fn().mockResolvedValue(undefined),
  trackConnectLinkEvent: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("./mcp-analytics", () => ({
  trackMcpToolsListed: vi.fn().mockResolvedValue(undefined),
}));
const listUserToolRows = vi.fn();
vi.mock("./user-tools", () => ({
  listUserToolRows: (...args: unknown[]) => listUserToolRows(...args),
  buildPluginServerUrl: () => "http://127.0.0.1:40000/mcp",
  callPluginToolOnce: vi.fn(),
}));
const getAllSkills = vi.fn();
const getSkillBySlug = vi.fn();
vi.mock("@/lib/skills", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/skills")>()),
  getAllSkills: (...args: unknown[]) => getAllSkills(...args),
  getSkillBySlug: (...args: unknown[]) => getSkillBySlug(...args),
}));

import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { createMcpServer } from "./mcp-server";
import type { ConnectionPool } from "./pool";
import { GENERIC_ERROR_MESSAGE } from "../lib/errors";

const dbMock = {} as unknown as Database;
const poolMock = { acquire: vi.fn(), release: vi.fn() } as unknown as ConnectionPool;

const DB_DETAIL = "write CONNECT_TIMEOUT db.internal:5432";
const LEAKS = ["5432", "db.internal", "127.0.0.1", "/"];

async function connectedClient() {
  const server = createMcpServer("user-1", dbMock, poolMock, { baseUrl: "https://gw.example.test" });
  const client = new Client({ name: "test-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

/** The JSON-RPC error a request was refused with, or a failure if it was
 * answered. */
async function refusal(request: (client: Client) => Promise<unknown>): Promise<McpError> {
  const client = await connectedClient();
  const outcome = await request(client).then(
    (answer) => ({ answer }),
    (error: unknown) => ({ error })
  );
  if (!("error" in outcome)) throw new Error(`expected a JSON-RPC error, got ${JSON.stringify(outcome.answer)}`);
  expect(outcome.error).toBeInstanceOf(McpError);
  return outcome.error as McpError;
}

/** What the client holds for a server's McpError: the SDK prefixes "MCP
 * error <code>: " on each side, so the server's own McpError message (already
 * prefixed once) arrives prefixed again. */
const received = (code: ErrorCode, message: string) => `MCP error ${code}: ${new McpError(code, message).message}`;

function expectGeneric(error: McpError) {
  expect(error.code).toBe(ErrorCode.InternalError);
  expect(error.message).toBe(received(ErrorCode.InternalError, GENERIC_ERROR_MESSAGE));
  const wire = JSON.stringify({ message: error.message, data: error.data });
  for (const leak of LEAKS) expect(wire).not.toContain(leak);
}

let errorLog: ReturnType<typeof vi.spyOn>;
const logged = () => errorLog.mock.calls.map((args: unknown[]) => args.map(String).join(" ")).join("\n");

beforeEach(() => {
  vi.clearAllMocks();
  errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  listUserToolRows.mockResolvedValue([]);
  getAllSkills.mockResolvedValue([]);
  getSkillBySlug.mockResolvedValue(null);
});

afterEach(() => {
  vi.restoreAllMocks();
});

const REQUESTS: Array<[string, (client: Client) => Promise<unknown>, () => void]> = [
  ["tools/list", (c) => c.listTools(), () => listUserToolRows.mockRejectedValue(new Error(DB_DETAIL))],
  ["prompts/list", (c) => c.listPrompts(), () => getAllSkills.mockRejectedValue(new Error(DB_DETAIL))],
  [
    "prompts/get",
    (c) => c.getPrompt({ name: "weekly-digest" }),
    () => getSkillBySlug.mockRejectedValue(new Error(DB_DETAIL)),
  ],
];

describe.each(REQUESTS)("a database throw in %s", (method, request, fail) => {
  beforeEach(() => {
    fail();
  });

  it("answers -32603 with the generic sentence, never the driver text", async () => {
    expectGeneric(await refusal(request));
  });

  it("keeps the detail and the method in the server log", async () => {
    await refusal(request);
    expect(logged()).toContain(DB_DETAIL);
    expect(logged()).toContain(method);
  });
});

describe("the prompt name the caller sent", () => {
  const FORGED = "x\n[route-error] forged line";

  it("is logged JSON-encoded, so it cannot start a log line of its own", async () => {
    getSkillBySlug.mockRejectedValue(new Error(DB_DETAIL));
    expectGeneric(await refusal((c) => c.getPrompt({ name: FORGED })));
    expect(logged()).toContain(JSON.stringify(FORGED));
    expect(logged()).not.toContain(FORGED);
  });
});

describe("a deliberate McpError is unchanged", () => {
  it("an unknown prompt stays InvalidParams with its own words", async () => {
    const error = await refusal((c) => c.getPrompt({ name: "no-such-skill" }));
    expect(error.code).toBe(ErrorCode.InvalidParams);
    expect(error.message).toBe(received(ErrorCode.InvalidParams, 'Unknown prompt: "no-such-skill"'));
    expect(logged()).toBe("");
  });
});
