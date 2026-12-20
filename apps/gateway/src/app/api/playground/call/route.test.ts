/**
 * POST /api/playground/call, the connections page's tool tester, pinned
 * against answers captured from the route before it went through the CallTool
 * dispatch.
 *
 * `old-route-shapes.json` holds what the old route (its own dispatch,
 * `executeUserTool`) answered for each case below, status and body, captured
 * by running this file with `CAPTURE_OLD_ROUTE_SHAPES=1` against that code.
 * Every case here is compared with it.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync, writeFileSync } from "node:fs";
import { NextRequest } from "next/server";

vi.mock("@/lib/session", () => ({ getSessionUserId: vi.fn(async () => "user-1") }));

const selectLimit = vi.fn();
vi.mock("@/lib/db", () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ limit: selectLimit }) }) }) },
}));

const resolveUserEmail = vi.fn();
vi.mock("@/gateway/user-email", () => ({
  resolveUserEmail: (...args: unknown[]) => resolveUserEmail(...args),
}));

const callPluginToolOnce = vi.fn();
vi.mock("@/gateway/user-tools", () => ({
  listUserToolRows: vi.fn().mockResolvedValue([]),
  buildPluginServerUrl: () => "http://127.0.0.1:40000/mcp",
  callPluginToolOnce: (...args: unknown[]) => callPluginToolOnce(...args),
}));

const getServiceToken = vi.fn();
vi.mock("@/gateway/service-token", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/service-token")>()),
  getServiceToken: (...args: unknown[]) => getServiceToken(...args),
}));

import { POST } from "./route";

const SHAPES_FILE = new URL("./old-route-shapes.json", import.meta.url);
const CAPTURE = process.env.CAPTURE_OLD_ROUTE_SHAPES === "1";
type Shape = { status: number; body: unknown };
const OLD: Record<string, Shape> = CAPTURE ? {} : JSON.parse(readFileSync(SHAPES_FILE, "utf8"));

const SERVER_ROW = { id: "srv-1", slug: "gws-mcp", containerPort: 40000, githubRepoUrl: null };
const GWS_RUN_ARGS = { service: "drive", resource: "files", method: "list" };

async function call(body: unknown): Promise<Shape> {
  const res = await POST(
    new NextRequest("http://localhost/api/playground/call", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  );
  return { status: res.status, body: await res.json() };
}

/** Records the answer under `key` when capturing; otherwise returns it. */
async function answer(key: string, body: unknown): Promise<Shape> {
  const got = await call(body);
  if (CAPTURE) OLD[key] = got;
  return got;
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.GWS_RUN_ALLOWED_ACCOUNTS = "listed@example.com";
  resolveUserEmail.mockResolvedValue("someone@example.com");
  selectLimit.mockResolvedValue([SERVER_ROW]);
  getServiceToken.mockResolvedValue("token-fixture");
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  delete process.env.GWS_RUN_ALLOWED_ACCOUNTS;
});

describe("POST /api/playground/call, captured from the old route", () => {
  it("success: the plugin's text blocks, joined, under result", async () => {
    callPluginToolOnce.mockResolvedValue({
      content: [
        { type: "text", text: "first block" },
        { type: "text", text: "second block" },
      ],
    });
    const got = await answer("success", { tool: "gws-mcp__gmail_search", arguments: { query: "from:me" } });
    expect(got).toEqual(OLD.success);
  });

  it("refusal: gws_run for an account not on the allowlist", async () => {
    const got = await answer("gws_run refusal", { tool: "gws-mcp__gws_run", arguments: GWS_RUN_ARGS });
    expect(callPluginToolOnce).not.toHaveBeenCalled();
    expect(got).toEqual(OLD["gws_run refusal"]);
  });

  it("unknown tool: a name with no namespace", async () => {
    const got = await answer("unknown tool, no namespace", { tool: "not_namespaced", arguments: {} });
    expect(got).toEqual(OLD["unknown tool, no namespace"]);
  });

  it("unknown tool: a namespace with no registry row", async () => {
    selectLimit.mockResolvedValue([]);
    const got = await answer("unknown server", { tool: "nope-mcp__do_thing", arguments: {} });
    expect(got).toEqual(OLD["unknown server"]);
  });

  it("missing tool parameter", async () => {
    const got = await answer("missing tool", { arguments: {} });
    expect(got).toEqual(OLD["missing tool"]);
  });

  it("plugin error: an isError result from the plugin", async () => {
    callPluginToolOnce.mockResolvedValue({
      content: [{ type: "text", text: "Gmail API error 404: Requested entity was not found." }],
      isError: true,
      _meta: { "datatorag.com/error": { kind: "http", status: 404, reason: "notFound" } },
    });
    const got = await answer("plugin error result", { tool: "gws-mcp__gmail_read", arguments: { message_id: "m-1" } });
    expect(got).toEqual(OLD["plugin error result"]);
  });

  it("plugin error: the plugin call throws", async () => {
    callPluginToolOnce.mockRejectedValue(new Error("connect ECONNREFUSED 127.0.0.1:40000"));
    const got = await answer("plugin throw", { tool: "gws-mcp__gmail_search", arguments: { query: "x" } });
    expect(got).toEqual(OLD["plugin throw"]);
  });

  it("service not connected", async () => {
    getServiceToken.mockResolvedValue(null);
    const got = await answer("not connected", { tool: "gws-mcp__gmail_search", arguments: { query: "x" } });
    expect(got).toEqual(OLD["not connected"]);
  });
});

if (CAPTURE) {
  describe("capture", () => {
    it("writes the captured answers", () => {
      writeFileSync(SHAPES_FILE, `${JSON.stringify(OLD, null, 2)}\n`);
    });
  });
}
