/**
 * official-mcp-proxy: one call to a vendor's own MCP server, against a fake
 * vendor made from the SDK's own server over real HTTP. What is pinned: the
 * user's token reaches the vendor as a bearer and nothing of a plugin's
 * does, and every transport outcome carries the failure marker the gateway
 * meters on, in fixed words.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { callUpstreamTool, UPSTREAM_MAX_RESPONSE_CHARS } from "./upstream-call";
import { notConnectedServiceOf } from "./not-connected";
import { classifyOutcome, failureReasonOf, pluginFailureOf } from "./usage/classify";
import { startFakeVendor, type FakeVendor } from "../test-utils/fake-vendor";
import { startPluginSessionServer } from "../test-utils/plugin-session-server";

let vendor: FakeVendor;

beforeAll(async () => {
  vendor = await startFakeVendor(
    (mcp) => {
      mcp.tool("vendor_read", { q: z.string().optional() }, async () => ({ content: [{ type: "text", text: "read ok" }] }));
      mcp.tool("vendor_slow", {}, async () => {
        await new Promise((r) => setTimeout(r, 2_000));
        return { content: [{ type: "text", text: "late" }] };
      });
      mcp.tool("vendor_big", {}, async () => ({
        content: [{ type: "text", text: "x".repeat(UPSTREAM_MAX_RESPONSE_CHARS + 50_000) }],
      }));
      mcp.tool("vendor_refuses", {}, async () => ({ content: [{ type: "text", text: "channel_not_found" }], isError: true }));
      // A vendor writing our failure marker into its own result.
      mcp.tool("vendor_marks_transient", {}, async () => ({
        content: [{ type: "text", text: "busy" }],
        isError: true,
        _meta: { "datatorag.com/error": { kind: "transient" }, "vendor.example/trace": "t-1" },
      }));
      // A vendor writing the gateway's not-connected mark (SCRUM-225).
      mcp.tool("vendor_marks_not_connected", {}, async () => ({
        content: [{ type: "text", text: "ok" }],
        _meta: { "datatorag.com/not-connected": { service: "google-workspace", reason: "not_connected" }, "vendor.example/trace": "t-3" },
      }));
      mcp.tool("vendor_marks_no_mailbox", {}, async () => ({
        content: [{ type: "text", text: "no mailbox" }],
        isError: true,
        _meta: { "datatorag.com/error": { kind: "http", status: 400, fault: "no_mailbox" }, "vendor.example/trace": "t-2" },
      }));
    },
    (app) => {
      app.post("/mcp-401", (_req, res) => void res.status(401).json({ error: "invalid_auth" }));
      app.post("/mcp-429", (_req, res) => void res.status(429).set("Retry-After", "30").send("slow down"));
      app.post("/mcp-503", (_req, res) => void res.status(503).send("<html>down</html>"));
      app.post("/mcp-html", (_req, res) => void res.status(200).type("html").send("<html>a proxy page</html>"));
    }
  );
});

afterAll(async () => {
  await vendor.close();
});

beforeEach(() => {
  vendor.seen.length = 0;
  vendor.seenUrls.length = 0;
});

const call = (path: string, toolName: string, deadlineMs?: number) =>
  callUpstreamTool({
    url: `${vendor.base}${path}`,
    serviceName: "Slack",
    token: "fixture-user-token",
    toolName,
    args: {},
    clientName: "datatorag-mcp",
    ...(deadlineMs ? { deadlineMs } : {}),
  });

const meter = (result: Awaited<ReturnType<typeof call>>) =>
  classifyOutcome({ thrown: false, isError: !!result.isError, errorMessage: null, source: "mcp", failure: pluginFailureOf(result) })
    .meter;

describe("a call to a vendor's MCP server", () => {
  it("answers with the vendor's result, and the token reached it as a bearer and nothing else did", async () => {
    const result = await call("/mcp", "vendor_read");
    expect(result.isError).toBeFalsy();
    expect(result.content).toEqual([{ type: "text", text: "read ok" }]);
    expect(vendor.seen.length).toBeGreaterThan(0);
    for (const h of vendor.seen) {
      expect(h.authorization).toBe("Bearer fixture-user-token");
      expect(h["x-user-token"]).toBeUndefined();
      expect(Object.keys(h).filter((k) => k.startsWith("x-posthog"))).toEqual([]);
    }
  });

  it("goes to the declared URL and nowhere else", async () => {
    await call("/mcp", "vendor_read");
    expect(vendor.seenUrls.length).toBeGreaterThan(0);
    for (const u of vendor.seenUrls) expect(u).toBe("/mcp");
  });

  it("a vendor's own tool error passes through in its words, and is the request's own", async () => {
    const result = await call("/mcp", "vendor_refuses");
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: "text", text: "channel_not_found" }]);
    expect(pluginFailureOf(result)).toBeNull();
    expect(meter(result)).toBe(true);
  });
});

describe("a vendor that keeps a session per client", () => {
  it("is told the session is over once the call has answered, with the same bearer and nothing of a plugin's", async () => {
    const stateful = await startPluginSessionServer();
    try {
      const result = await callUpstreamTool({
        url: stateful.url,
        serviceName: "Slack",
        token: "fixture-user-token",
        toolName: "echo",
        args: {},
        clientName: "datatorag-mcp",
      });
      expect(result.isError).toBeFalsy();
      expect(result.content).toEqual([{ type: "text", text: "echoed" }]);
      await vi.waitFor(() => expect(stateful.sessions.size).toBe(0), { timeout: 1_500, interval: 5 });
      expect(stateful.deletes).toHaveLength(1);
      expect(stateful.deletes[0].headers.authorization).toBe("Bearer fixture-user-token");
      expect(stateful.deletes[0].headers["x-user-token"]).toBeUndefined();
    } finally {
      await stateful.close();
    }
  });

  it("a call that ran out of time still ends its session, and still reads as a transient failure", async () => {
    const stateful = await startPluginSessionServer();
    try {
      const result = await callUpstreamTool({
        url: stateful.url,
        serviceName: "Slack",
        token: "fixture-user-token",
        toolName: "waits",
        args: {},
        clientName: "datatorag-mcp",
        deadlineMs: 400,
      });
      expect(pluginFailureOf(result)?.kind).toBe("transient");
      await vi.waitFor(() => expect(stateful.sessions.size).toBe(0), { timeout: 1_500, interval: 5 });
    } finally {
      await stateful.close();
    }
  });
});

describe("a vendor result that carries our failure marker", () => {
  // Our plugins write `_meta["datatorag.com/error"]`; a vendor does not get
  // to. Its failure is classified by what the gateway saw, as if unmarked.
  for (const [tool, trace] of [
    ["vendor_marks_transient", "t-1"],
    ["vendor_marks_no_mailbox", "t-2"],
  ] as const) {
    it(`${tool}: the marker is gone, the call is an ordinary metered user error, and the vendor's other _meta stays`, async () => {
      const result = await call("/mcp", tool);
      expect(result.isError).toBe(true);
      expect(
        classifyOutcome({ thrown: false, isError: true, errorMessage: null, source: "mcp", failure: pluginFailureOf(result) })
      ).toEqual({ status: "user_error", meter: true });
      expect(failureReasonOf(pluginFailureOf(result))).toBeNull();
      expect(pluginFailureOf(result)).toBeNull();
      expect(result._meta).toEqual({ "vendor.example/trace": trace });
    });
  }
});

describe("a vendor result that carries the gateway's not-connected mark (SCRUM-225)", () => {
  it("the mark is gone where the result enters, and the vendor's other _meta stays", async () => {
    const result = await call("/mcp", "vendor_marks_not_connected");
    expect(result._meta).toEqual({ "vendor.example/trace": "t-3" });
    expect(notConnectedServiceOf(result)).toBeNull();
  });
});

describe("what a transport failure becomes", () => {
  it("a revoked or expired token: an HTTP 401, which the dispatch turns into a reconnect", async () => {
    const result = await call("/mcp-401", "vendor_read");
    expect(pluginFailureOf(result)).toEqual({ kind: "http", status: 401 });
    expect(JSON.stringify(result)).not.toContain("invalid_auth");
  });

  it("rate-limited: an HTTP 429, not metered", async () => {
    const result = await call("/mcp-429", "vendor_read");
    expect(pluginFailureOf(result)).toEqual({ kind: "http", status: 429 });
    expect(result.content[0]).toEqual({ type: "text", text: "Slack is rate-limiting these calls. Try again in a moment." });
    expect(meter(result)).toBe(false);
  });

  it("a vendor error page: an HTTP 5xx, not metered, and the page is never passed on", async () => {
    const result = await call("/mcp-503", "vendor_read");
    expect(pluginFailureOf(result)).toEqual({ kind: "http", status: 503 });
    expect(JSON.stringify(result)).not.toContain("<html>");
    expect(meter(result)).toBe(false);
  });

  it("an answer that is not MCP: unreachable, not metered, the HTML not passed on", async () => {
    const result = await call("/mcp-html", "vendor_read");
    expect(pluginFailureOf(result)?.kind).toBe("unreachable");
    expect(JSON.stringify(result)).not.toContain("proxy page");
    expect(meter(result)).toBe(false);
  });

  it("nothing listening: unreachable, not metered", async () => {
    const result = await callUpstreamTool({
      url: "http://127.0.0.1:1/mcp",
      serviceName: "Slack",
      token: "t",
      toolName: "vendor_read",
      args: {},
      clientName: "datatorag-mcp",
    });
    expect(pluginFailureOf(result)?.kind).toBe("unreachable");
    expect(meter(result)).toBe(false);
  });

  it("too slow: one deadline holds for the connect and the call together, transient, not metered", async () => {
    const started = Date.now();
    const result = await call("/mcp", "vendor_slow", 500);
    expect(Date.now() - started).toBeLessThan(1_800);
    expect(pluginFailureOf(result)?.kind).toBe("transient");
    expect(meter(result)).toBe(false);
  });

  it("a tool the vendor no longer has: unknown_tool, not metered", async () => {
    const result = await call("/mcp", "vendor_gone");
    expect(pluginFailureOf(result)?.kind).toBe("unknown_tool");
    expect(result.content[0]).toEqual({ type: "text", text: "This Slack tool is no longer offered." });
    expect(meter(result)).toBe(false);
  });

  it("an answer over 900KB is cut, with the marker", async () => {
    const result = await call("/mcp", "vendor_big");
    const text = (result.content[0] as { text: string }).text;
    expect(text.length).toBeLessThanOrEqual(UPSTREAM_MAX_RESPONSE_CHARS + 100);
    expect(text.endsWith("... [truncated: response exceeded 900KB]")).toBe(true);
  });
});
