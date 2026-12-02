import { beforeEach, describe, expect, it, vi } from "vitest";

const capture = vi.fn();
vi.mock("../lib/posthog-server.js", () => ({
  getPosthog: () => ({ capture }),
}));
vi.mock("./user-email.js", () => ({
  resolveUserEmail: vi.fn(async () => "user@example.com"),
  identityProps: (email: string | null) =>
    email ? { user_email: email, $set: { email } } : {},
}));

import {
  classifyAuthFailure,
  extractClientInfo,
  trackMcpRequestReceived,
  trackMcpSessionInitialized,
  trackMcpAuthFailed,
  trackMcpToolsListed,
  trackMcpDiscovery,
  MCP_ANONYMOUS_ID,
} from "./mcp-analytics";
import type { Database } from "@datatorag-mcp/db";

const db = {} as Database;

beforeEach(() => {
  vi.clearAllMocks();
});

describe("classifyAuthFailure", () => {
  it("classifies a token we never issued as invalid", () => {
    expect(classifyAuthFailure(null)).toBe("invalid");
    expect(classifyAuthFailure(undefined)).toBe("invalid");
  });

  it("classifies a revoked token as revoked, even when also expired", () => {
    expect(
      classifyAuthFailure({
        revokedAt: new Date("2026-01-01"),
        expiresAt: new Date("2026-01-01"),
      })
    ).toBe("revoked");
  });

  it("classifies a past expiry as expired", () => {
    expect(
      classifyAuthFailure({ revokedAt: null, expiresAt: new Date(Date.now() - 1000) })
    ).toBe("expired");
  });
});

describe("extractClientInfo", () => {
  it("reads clientInfo from an initialize message", () => {
    expect(
      extractClientInfo({
        jsonrpc: "2.0",
        method: "initialize",
        params: { clientInfo: { name: "Claude", version: "1.2.3" } },
      })
    ).toEqual({ name: "Claude", version: "1.2.3" });
  });

  it("finds initialize inside a JSON-RPC batch", () => {
    expect(
      extractClientInfo([
        { method: "notifications/initialized" },
        { method: "initialize", params: { clientInfo: { name: "cursor" } } },
      ])
    ).toEqual({ name: "cursor", version: undefined });
  });

  it("returns {} for non-initialize traffic and malformed bodies", () => {
    expect(extractClientInfo({ method: "tools/list" })).toEqual({});
    expect(extractClientInfo(undefined)).toEqual({});
    expect(extractClientInfo("not json-rpc")).toEqual({});
    expect(
      extractClientInfo({ method: "initialize", params: { clientInfo: "x" } })
    ).toEqual({});
  });

  it("reads which elicitation modes the client declared, the way the SDK does (SCRUM-466)", () => {
    const init = (capabilities: unknown) => ({ method: "initialize", params: { clientInfo: { name: "c" }, capabilities } });
    expect(extractClientInfo(init({ elicitation: { url: {} } }))).toMatchObject({ elicitationForm: false, elicitationUrl: true });
    expect(extractClientInfo(init({ elicitation: { form: {}, url: {} } }))).toMatchObject({ elicitationForm: true, elicitationUrl: true });
    // An empty object is form only, never URL.
    expect(extractClientInfo(init({ elicitation: {} }))).toMatchObject({ elicitationForm: true, elicitationUrl: false });
    expect(extractClientInfo(init({ sampling: {} }))).toMatchObject({ elicitationForm: false, elicitationUrl: false });
    expect(extractClientInfo(init({ elicitation: { url: true } }))).toMatchObject({ elicitationUrl: false });
    const none = extractClientInfo({ method: "initialize", params: { clientInfo: { name: "c" } } });
    expect(none.elicitationForm).toBeUndefined();
    expect(none.elicitationUrl).toBeUndefined();
  });

  it("caps runaway string lengths", () => {
    const { name } = extractClientInfo({
      method: "initialize",
      params: { clientInfo: { name: "x".repeat(500) } },
    });
    expect(name).toHaveLength(200);
  });
});

describe("capture identity", () => {
  it("uses the gateway user id as distinctId so the funnel joins", async () => {
    await trackMcpSessionInitialized(db, "user-123", { clientName: "Claude" });
    expect(capture).toHaveBeenCalledWith(
      expect.objectContaining({
        distinctId: "user-123",
        event: "mcp_session_initialized",
        properties: expect.objectContaining({
          client_name: "Claude",
          transport: "streamable_http",
          authenticated: true,
          user_email: "user@example.com",
        }),
      })
    );
  });

  it("records what the client can be asked through on the session event (SCRUM-466)", async () => {
    await trackMcpSessionInitialized(db, "user-123", { clientName: "Claude Code", elicitationForm: true, elicitationUrl: true });
    expect(capture.mock.calls[0][0].properties).toMatchObject({ elicitation_form: true, elicitation_url: true });
    capture.mockClear();
    await trackMcpSessionInitialized(db, "user-123", { clientName: "x" });
    expect(capture.mock.calls[0][0].properties).toMatchObject({ elicitation_form: false, elicitation_url: false });
  });

  it("captures unauthenticated requests under the stable anonymous id", async () => {
    await trackMcpRequestReceived(db, {
      userId: null,
      authenticated: false,
      action: "initialize",
      method: "POST",
    });
    expect(capture).toHaveBeenCalledWith(
      expect.objectContaining({
        distinctId: MCP_ANONYMOUS_ID,
        properties: expect.objectContaining({ authenticated: false }),
      })
    );
    const props = capture.mock.calls[0][0].properties;
    expect(props.user_email).toBeUndefined();
  });

  it("attributes expired-token failures to the token's owner", async () => {
    await trackMcpAuthFailed(db, {
      userId: "user-123",
      reason: "expired",
      method: "POST",
    });
    expect(capture).toHaveBeenCalledWith(
      expect.objectContaining({
        distinctId: "user-123",
        event: "mcp_auth_failed",
        properties: expect.objectContaining({ reason: "expired" }),
      })
    );
  });

  it("carries who the refused caller was, keeping reason and http_method as they were (SCRUM-464)", async () => {
    const context = {
      path: "/mcp",
      // SCRUM-518: the JSON-RPC method beside the HTTP verb.
      method: "tools/call",
      user_agent: "mcpbeat/1.0",
      client_name: null,
      client_version: null,
      reason_detail: "no_header" as const,
      bearer_present: false,
      peer_hash: "0123456789abcdef",
      peer_prefix: "203.0.113.0/24",
    };
    await trackMcpAuthFailed(db, { userId: null, reason: "missing_credential", method: "POST", context });
    expect(capture.mock.calls[0][0].properties).toMatchObject({
      reason: "missing_credential",
      http_method: "POST",
      ...context,
    });
  });

  it("sends the tool count and nothing about the tools themselves", async () => {
    await trackMcpToolsListed(db, "user-123", { connectorTools: 70, builtinTools: 6 });
    const { properties } = capture.mock.calls[0][0];
    expect(properties.tool_count).toBe(76);
    // Counts and client identity; no key that could carry a tool name.
    expect(Object.keys(properties).sort()).toEqual([
      "$set",
      "authenticated",
      "builtin_tools",
      "client_name",
      "client_version",
      "connector_tools",
      "protocol_version",
      "tool_count",
      "user_email",
    ]);
  });
});

/* SCRUM-256: the tools-listed event says who listed, over which protocol,
 * and how the count splits between connector tools and gateway built-ins.
 * Still nothing about the tools themselves. */
describe("what a tools/list says about the client (SCRUM-256)", () => {
  it("reads the protocol version off the initialize message beside clientInfo", () => {
    expect(
      extractClientInfo({
        jsonrpc: "2.0",
        method: "initialize",
        params: { protocolVersion: "2025-06-18", clientInfo: { name: "Claude", version: "1.2.3" } },
      })
    ).toEqual({ name: "Claude", version: "1.2.3", protocolVersion: "2025-06-18" });
    expect(
      extractClientInfo({ method: "initialize", params: { protocolVersion: 42, clientInfo: { name: "x" } } })
        .protocolVersion
    ).toBeUndefined();
    expect(
      extractClientInfo({ method: "initialize", params: { protocolVersion: "v".repeat(200), clientInfo: {} } })
        .protocolVersion
    ).toHaveLength(50);
  });

  it("sends the split count and the client identity, and still nothing about the tools", async () => {
    await trackMcpToolsListed(db, "user-123", {
      connectorTools: 70,
      builtinTools: 6,
      clientName: "Claude",
      clientVersion: "1.2.3",
      protocolVersion: "2025-06-18",
    });
    const { properties } = capture.mock.calls[0][0];
    expect(properties).toMatchObject({
      tool_count: 76,
      connector_tools: 70,
      builtin_tools: 6,
      client_name: "Claude",
      client_version: "1.2.3",
      protocol_version: "2025-06-18",
    });
    expect(Object.keys(properties).sort()).toEqual([
      "$set",
      "authenticated",
      "builtin_tools",
      "client_name",
      "client_version",
      "connector_tools",
      "protocol_version",
      "tool_count",
      "user_email",
    ]);
  });

  it("writes null, not undefined, when the client said nothing about itself", async () => {
    await trackMcpToolsListed(db, "user-123", { connectorTools: 0, builtinTools: 6 });
    const { properties } = capture.mock.calls[0][0];
    expect(properties).toMatchObject({
      tool_count: 6,
      client_name: null,
      client_version: null,
      protocol_version: null,
    });
  });
});

/* The handshake event still carries auth_kind, so a filter on the property
 * keeps finding every session; since API keys were removed (SCRUM-451) it is
 * always oauth. */
describe("auth kind on the session event", () => {
  it("records oauth, explicitly", async () => {
    await trackMcpSessionInitialized(db, "user-123", { clientName: "Claude" });
    expect(capture.mock.calls[0][0].properties).toMatchObject({ auth_kind: "oauth" });
  });
});

describe("authenticated on mcp_request_received (SCRUM-481)", () => {
  it("is what the caller says, not whether a user id was known: an expired token names its owner and is not authenticated", async () => {
    await trackMcpRequestReceived(db, { userId: "user-123", authenticated: false, action: "initialize", method: "POST" });
    const props = capture.mock.calls[0][0].properties;
    expect(capture.mock.calls[0][0].distinctId).toBe("user-123");
    expect(props.authenticated).toBe(false);
    expect(props.open_discovery).toBe(false);
  });

  it("marks open discovery as unauthenticated discovery", async () => {
    await trackMcpRequestReceived(db, {
      userId: null,
      authenticated: false,
      openDiscovery: true,
      action: "initialize",
      method: "POST",
    });
    expect(capture.mock.calls[0][0].properties).toMatchObject({ authenticated: false, open_discovery: true });
  });

  it("is true for an accepted bearer", async () => {
    await trackMcpRequestReceived(db, { userId: "user-123", authenticated: true, action: "route", method: "POST" });
    expect(capture.mock.calls[0][0].properties).toMatchObject({ authenticated: true, open_discovery: false });
  });
});

describe("trackMcpDiscovery (SCRUM-481)", () => {
  const base = {
    method: "tools/list",
    httpMethod: "POST",
    clientName: "",
    clientVersion: "",
    userAgent: "probe/1.0",
    protocolVersion: "2025-06-18",
    outcome: "served" as const,
    serverSha: "abc123",
    discoveryId: "d".repeat(32),
    peerHash: "p".repeat(16),
  };

  it("captures under the discovery id with no person profile, authenticated=false, and every property", async () => {
    await trackMcpDiscovery(db, base);
    const call = capture.mock.calls[0][0];
    expect(call.event).toBe("mcp_discovery");
    expect(call.distinctId).toBe("d".repeat(32));
    expect(call.properties).toMatchObject({
      method: "tools/list",
      http_method: "POST",
      client_name: "",
      client_version: "",
      user_agent: "probe/1.0",
      protocol_version: "2025-06-18",
      rate_limited: false,
      outcome: "served",
      server_sha: "abc123",
      discovery_id: "d".repeat(32),
      peer_hash: "p".repeat(16),
      authenticated: false,
      $process_person_profile: false,
    });
    expect(call.properties.user_email).toBeUndefined();
  });

  it("says rate_limited for a limited request", async () => {
    await trackMcpDiscovery(db, { ...base, outcome: "rate_limited" });
    expect(capture.mock.calls[0][0].properties).toMatchObject({ rate_limited: true, outcome: "rate_limited" });
  });

  it("falls back to the anonymous id without a salt, never an address", async () => {
    await trackMcpDiscovery(db, { ...base, discoveryId: null, peerHash: null });
    expect(capture.mock.calls[0][0].distinctId).toBe(MCP_ANONYMOUS_ID);
  });
});
