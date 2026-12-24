/**
 * SCRUM-518: the OAuth steps a client walks after registering, each refusal
 * and each answer an event, through the REAL authorize, consent and token
 * routers over HTTP on real Postgres. Real rows because two of the answers
 * are read from them: which client a refusal was for, and whether a code
 * exchange is the user's first outside client.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import express from "express";
import cookieParser from "cookie-parser";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import type { Database } from "@datatorag-mcp/db";
import { oauthAccessTokens, oauthAuthorizationCodes, oauthClients, users } from "@datatorag-mcp/db";
import { hashToken } from "@datatorag-mcp/auth";
import { getTestDb, insertTestUser, isDockerAvailable, stopTestDb } from "@/test-utils/db";
import { peerHash } from "../auth-failure-context";

const capture = vi.fn();
vi.mock("../../lib/posthog-server", () => ({ getPosthog: () => ({ capture }) }));
vi.mock("../signup", async (orig) => ({
  ...(await orig<typeof import("../signup")>()),
  onNewUser: vi.fn(async () => undefined),
}));

import { createAuthorizeRouter } from "./authorize";
import { createConsentRouter } from "./consent";
import { createTokenRouter } from "./token";

const dockerAvailable = isDockerAvailable();
let db: Database;
let server: Server;
let base: string;
const realFetch = globalThis.fetch;
const REDIRECT = "http://127.0.0.1:9999/callback";
const SALT = "test-salt";
const PEER = { "cf-connecting-ip": "203.0.113.44", "user-agent": "claude-code/2.1" };

let userEmail = "";
type Google = { token: number; userinfo: number; verified: unknown; hangs: "token" | "userinfo" | null };
const GOOGLE_OK: Google = { token: 200, userinfo: 200, verified: true, hangs: null };
let google: Google = GOOGLE_OK;
/** What a code verifier's SHA-256 looks like: 43 base64url characters. */
const CHALLENGE = createHash("sha256").update("verifier").digest("base64url");
const timedOut = () => new DOMException("The operation was aborted due to timeout", "TimeoutError");
const googleCalls: Array<RequestInit | undefined> = [];

function events(name: string) {
  return capture.mock.calls.map((c) => c[0]).filter((c) => c.event === name);
}

describe.skipIf(!dockerAvailable)("the OAuth funnel events (real db)", () => {
  beforeAll(async () => {
    db = await getTestDb();
    const app = express();
    app.use(cookieParser());
    app.use("/oauth", express.json(), express.urlencoded({ extended: true }));
    server = createServer(app);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address();
    if (typeof addr === "string" || addr === null) throw new Error("no port");
    base = `http://127.0.0.1:${addr.port}`;
    app.use(createAuthorizeRouter(db, { googleClientId: "cid", googleClientSecret: "secret", baseUrl: base, salt: SALT }));
    app.use(createConsentRouter(db, { baseUrl: base, salt: SALT }));
    app.use(createTokenRouter(db, { salt: SALT }));
  }, 120_000);

  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await stopTestDb();
  });

  beforeEach(() => {
    capture.mockClear();
    google = { ...GOOGLE_OK };
    googleCalls.length = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        const u = String(url);
        googleCalls.push(init);
        if (u.startsWith("https://oauth2.googleapis.com/token")) {
          if (google.hangs === "token") throw timedOut();
          return new Response(JSON.stringify({ access_token: "at" }), { status: google.token });
        }
        if (u.startsWith("https://www.googleapis.com/oauth2/v2/userinfo")) {
          if (google.hangs === "userinfo") throw timedOut();
          return new Response(JSON.stringify({ email: userEmail, verified_email: google.verified, name: "Test" }), {
            status: google.userinfo,
          });
        }
        throw new Error(`unexpected fetch in test: ${u}`);
      })
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function setup(clientName: string | null = "Claude") {
    const userId = await insertTestUser(db);
    const [u] = await db.select({ email: users.email }).from(users).where(eq(users.id, userId));
    userEmail = u.email;
    const clientId = randomUUID();
    await db.insert(oauthClients).values({
      clientId,
      redirectUris: [REDIRECT],
      clientName,
      grantTypes: ["authorization_code"],
      responseTypes: ["code"],
      tokenEndpointAuthMethod: "none",
    });
    return { userId, clientId };
  }

  const get = (path: string, headers: Record<string, string> = {}) =>
    realFetch(`${base}${path}`, { redirect: "manual", headers: { ...PEER, ...headers } });

  function authorizeUrl(q: Record<string, string>) {
    return `/oauth/authorize?${new URLSearchParams(q).toString()}`;
  }

  function stateFor(clientId: string, overrides: Record<string, unknown> = {}) {
    return Buffer.from(
      JSON.stringify({
        client_id: clientId,
        redirect_uri: REDIRECT,
        code_challenge: "challenge",
        code_challenge_method: "S256",
        state: "client-state",
        nonce: "n1",
        ...overrides,
      })
    ).toString("base64url");
  }

  const callback = (clientId: string, overrides: Record<string, unknown> = {}) =>
    get(`/oauth/callback?code=g&state=${stateFor(clientId, overrides)}`, { cookie: "mcp_oauth_nonce=n1" });

  function refusal() {
    const all = events("mcp_oauth_refused");
    expect(all).toHaveLength(1);
    expect(JSON.stringify(all[0])).not.toContain("203.0.113");
    expect(all[0].properties.peer_hash).toBe(peerHash(PEER["cf-connecting-ip"], SALT));
    return all[0].properties as Record<string, unknown>;
  }

  describe("mcp_oauth_refused at authorize", () => {
    it("a response type other than code", async () => {
      const { clientId } = await setup();
      const res = await get(authorizeUrl({ response_type: "token", client_id: clientId, redirect_uri: REDIRECT, code_challenge: CHALLENGE }));
      expect(res.status).toBe(400);
      expect(refusal()).toMatchObject({ step: "authorize", reason: "unsupported_response_type" });
    });

    it("missing parameters", async () => {
      const res = await get(authorizeUrl({ response_type: "code", redirect_uri: REDIRECT }));
      expect(res.status).toBe(400);
      expect(refusal()).toMatchObject({ step: "authorize", reason: "missing_parameters", client_id: null });
    });

    it("an unknown client, which is never named", async () => {
      const res = await get(
        authorizeUrl({ response_type: "code", client_id: "made-up-client", redirect_uri: REDIRECT, code_challenge: CHALLENGE })
      );
      expect(res.status).toBe(400);
      const p = refusal();
      expect(p).toMatchObject({ step: "authorize", reason: "unknown_client", client_id: null, client_name: null });
      expect(JSON.stringify(p)).not.toContain("made-up-client");
    });

    it("a redirect URI the client did not register, naming the client", async () => {
      const { clientId } = await setup("Claude");
      const res = await get(
        authorizeUrl({ response_type: "code", client_id: clientId, redirect_uri: "https://elsewhere.example/cb", code_challenge: CHALLENGE })
      );
      expect(res.status).toBe(400);
      expect(refusal()).toMatchObject({
        step: "authorize",
        reason: "redirect_uri_not_registered",
        client_id: clientId,
        client_name: "Claude",
      });
    });

    it.each([
      ["the plain method", { code_challenge_method: "plain" }],
      ["a method we do not know", { code_challenge_method: "s256" }],
      ["a challenge that is too short", { code_challenge: CHALLENGE.slice(1) }],
      ["a challenge that is too long", { code_challenge: `${CHALLENGE}A` }],
      ["a challenge that is not base64url", { code_challenge: `${CHALLENGE.slice(1)}+` }],
    ])("%s is refused before the browser is sent to Google", async (_what, bad) => {
      const { clientId } = await setup("Claude");
      const res = await get(
        authorizeUrl({
          response_type: "code",
          client_id: clientId,
          redirect_uri: REDIRECT,
          code_challenge: CHALLENGE,
          code_challenge_method: "S256",
          ...bad,
        })
      );
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("invalid_request");
      expect(res.headers.getSetCookie()).toEqual([]);
      expect(refusal()).toMatchObject({ step: "authorize", client_id: clientId });
    });

    it("a valid request records no refusal", async () => {
      const { clientId } = await setup();
      const res = await get(authorizeUrl({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: CHALLENGE }));
      expect(res.status).toBe(302);
      expect(events("mcp_oauth_refused")).toHaveLength(0);
    });
  });

  describe("mcp_oauth_refused at the callback", () => {
    it("Google said the person declined", async () => {
      const res = await get("/oauth/callback?error=access_denied&state=x");
      expect(res.status).toBe(400);
      expect(refusal()).toMatchObject({ step: "callback", reason: "google_denied" });
    });

    it("Google sent some other error", async () => {
      const res = await get("/oauth/callback?error=server_error");
      expect(res.status).toBe(400);
      expect(refusal()).toMatchObject({ step: "callback", reason: "google_error" });
    });

    it("no code or state and no error", async () => {
      const res = await get("/oauth/callback");
      expect(res.status).toBe(400);
      expect(refusal()).toMatchObject({ step: "callback", reason: "missing_code_or_state" });
    });

    it("a state that does not parse", async () => {
      const res = await get(`/oauth/callback?code=g&state=${Buffer.from("not json").toString("base64url")}`, { cookie: "mcp_oauth_nonce=n1" });
      expect(res.status).toBe(400);
      expect(refusal()).toMatchObject({ step: "callback", reason: "invalid_state" });
    });

    it("a nonce that does not match the browser's", async () => {
      const { clientId } = await setup();
      const res = await callback(clientId, { nonce: "other" });
      expect(res.status).toBe(400);
      expect(refusal()).toMatchObject({ step: "callback", reason: "state_mismatch" });
    });

    it("a redirect URI the client did not register", async () => {
      const { clientId } = await setup("Claude");
      const res = await callback(clientId, { redirect_uri: "https://elsewhere.example/cb" });
      expect(res.status).toBe(400);
      expect(refusal()).toMatchObject({ step: "callback", reason: "redirect_uri_not_registered", client_id: clientId, client_name: "Claude" });
    });

    it("Google's token exchange failing is a 500, recorded", async () => {
      const { clientId } = await setup("Claude");
      google.token = 500;
      const res = await callback(clientId);
      expect(res.status).toBe(500);
      expect(refusal()).toMatchObject({ step: "callback", reason: "google_token_exchange_failed", client_id: clientId });
    });

    it("Google's user info failing is a 500, recorded", async () => {
      const { clientId } = await setup("Claude");
      google.userinfo = 500;
      const res = await callback(clientId);
      expect(res.status).toBe(500);
      expect(refusal()).toMatchObject({ step: "callback", reason: "google_userinfo_failed", client_id: clientId });
    });
  });

  describe("Google at the callback", () => {
    it.each([
      ["token", "google_token_exchange_failed"],
      ["userinfo", "google_userinfo_failed"],
    ] as const)("a %s call that never answers is the refusal of that step", async (hangs, reason) => {
      const { clientId } = await setup("Claude");
      google.hangs = hangs;
      vi.spyOn(console, "error").mockImplementation(() => {});
      const res = await callback(clientId);
      expect(res.status).toBe(500);
      expect(refusal()).toMatchObject({ step: "callback", reason, client_id: clientId });
    });

    it("gets a deadline on each call", async () => {
      const { clientId } = await setup();
      await callback(clientId);
      expect(googleCalls).toHaveLength(2);
      for (const init of googleCalls) expect(init?.signal).toBeInstanceOf(AbortSignal);
    });

    it.each([[false], [undefined], ["true"]])("an address with verified_email %s reaches no user", async (verified) => {
      const { clientId } = await setup("Claude");
      google.verified = verified;
      vi.spyOn(console, "error").mockImplementation(() => {});
      const res = await callback(clientId);
      expect(res.status).toBe(403);
      expect(await res.text()).toContain("not verified");
      expect(refusal()).toMatchObject({ step: "callback", reason: "google_userinfo_failed", client_id: clientId });
      expect(await db.select().from(oauthAuthorizationCodes).where(eq(oauthAuthorizationCodes.clientId, clientId))).toEqual([]);
    });
  });

  async function consentPage(clientId: string) {
    const res = await callback(clientId);
    const html = await res.text();
    const pending = /name="pending" value="([^"]+)"/.exec(html)?.[1] ?? "";
    const setCookie = res.headers.getSetCookie().find((c) => c.startsWith("mcp_consent_nonce=")) ?? "";
    const nonce = setCookie.split(";")[0].slice("mcp_consent_nonce=".length);
    return { pending, nonce };
  }

  function answer(pending: string, decision: "approve" | "deny", opts: { nonce?: string; origin?: string } = {}) {
    const headers: Record<string, string> = { ...PEER, "content-type": "application/x-www-form-urlencoded", origin: opts.origin ?? base };
    if (opts.nonce !== undefined) headers.cookie = `mcp_consent_nonce=${opts.nonce}`;
    return realFetch(`${base}/oauth/consent`, {
      method: "POST",
      redirect: "manual",
      headers,
      body: new URLSearchParams({ pending, decision }).toString(),
    });
  }

  describe("consent", () => {
    it("Deny is mcp_consent_denied, the user's, with the client", async () => {
      const { userId, clientId } = await setup("Claude");
      const p = await consentPage(clientId);
      capture.mockClear();
      const res = await answer(p.pending, "deny", { nonce: p.nonce });
      expect(res.status).toBe(303);
      await vi.waitFor(() => expect(events("mcp_consent_denied")).toHaveLength(1));
      const [e] = events("mcp_consent_denied");
      expect(e.distinctId).toBe(userId);
      expect(e.properties).toMatchObject({ client_id: clientId, client_name: "Claude", peer_hash: peerHash(PEER["cf-connecting-ip"], SALT) });
    });

    it("Approve is no denial", async () => {
      const { clientId } = await setup();
      const p = await consentPage(clientId);
      capture.mockClear();
      expect((await answer(p.pending, "approve", { nonce: p.nonce })).status).toBe(303);
      await new Promise((r) => setTimeout(r, 20));
      expect(events("mcp_consent_denied")).toHaveLength(0);
      expect(events("mcp_oauth_refused")).toHaveLength(0);
    });

    it("a cross-origin answer is refused at the consent step", async () => {
      const { clientId } = await setup();
      const p = await consentPage(clientId);
      capture.mockClear();
      expect((await answer(p.pending, "approve", { nonce: p.nonce, origin: "https://evil.example" })).status).toBe(403);
      expect(refusal()).toMatchObject({ step: "consent", reason: "cross_origin" });
    });

    it("an answer with no nonce, a wrong one, and a spent page each say which", async () => {
      const { clientId } = await setup();
      const p = await consentPage(clientId);
      capture.mockClear();
      expect((await answer(p.pending, "approve")).status).toBe(400);
      expect(refusal()).toMatchObject({ step: "consent", reason: "consent_bad_request" });
      capture.mockClear();
      expect((await answer(p.pending, "approve", { nonce: "wrong" })).status).toBe(400);
      expect(refusal()).toMatchObject({ step: "consent", reason: "consent_not_found" });
      expect((await answer(p.pending, "approve", { nonce: p.nonce })).status).toBe(303);
      capture.mockClear();
      expect((await answer(p.pending, "approve", { nonce: p.nonce })).status).toBe(400);
      expect(refusal()).toMatchObject({ step: "consent", reason: "consent_expired" });
    });
  });

  describe("mcp_client_connected", () => {
    async function issueCode(userId: string, clientId: string) {
      const verifier = randomBytes(32).toString("base64url");
      const code = `code-${randomUUID()}`;
      await db.insert(oauthAuthorizationCodes).values({
        code,
        codeHash: hashToken(code),
        clientId,
        userId,
        redirectUri: REDIRECT,
        codeChallenge: createHash("sha256").update(verifier).digest("base64url"),
        codeChallengeMethod: "S256",
        expiresAt: new Date(Date.now() + 600_000),
      });
      return { code, verifier };
    }

    async function exchange(clientId: string, c: { code: string; verifier: string }) {
      return realFetch(`${base}/oauth/token`, {
        method: "POST",
        headers: { ...PEER, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: c.code,
          redirect_uri: REDIRECT,
          client_id: clientId,
          code_verifier: c.verifier,
        }),
      });
    }

    async function connected() {
      await vi.waitFor(() => expect(events("mcp_client_connected")).toHaveLength(1));
      return events("mcp_client_connected")[0];
    }

    it("a user's first outside client: true, with the client's name, under the user", async () => {
      const { userId, clientId } = await setup("Claude");
      // The dashboard's own session is not an outside client.
      await db.insert(oauthAccessTokens).values({
        token: `web-${randomUUID()}`,
        clientId: "web",
        userId,
        expiresAt: new Date(Date.now() + 60_000),
      });
      const res = await exchange(clientId, await issueCode(userId, clientId));
      expect(res.status).toBe(200);
      const body = await res.text();
      const e = await connected();
      expect(e.distinctId).toBe(userId);
      expect(e.properties).toMatchObject({
        client_id: clientId,
        client_name: "Claude",
        first_outside_client: true,
        peer_hash: peerHash(PEER["cf-connecting-ip"], SALT),
      });
      // Never a token.
      const { access_token, refresh_token } = JSON.parse(body) as Record<string, string>;
      expect(JSON.stringify(e)).not.toContain(access_token);
      expect(JSON.stringify(e)).not.toContain(refresh_token);
      expect(JSON.stringify(e)).not.toContain("203.0.113");
    });

    it("a second client for the same user: false", async () => {
      const { userId, clientId } = await setup("Claude");
      expect((await exchange(clientId, await issueCode(userId, clientId))).status).toBe(200);
      await connected();
      capture.mockClear();

      const second = randomUUID();
      await db.insert(oauthClients).values({
        clientId: second,
        redirectUris: [REDIRECT],
        clientName: "Cursor",
        grantTypes: ["authorization_code"],
        responseTypes: ["code"],
        tokenEndpointAuthMethod: "none",
      });
      expect((await exchange(second, await issueCode(userId, second))).status).toBe(200);
      expect((await connected()).properties).toMatchObject({ client_name: "Cursor", first_outside_client: false });
    });

    it("an earlier outside token that has since expired still counts as held", async () => {
      const { userId, clientId } = await setup("Claude");
      await db.insert(oauthAccessTokens).values({
        token: `old-${randomUUID()}`,
        clientId: "some-earlier-client",
        userId,
        expiresAt: new Date(Date.now() - 60_000),
      });
      expect((await exchange(clientId, await issueCode(userId, clientId))).status).toBe(200);
      expect((await connected()).properties.first_outside_client).toBe(false);
    });

    it("a failed exchange records no connection", async () => {
      const { userId, clientId } = await setup();
      const c = await issueCode(userId, clientId);
      const res = await exchange(clientId, { ...c, verifier: "wrong" });
      expect(res.status).toBe(400);
      await new Promise((r) => setTimeout(r, 20));
      expect(events("mcp_client_connected")).toHaveLength(0);
    });

    it("a capture that throws never fails the exchange", async () => {
      const { userId, clientId } = await setup();
      capture.mockImplementation(() => {
        throw new Error("posthog down");
      });
      try {
        const res = await exchange(clientId, await issueCode(userId, clientId));
        expect(res.status).toBe(200);
        expect(JSON.parse(await res.text()).access_token).toBeTruthy();
      } finally {
        capture.mockReset();
      }
    });
  });
});
