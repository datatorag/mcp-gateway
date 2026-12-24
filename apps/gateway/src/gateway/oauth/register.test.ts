import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Request, Response } from "express";
import type { Database } from "@datatorag-mcp/db";

// SEC-4: the gateway is a public-client-only authorization server. Every
// registration must be recorded and echoed as token_endpoint_auth_method="none",
// even if the client asks for client_secret_post — we never issue a secret.

const capture = vi.fn();
vi.mock("../../lib/posthog-server", () => ({ getPosthog: () => ({ capture }) }));

import { createRegisterRouter } from "./register";

const insertValues = vi.fn();

function handler() {
  const db = {
    insert: () => ({ values: insertValues }),
  } as unknown as Database;
  const router = createRegisterRouter(db, { salt: "test-salt" });
  const layer = router.stack.find((l) => l.route?.path === "/oauth/register");
  return layer!.route!.stack[0].handle as (
    req: Request,
    res: Response
  ) => Promise<void>;
}

function mockRes() {
  const res = {
    status: vi.fn(() => res),
    json: vi.fn(() => res),
  };
  return res as unknown as Response & {
    status: ReturnType<typeof vi.fn>;
    json: ReturnType<typeof vi.fn>;
  };
}

describe("POST /oauth/register", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    insertValues.mockResolvedValue(undefined);
  });

  it("registers a public client (token_endpoint_auth_method='none')", async () => {
    const res = mockRes();
    await handler()(
      { body: { redirect_uris: ["https://client.example/cb"] } } as Request,
      res
    );

    expect(res.status).toHaveBeenCalledWith(201);
    const body = res.json.mock.calls[0][0];
    expect(body.token_endpoint_auth_method).toBe("none");
    expect(typeof body.client_id).toBe("string");
    expect(body.client_id.length).toBeGreaterThan(0);
    // Never persists a confidential method.
    expect(insertValues.mock.calls[0][0].tokenEndpointAuthMethod).toBe("none");
  });

  it("downgrades a requested client_secret_post to public 'none'", async () => {
    const res = mockRes();
    await handler()(
      {
        body: {
          redirect_uris: ["https://client.example/cb"],
          token_endpoint_auth_method: "client_secret_post",
        },
      } as Request,
      res
    );

    expect(res.status).toHaveBeenCalledWith(201);
    expect(res.json.mock.calls[0][0].token_endpoint_auth_method).toBe("none");
    expect(insertValues.mock.calls[0][0].tokenEndpointAuthMethod).toBe("none");
  });

  it("400s when redirect_uris is missing", async () => {
    const res = mockRes();
    await handler()({ body: {} } as Request, res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(insertValues).not.toHaveBeenCalled();
  });
});

/* SCRUM-373: what a client may register as a redirect URI. The code is sent
 * wherever the client registered, so every refused shape is refused before a
 * row is written. */
describe("POST /oauth/register redirect URI rules (SCRUM-373)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    insertValues.mockResolvedValue(undefined);
  });

  async function register(body: Record<string, unknown>) {
    const res = mockRes();
    await handler()({ body } as Request, res);
    return res;
  }

  it.each([
    ["not an array", "https://client.example/cb"],
    ["a non-string element", [42]],
    ["six URIs", Array.from({ length: 6 }, (_, i) => `https://client.example/cb${i}`)],
    ["a 513-character URI", [`https://client.example/${"a".repeat(513 - "https://client.example/".length)}`]],
    ["javascript:", ["javascript:alert(1)"]],
    ["a custom scheme", ["myapp://callback"]],
    ["http on a non-loopback host", ["http://client.example/cb"]],
    ["a fragment", ["https://client.example/cb#frag"]],
    ["an empty fragment", ["https://client.example/cb#"]],
    ["userinfo", ["https://user:pass@client.example/cb"]],
    ["a user name alone", ["https://attacker@client.example/cb"]],
  ])("refuses %s, and writes nothing", async (_name, redirect_uris) => {
    const res = await register({ redirect_uris });
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json.mock.calls[0][0].error).toBe("invalid_redirect_uri");
    expect(insertValues).not.toHaveBeenCalled();
  });

  it.each([
    ["https", "https://claude.ai/api/mcp/auth_callback"],
    ["http on localhost with a port", "http://localhost:33418/callback"],
    ["http on 127.0.0.1 with a port", "http://127.0.0.1:8080/cb"],
    ["http on [::1] with a port", "http://[::1]:5000/cb"],
  ])("accepts %s", async (_name, uri) => {
    const res = await register({ redirect_uris: [uri] });
    expect(res.status).toHaveBeenCalledWith(201);
    expect(insertValues.mock.calls[0][0].redirectUris).toEqual([uri]);
  });

  it("accepts five URIs of 512 characters each, the limits themselves", async () => {
    const base = "https://client.example/";
    const uris = Array.from({ length: 5 }, (_, i) => `${base}${String(i)}${"a".repeat(512 - base.length - 1)}`);
    expect(uris.every((u) => u.length === 512)).toBe(true);
    const res = await register({ redirect_uris: uris });
    expect(res.status).toHaveBeenCalledWith(201);
  });

  it("stores client_name cleaned of control characters and capped at 100", async () => {
    await register({ redirect_uris: ["https://client.example/cb"], client_name: `Claude\n‮Code${"x".repeat(200)}` });
    const stored = insertValues.mock.calls[0][0].clientName as string;
    expect(stored.startsWith("Claude Code")).toBe(true);
    expect([...stored].length).toBe(100);
    expect(stored).not.toMatch(/[\n‮]/);
  });
});

/* SCRUM-518: a refused registration is an event, with a fixed reason per
 * refusal and the client's name cleaned, so a client that never registers
 * can be told from one that tried and was turned away. */
describe("POST /oauth/register refusals are recorded (SCRUM-518)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    insertValues.mockResolvedValue(undefined);
  });

  const reqWith = (body: Record<string, unknown>) =>
    ({ body, headers: { "cf-connecting-ip": "203.0.113.5", "user-agent": "claude-code/2.1" }, socket: {} }) as unknown as Request;

  function refusals() {
    return capture.mock.calls.map((c) => c[0]).filter((c) => c.event === "mcp_client_registration_refused");
  }

  it.each([
    ["no redirect_uris", {}, "redirect_uris_missing"],
    ["six URIs", { redirect_uris: Array.from({ length: 6 }, (_, i) => `https://client.example/cb${i}`) }, "too_many_redirect_uris"],
    ["a non-string URI", { redirect_uris: [42] }, "redirect_uri_not_string"],
    ["a long URI", { redirect_uris: [`https://client.example/${"a".repeat(600)}`] }, "redirect_uri_too_long"],
    ["an unparseable URI", { redirect_uris: ["not a url"] }, "redirect_uri_unparseable"],
    ["a fragment", { redirect_uris: ["https://client.example/cb#x"] }, "redirect_uri_fragment"],
    // Built at run time: a literal URL with credentials in it trips the CI leak scan.
    ["userinfo", { redirect_uris: [["https://u", "p@client.example/cb"].join(":")] }, "redirect_uri_userinfo"],
    ["a custom scheme", { redirect_uris: ["myapp://cb"] }, "redirect_uri_scheme"],
  ])("%s is refused with reason %s", async (_what, body, reason) => {
    const res = mockRes();
    await handler()(reqWith(body), res);
    expect(res.status).toHaveBeenCalledWith(400);
    const [e] = refusals();
    expect(e.properties).toMatchObject({ reason, client_name: null });
    expect(e.properties.$process_person_profile).toBe(false);
    expect(JSON.stringify(e)).not.toContain("203.0.113");
  });

  it("carries the client's name, cleaned and cut", async () => {
    const res = mockRes();
    await handler()(reqWith({ redirect_uris: ["myapp://cb"], client_name: `Claude\n${"x".repeat(200)}` }), res);
    const name = refusals()[0].properties.client_name as string;
    expect(name.startsWith("Claude x")).toBe(true);
    expect([...name].length).toBeLessThanOrEqual(60);
    expect(name).not.toContain("\n");
  });

  it("a name that is not a string is no name", async () => {
    const res = mockRes();
    await handler()(reqWith({ redirect_uris: ["myapp://cb"], client_name: { evil: true } }), res);
    expect(refusals()[0].properties.client_name).toBeNull();
  });

  it("a registration that could not be stored is recorded as storage_failed, and still fails", async () => {
    insertValues.mockRejectedValueOnce(new Error("db down"));
    const res = mockRes();
    await expect(handler()(reqWith({ redirect_uris: ["https://client.example/cb"], client_name: "Claude" }), res)).rejects.toThrow(
      "db down"
    );
    expect(refusals()[0].properties).toMatchObject({ reason: "storage_failed", client_name: "Claude" });
  });

  it("an accepted registration records no refusal", async () => {
    const res = mockRes();
    await handler()(reqWith({ redirect_uris: ["https://client.example/cb"] }), res);
    expect(res.status).toHaveBeenCalledWith(201);
    expect(refusals()).toHaveLength(0);
  });
});

/* What a client asks for beyond what this server does is left out, and
 * nothing it sent under these two names is stored or sent back. */
describe("POST /oauth/register grant and response types", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    insertValues.mockResolvedValue(undefined);
  });

  const BOTH = ["authorization_code", "refresh_token"];

  it.each([
    ["nothing", {}, BOTH],
    ["both grants", { grant_types: BOTH, response_types: ["code"] }, BOTH],
    ["one grant", { grant_types: ["authorization_code"] }, ["authorization_code"]],
    ["a grant we do not have", { grant_types: ["authorization_code", "client_credentials"] }, ["authorization_code"]],
    ["only grants we do not have", { grant_types: ["password"], response_types: ["token"] }, BOTH],
    ["markup", { grant_types: ["<script>"], response_types: ["<script>"] }, BOTH],
    ["a string", { grant_types: "authorization_code", response_types: "code" }, BOTH],
    ["objects", { grant_types: [{ a: 1 }], response_types: { b: 2 } }, BOTH],
    ["null", { grant_types: null, response_types: null }, BOTH],
  ])("asked for %s, registers and answers what it supports", async (_what, asked, grants) => {
    const res = mockRes();
    await handler()({ body: { redirect_uris: ["https://client.example/cb"], ...asked } } as Request, res);
    expect(res.status).toHaveBeenCalledWith(201);
    expect(res.json.mock.calls[0][0]).toMatchObject({ grant_types: grants, response_types: ["code"] });
    expect(insertValues.mock.calls[0][0]).toMatchObject({ grantTypes: grants, responseTypes: ["code"] });
  });
});
