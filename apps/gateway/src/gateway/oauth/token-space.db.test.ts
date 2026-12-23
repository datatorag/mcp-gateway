/**
 * The personal space on a real Postgres, for the rows a sign-in leaves:
 * access tokens, refresh tokens, authorization codes, and consents. Nothing
 * issues a row with organization_id set, so each test plants its own, and
 * shows that each endpoint keeps to the space it serves: `/mcp`, the plain
 * token and revoke endpoints, and the dashboard session serve the personal
 * space, and a row of another space is unknown to them, answered as a value
 * nobody issued and left as it was. The token and revoke routers are also
 * built for an organization here, on a path of the test's own, to show that
 * a refresh or a code exchange issues tokens in the space it started in and
 * that a revoke ends nothing in another space. A consent counts only where
 * it was given, and the two listings read personal rows alone.
 */
import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import express from "express";
import type { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import type { Database } from "@datatorag-mcp/db";
import {
  oauthAccessTokens,
  oauthAuthorizationCodes,
  oauthClients,
  oauthConsents,
  oauthRefreshTokens,
  organizations,
} from "@datatorag-mcp/db";
import { hashToken } from "@datatorag-mcp/auth";
import { getTestDb, insertTestUser, isDockerAvailable, stopTestDb } from "@/test-utils/db";
import { liveWebSessionUserId, WEB_SESSION_CLIENT_ID } from "@/lib/web-session";

vi.mock("../../lib/posthog-server", () => ({ getPosthog: () => null }));

const sessionUserId = vi.fn<() => Promise<string | null>>();
vi.mock("@/lib/session", () => ({ getSessionUserId: () => sessionUserId() }));

// The status route reads the shared database module. It is handed the test
// database through a getter, filled in `beforeAll`, so nothing connects when
// the suite is skipped.
let routeDb: Database | undefined;
vi.mock("@/lib/db", () => ({
  get db() {
    if (!routeDb) throw new Error("test db not initialized before route call");
    return routeDb;
  },
}));

const { mcpBearerGate, resolveBearer } = await import("../bearer-auth");
type McpAuthState = import("../bearer-auth").McpAuthState;
const { sendMcpUnauthorized } = await import("../mcp-unauthorized");
const { registerSessionCloser } = await import("../mcp-session");
const { resetDownloadLinks } = await import("../file-download");
const consent = await import("./consent");
const { hasConsent, issueAuthorizationCode } = consent;
const { endGrantForClient } = await import("./grants");
const { listApprovedApps } = await import("./approved-apps");
const { createTokenRouter } = await import("./token");
const { createRevokeRouter } = await import("./revoke");
const { GET: setupStatus } = await import("@/app/api/setup/status/route");

const HOUR = 3_600_000;
const REDIRECT = "http://127.0.0.1:9999/callback";
/** A space as these rows hold it: an organization's id, or null for personal. */
type Space = string | null;
const PERSONAL: Space = null;

/** Where the test mounts the token and revoke routers built for Household A. */
const IN_HOUSEHOLD_A = "/household-a";

/** An address code in the shape an organization's `slug` holds. */
const CODE_ALPHABET = "256789bcdfghjkmnpqrstvwxz";
const organizationCode = () =>
  Array.from({ length: 12 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join("");

describe.skipIf(!isDockerAvailable())("sign-in rows stay in their space (real db)", () => {
  let db: Database;
  let server: Server;
  let base: string;
  let householdA: string;
  let householdB: string;
  /** What the gate handed the `/mcp` handler, request by request. */
  const handed: McpAuthState[] = [];
  const revokedFor = vi.fn((_userId: string) => undefined);

  beforeAll(async () => {
    db = await getTestDb();
    routeDb = db;
    householdA = await organization("Household A");
    householdB = await organization("Household B");

    const app = express();
    // The real gate, and the endpoint's refusal for a bearer that fails it.
    app.use(
      "/mcp",
      mcpBearerGate((raw) => resolveBearer(db, raw), { authed: express.json(), unauthed: express.json() })
    );
    app.all("/mcp", (_req, res) => {
      const state = res.locals.mcpAuth as McpAuthState;
      handed.push(state);
      if (state.header === "present" && state.auth.ok) {
        res.json({ accepted: true });
        return;
      }
      sendMcpUnauthorized(
        res,
        { resourceMetadataUrl: `${base}/.well-known/oauth-protected-resource`, baseUrl: base },
        "invalid_token",
        [`error="invalid_token"`, `error_description="The access token is invalid or expired"`]
      );
    });
    app.use("/oauth", express.json(), express.urlencoded({ extended: true }));
    app.use(createTokenRouter(db));
    app.use(createRevokeRouter(db, { onRevoked: revokedFor }));
    // The same two routers built to serve Household A. Nothing in the product
    // mounts them this way; the prefix exists only in this test.
    app.use(
      IN_HOUSEHOLD_A,
      express.json(),
      createTokenRouter(db, { space: householdA }),
      createRevokeRouter(db, { space: householdA, onRevoked: revokedFor })
    );
    server = createServer(app);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address();
    if (typeof addr === "string" || addr === null) throw new Error("no port");
    base = `http://127.0.0.1:${addr.port}`;
  }, 120_000);

  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    registerSessionCloser(null);
    routeDb = undefined;
    await stopTestDb();
  });

  beforeEach(() => {
    handed.length = 0;
    revokedFor.mockClear();
    registerSessionCloser(async () => 0);
    resetDownloadLinks();
  });

  async function organization(name: string): Promise<string> {
    const [row] = await db
      .insert(organizations)
      .values({ kind: "household", name, slug: organizationCode() })
      .returning({ id: organizations.id });
    return row.id;
  }

  async function client(name = "Claude"): Promise<string> {
    const clientId = randomUUID();
    await db.insert(oauthClients).values({
      clientId,
      clientName: name,
      redirectUris: [REDIRECT],
      grantTypes: ["authorization_code", "refresh_token"],
      responseTypes: ["code"],
    });
    return clientId;
  }

  /** One sign-in's tokens in `space`: an access token and a refresh token in
   * a new family. */
  async function grant(
    userId: string,
    clientId: string,
    space: Space,
    opts: { createdAt?: Date; expiresAt?: Date; revoked?: boolean } = {}
  ) {
    const access = randomBytes(16).toString("base64url");
    const refresh = randomBytes(16).toString("base64url");
    const createdAt = opts.createdAt ?? new Date();
    const expiresAt = opts.expiresAt ?? new Date(Date.now() + HOUR);
    const revokedAt = opts.revoked ? new Date() : null;
    await db.insert(oauthAccessTokens).values({
      token: access,
      tokenHash: hashToken(access),
      clientId,
      userId,
      organizationId: space,
      expiresAt,
      revokedAt,
      createdAt,
    });
    await db.insert(oauthRefreshTokens).values({
      tokenHash: hashToken(refresh),
      clientId,
      userId,
      organizationId: space,
      expiresAt,
      revokedAt,
      familyId: randomUUID(),
      createdAt,
    });
    return { access, refresh };
  }

  /** An unused authorization code in `space`, with the verifier its exchange
   * needs. */
  async function plantCode(userId: string, clientId: string, space: Space) {
    const code = randomBytes(32).toString("base64url");
    const verifier = randomBytes(32).toString("base64url");
    await db.insert(oauthAuthorizationCodes).values({
      code,
      codeHash: hashToken(code),
      clientId,
      userId,
      organizationId: space,
      redirectUri: REDIRECT,
      codeChallenge: createHash("sha256").update(verifier).digest("base64url"),
      codeChallengeMethod: "S256",
      expiresAt: new Date(Date.now() + 10 * 60_000),
    });
    return { code, verifier, clientId };
  }

  async function plantConsent(userId: string, clientId: string, space: Space, createdAt = new Date()) {
    await db.insert(oauthConsents).values({ userId, clientId, organizationId: space, createdAt });
  }

  /** The stored access token a raw value names: its space and whether it was
   * revoked. Read by hash; the value itself is never selected. */
  async function accessRow(raw: string) {
    const [row] = await db
      .select({ space: oauthAccessTokens.organizationId, revokedAt: oauthAccessTokens.revokedAt })
      .from(oauthAccessTokens)
      .where(eq(oauthAccessTokens.tokenHash, hashToken(raw)));
    return row;
  }

  async function refreshRow(raw: string) {
    const [row] = await db
      .select({ space: oauthRefreshTokens.organizationId, revokedAt: oauthRefreshTokens.revokedAt })
      .from(oauthRefreshTokens)
      .where(eq(oauthRefreshTokens.tokenHash, hashToken(raw)));
    return row;
  }

  async function codeRow(raw: string) {
    const [row] = await db
      .select({ space: oauthAuthorizationCodes.organizationId, usedAt: oauthAuthorizationCodes.usedAt })
      .from(oauthAuthorizationCodes)
      .where(eq(oauthAuthorizationCodes.codeHash, hashToken(raw)));
    return row;
  }

  async function consentSpaces(userId: string, clientId: string): Promise<Space[]> {
    const rows = await db
      .select({ space: oauthConsents.organizationId })
      .from(oauthConsents)
      .where(and(eq(oauthConsents.userId, userId), eq(oauthConsents.clientId, clientId)));
    return rows.map((r) => r.space);
  }

  async function post(path: string, body: Record<string, unknown>) {
    const res = await fetch(`${base}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    return {
      status: res.status,
      body: (text ? JSON.parse(text) : {}) as Record<string, string | undefined>,
      /** Everything a caller can tell two answers apart by. */
      wire: { status: res.status, contentType: res.headers.get("content-type"), text },
    };
  }

  /** `at` is the mount: "" for the plain endpoints, or `IN_HOUSEHOLD_A`. */
  const refreshGrant = (refresh: string, clientId: string, at = "") =>
    post(`${at}/oauth/token`, { grant_type: "refresh_token", refresh_token: refresh, client_id: clientId });

  const exchange = (issued: { code: string; verifier: string; clientId: string }, at = "") =>
    post(`${at}/oauth/token`, {
      grant_type: "authorization_code",
      code: issued.code,
      redirect_uri: REDIRECT,
      client_id: issued.clientId,
      code_verifier: issued.verifier,
    });

  const revoke = (token: string, clientId: string, at = "") =>
    post(`${at}/oauth/revoke`, { token, client_id: clientId });

  /** Every sign-in row of a user, as ids and the columns an endpoint could
   * change, so a test can show that a refused request wrote nothing. */
  async function signInRows(userId: string) {
    const [access, refresh, codes] = await Promise.all([
      db
        .select({ id: oauthAccessTokens.id, space: oauthAccessTokens.organizationId, revokedAt: oauthAccessTokens.revokedAt })
        .from(oauthAccessTokens)
        .where(eq(oauthAccessTokens.userId, userId))
        .orderBy(oauthAccessTokens.id),
      db
        .select({
          id: oauthRefreshTokens.id,
          space: oauthRefreshTokens.organizationId,
          revokedAt: oauthRefreshTokens.revokedAt,
          replacedBy: oauthRefreshTokens.replacedByTokenId,
        })
        .from(oauthRefreshTokens)
        .where(eq(oauthRefreshTokens.userId, userId))
        .orderBy(oauthRefreshTokens.id),
      db
        .select({ id: oauthAuthorizationCodes.id, space: oauthAuthorizationCodes.organizationId, usedAt: oauthAuthorizationCodes.usedAt })
        .from(oauthAuthorizationCodes)
        .where(eq(oauthAuthorizationCodes.userId, userId))
        .orderBy(oauthAuthorizationCodes.id),
    ]);
    return { access, refresh, codes };
  }

  /** What a caller of `/mcp` sees for one bearer. */
  async function mcpAnswer(bearer: string) {
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    return {
      status: res.status,
      challenge: res.headers.get("www-authenticate"),
      contentType: res.headers.get("content-type"),
      body: await res.text(),
    };
  }

  const neverIssued = () => randomBytes(16).toString("base64url");

  describe("the bearer on /mcp", () => {
    it("resolves an organization's token exactly as a token nobody issued, whatever else the row says", async () => {
      const userId = await insertTestUser(db);
      const clientId = await client();
      const unknown = await resolveBearer(db, neverIssued());
      expect(unknown).toEqual({ ok: false, reason: "invalid", userId: null });

      const planted = {
        live: await grant(userId, clientId, householdA),
        revoked: await grant(userId, clientId, householdA, { revoked: true }),
        expired: await grant(userId, clientId, householdA, { expiresAt: new Date(Date.now() - HOUR) }),
        dashboardClient: await grant(userId, WEB_SESSION_CLIENT_ID, householdA),
      };
      for (const [which, tokens] of Object.entries(planted)) {
        expect(await resolveBearer(db, tokens.access), which).toEqual(unknown);
      }

      // The same person's personal token for the same client still opens it.
      const mine = await grant(userId, clientId, PERSONAL);
      expect(await resolveBearer(db, mine.access)).toEqual({ ok: true, userId, clientId });
    });

    it("answers it with the unknown token's status, challenge, and body, and hands the handler the same refusal", async () => {
      const userId = await insertTestUser(db);
      const clientId = await client();
      const inOrganization = await grant(userId, clientId, householdA);
      const mine = await grant(userId, clientId, PERSONAL);

      const unknown = await mcpAnswer(neverIssued());
      const refused = await mcpAnswer(inOrganization.access);
      expect(unknown.status).toBe(401);
      expect(unknown.challenge).toContain(`error="invalid_token"`);
      expect(refused).toEqual(unknown);
      expect(handed[1]).toEqual(handed[0]);

      expect((await mcpAnswer(mine.access)).status).toBe(200);
    });
  });

  describe("the refresh grant", () => {
    it("rotates an organization's refresh token into tokens of the same organization, at that organization's endpoint", async () => {
      const userId = await insertTestUser(db);
      const clientId = await client();
      const old = await grant(userId, clientId, householdA);

      const res = await refreshGrant(old.refresh, clientId, IN_HOUSEHOLD_A);

      expect(res.status).toBe(200);
      expect((await accessRow(res.body.access_token!)).space).toBe(householdA);
      expect((await refreshRow(res.body.refresh_token!)).space).toBe(householdA);
      expect((await refreshRow(old.refresh)).revokedAt).not.toBeNull();
      // Still not a token `/mcp` accepts.
      expect((await resolveBearer(db, res.body.access_token!)).ok).toBe(false);
    });

    it("rotates a personal refresh token into personal tokens", async () => {
      const userId = await insertTestUser(db);
      const clientId = await client();
      const old = await grant(userId, clientId, PERSONAL);

      const res = await refreshGrant(old.refresh, clientId);

      expect(res.status).toBe(200);
      expect((await accessRow(res.body.access_token!)).space).toBeNull();
      expect((await refreshRow(res.body.refresh_token!)).space).toBeNull();
      expect(await resolveBearer(db, res.body.access_token!)).toEqual({ ok: true, userId, clientId });
    });

    it("at the plain endpoint answers an organization's refresh token as one nobody issued, and writes nothing", async () => {
      const userId = await insertTestUser(db);
      const clientId = await client();
      const theirs = await grant(userId, clientId, householdA);
      const before = await signInRows(userId);

      const unknown = await refreshGrant(neverIssued(), clientId);
      const refused = await refreshGrant(theirs.refresh, clientId);

      expect(unknown.status).toBe(400);
      expect(unknown.body.error).toBe("invalid_grant");
      expect(refused.wire).toEqual(unknown.wire);
      expect(await signInRows(userId)).toEqual(before);
    });

    it("at the plain endpoint does not treat an organization's spent refresh token as a replay", async () => {
      const userId = await insertTestUser(db);
      const clientId = await client();
      const spent = await grant(userId, clientId, householdA, { revoked: true });
      await grant(userId, clientId, householdA);
      await grant(userId, clientId, PERSONAL);
      const before = await signInRows(userId);

      const unknown = await refreshGrant(neverIssued(), clientId);
      const refused = await refreshGrant(spent.refresh, clientId);

      expect(refused.wire).toEqual(unknown.wire);
      expect(await signInRows(userId)).toEqual(before);
    });

    it("at an organization's endpoint answers a personal refresh token, and another organization's, as one nobody issued", async () => {
      const userId = await insertTestUser(db);
      const clientId = await client();
      const mine = await grant(userId, clientId, PERSONAL);
      const others = await grant(userId, clientId, householdB);
      const before = await signInRows(userId);

      const unknown = await refreshGrant(neverIssued(), clientId, IN_HOUSEHOLD_A);
      expect(unknown.status).toBe(400);
      for (const tokens of [mine, others]) {
        expect((await refreshGrant(tokens.refresh, clientId, IN_HOUSEHOLD_A)).wire).toEqual(unknown.wire);
      }
      expect(await signInRows(userId)).toEqual(before);
    });
  });

  describe("the code exchange", () => {
    it("issues tokens in the organization the code was issued in, at that organization's endpoint", async () => {
      const userId = await insertTestUser(db);
      const clientId = await client();

      const res = await exchange(await plantCode(userId, clientId, householdA), IN_HOUSEHOLD_A);

      expect(res.status).toBe(200);
      expect((await accessRow(res.body.access_token!)).space).toBe(householdA);
      expect((await refreshRow(res.body.refresh_token!)).space).toBe(householdA);
    });

    it("issues personal tokens for a personal code", async () => {
      const userId = await insertTestUser(db);
      const clientId = await client();

      const res = await exchange(await plantCode(userId, clientId, PERSONAL));

      expect(res.status).toBe(200);
      expect((await accessRow(res.body.access_token!)).space).toBeNull();
      expect((await refreshRow(res.body.refresh_token!)).space).toBeNull();
    });

    it("at the plain endpoint answers an organization's code as one nobody issued, and writes nothing", async () => {
      const userId = await insertTestUser(db);
      const clientId = await client();
      const theirs = await plantCode(userId, clientId, householdA);
      const before = await signInRows(userId);

      const unknown = await exchange({ ...theirs, code: neverIssued() });
      const refused = await exchange(theirs);

      expect(unknown.status).toBe(400);
      expect(unknown.body.error).toBe("invalid_grant");
      expect(refused.wire).toEqual(unknown.wire);
      expect(await signInRows(userId)).toEqual(before);
      expect(before.codes).toHaveLength(1);
      expect(before.access).toHaveLength(0);
    });

    it("at an organization's endpoint answers a personal code, and another organization's, as one nobody issued", async () => {
      const userId = await insertTestUser(db);
      const clientId = await client();
      const mine = await plantCode(userId, clientId, PERSONAL);
      const others = await plantCode(userId, clientId, householdB);
      const before = await signInRows(userId);

      const unknown = await exchange({ ...mine, code: neverIssued() }, IN_HOUSEHOLD_A);
      expect(unknown.status).toBe(400);
      for (const issued of [mine, others]) {
        expect((await exchange(issued, IN_HOUSEHOLD_A)).wire).toEqual(unknown.wire);
      }
      expect(await signInRows(userId)).toEqual(before);
    });
  });

  describe("a revoke at the revoke endpoint", () => {
    it("of an access token ends that token and nothing else", async () => {
      const userId = await insertTestUser(db);
      const clientId = await client();
      const mine = await grant(userId, clientId, PERSONAL);
      const second = await grant(userId, clientId, PERSONAL);

      expect((await revoke(mine.access, clientId)).status).toBe(200);

      expect((await accessRow(mine.access)).revokedAt).not.toBeNull();
      expect((await resolveBearer(db, mine.access)).ok).toBe(false);
      expect((await refreshRow(mine.refresh)).revokedAt).toBeNull();
      expect((await accessRow(second.access)).revokedAt).toBeNull();
      expect(revokedFor.mock.calls).toEqual([[userId]]);
      // Sent again, it is a token already ended: nothing more happens.
      const { revokedAt } = await accessRow(mine.access);
      expect((await revoke(mine.access, clientId)).status).toBe(200);
      expect((await accessRow(mine.access)).revokedAt).toEqual(revokedAt);
      expect(revokedFor).toHaveBeenCalledTimes(1);
    });

    it("of an access token answers another client's, another space's, an expired one, and a dashboard session as one nobody issued", async () => {
      const userId = await insertTestUser(db);
      const clientId = await client();
      const mine = await grant(userId, clientId, PERSONAL);
      const theirs = await grant(userId, clientId, householdA);
      const web = await grant(userId, WEB_SESSION_CLIENT_ID, PERSONAL);
      const expired = await grant(userId, clientId, PERSONAL, { expiresAt: new Date(Date.now() - HOUR) });
      const before = await signInRows(userId);

      const unknown = await revoke(neverIssued(), clientId);
      for (const [token, as] of [
        [mine.access, await client("Cursor")],
        [theirs.access, clientId],
        [web.access, WEB_SESSION_CLIENT_ID],
        [expired.access, clientId],
      ]) {
        expect((await revoke(token, as)).wire).toEqual(unknown.wire);
      }
      expect(await signInRows(userId)).toEqual(before);
      expect(revokedFor).not.toHaveBeenCalled();
    });

    it("of a personal refresh token leaves the same client's organization tokens live", async () => {
      const userId = await insertTestUser(db);
      const clientId = await client();
      const mine = await grant(userId, clientId, PERSONAL);
      const theirs = await grant(userId, clientId, householdA);

      const res = await revoke(mine.refresh, clientId);

      expect(res.status).toBe(200);
      expect((await accessRow(mine.access)).revokedAt).not.toBeNull();
      expect((await refreshRow(mine.refresh)).revokedAt).not.toBeNull();
      expect((await accessRow(theirs.access)).revokedAt).toBeNull();
      expect((await refreshRow(theirs.refresh)).revokedAt).toBeNull();
      expect(revokedFor.mock.calls).toEqual([[userId]]);
    });

    it("of an organization's refresh token, at that organization's endpoint, leaves the same client's personal tokens live", async () => {
      const userId = await insertTestUser(db);
      const clientId = await client();
      const mine = await grant(userId, clientId, PERSONAL);
      const theirs = await grant(userId, clientId, householdA);
      const others = await grant(userId, clientId, householdB);

      const res = await revoke(theirs.refresh, clientId, IN_HOUSEHOLD_A);

      expect(res.status).toBe(200);
      expect((await accessRow(theirs.access)).revokedAt).not.toBeNull();
      expect((await refreshRow(theirs.refresh)).revokedAt).not.toBeNull();
      expect((await accessRow(mine.access)).revokedAt).toBeNull();
      expect((await refreshRow(mine.refresh)).revokedAt).toBeNull();
      expect(await resolveBearer(db, mine.access)).toEqual({ ok: true, userId, clientId });
      // Nor another organization's.
      expect((await accessRow(others.access)).revokedAt).toBeNull();
    });

    it("at the plain endpoint answers an organization's refresh token as one nobody issued, and revokes nothing", async () => {
      const userId = await insertTestUser(db);
      const clientId = await client();
      await grant(userId, clientId, PERSONAL);
      const theirs = await grant(userId, clientId, householdA);
      const before = await signInRows(userId);

      const unknown = await revoke(neverIssued(), clientId);
      const refused = await revoke(theirs.refresh, clientId);

      expect(unknown.status).toBe(200);
      expect(refused.wire).toEqual(unknown.wire);
      expect(await signInRows(userId)).toEqual(before);
      // Nor does it reach the side effects of a revoke.
      expect(revokedFor).not.toHaveBeenCalled();
    });

    it("at an organization's endpoint answers a personal refresh token, and another organization's, as one nobody issued", async () => {
      const userId = await insertTestUser(db);
      const clientId = await client();
      const mine = await grant(userId, clientId, PERSONAL);
      const others = await grant(userId, clientId, householdB);
      const before = await signInRows(userId);

      const unknown = await revoke(neverIssued(), clientId, IN_HOUSEHOLD_A);
      for (const tokens of [mine, others]) {
        expect((await revoke(tokens.refresh, clientId, IN_HOUSEHOLD_A)).wire).toEqual(unknown.wire);
      }
      expect(await signInRows(userId)).toEqual(before);
      expect(revokedFor).not.toHaveBeenCalled();
    });
  });

  describe("a replayed refresh token", () => {
    it("that was personal ends the personal access tokens and no organization's", async () => {
      const userId = await insertTestUser(db);
      const clientId = await client();
      const spent = await grant(userId, clientId, PERSONAL, { revoked: true });
      const mine = await grant(userId, clientId, PERSONAL);
      const theirs = await grant(userId, clientId, householdA);

      const res = await refreshGrant(spent.refresh, clientId);

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("invalid_grant");
      expect((await accessRow(mine.access)).revokedAt).not.toBeNull();
      expect((await accessRow(theirs.access)).revokedAt).toBeNull();
    });

    it("that was an organization's, at that organization's endpoint, ends its access tokens and no personal one", async () => {
      const userId = await insertTestUser(db);
      const clientId = await client();
      const spent = await grant(userId, clientId, householdA, { revoked: true });
      const mine = await grant(userId, clientId, PERSONAL);
      const theirs = await grant(userId, clientId, householdA);
      const others = await grant(userId, clientId, householdB);

      const res = await refreshGrant(spent.refresh, clientId, IN_HOUSEHOLD_A);

      expect(res.status).toBe(400);
      expect(res.body.error_description).toBe("Refresh token revoked");
      expect((await accessRow(theirs.access)).revokedAt).not.toBeNull();
      expect((await accessRow(mine.access)).revokedAt).toBeNull();
      expect((await accessRow(others.access)).revokedAt).toBeNull();
    });
  });

  describe("the dashboard session", () => {
    async function webRow(userId: string, space: Space): Promise<string> {
      const token = randomBytes(16).toString("base64url");
      await db.insert(oauthAccessTokens).values({
        token,
        tokenHash: hashToken(token),
        clientId: WEB_SESSION_CLIENT_ID,
        userId,
        organizationId: space,
        expiresAt: new Date(Date.now() + HOUR),
      });
      return token;
    }

    it("is not a live session row that names an organization", async () => {
      const userId = await insertTestUser(db);

      expect(await liveWebSessionUserId(db, await webRow(userId, householdA))).toBeNull();
      expect(await liveWebSessionUserId(db, await webRow(userId, PERSONAL))).toBe(userId);
    });
  });

  describe("ending a grant (the Connections page's Remove)", () => {
    it("in the personal space ends the personal rows and leaves every organization row as it was", async () => {
      const userId = await insertTestUser(db);
      const clientId = await client();
      const mine = await grant(userId, clientId, PERSONAL);
      const myCode = await plantCode(userId, clientId, PERSONAL);
      const theirs = await grant(userId, clientId, householdA);
      const theirCode = await plantCode(userId, clientId, householdA);
      await plantConsent(userId, clientId, householdA);

      const result = await endGrantForClient(db, userId, clientId);

      expect(result).toMatchObject({
        removed: true,
        refreshTokensRevoked: 1,
        accessTokensRevoked: 1,
        codesInvalidated: 1,
        approvalRemoved: false,
      });
      expect((await accessRow(mine.access)).revokedAt).not.toBeNull();
      expect((await refreshRow(mine.refresh)).revokedAt).not.toBeNull();
      expect((await codeRow(myCode.code)).usedAt).not.toBeNull();
      expect((await accessRow(theirs.access)).revokedAt).toBeNull();
      expect((await refreshRow(theirs.refresh)).revokedAt).toBeNull();
      expect((await codeRow(theirCode.code)).usedAt).toBeNull();
      expect(await consentSpaces(userId, clientId)).toEqual([householdA]);
    });

    it("in the personal space finds nothing to end when the client holds only organization rows", async () => {
      const userId = await insertTestUser(db);
      const clientId = await client();
      await grant(userId, clientId, householdA);
      await plantCode(userId, clientId, householdA);
      await plantConsent(userId, clientId, householdA);

      expect(await endGrantForClient(db, userId, clientId)).toEqual({
        removed: false,
        refreshTokensRevoked: 0,
        accessTokensRevoked: 0,
        codesInvalidated: 0,
        approvalRemoved: false,
        sessionsClosed: 0,
      });
    });

    it("in the personal space does not wait on an organization's code that an exchange is holding", async () => {
      const userId = await insertTestUser(db);
      const clientId = await client();
      await grant(userId, clientId, PERSONAL);
      const theirCode = await plantCode(userId, clientId, householdA);

      // The row lock an exchange in flight holds on its code until it commits.
      let release = () => {};
      const released = new Promise<void>((r) => (release = r));
      let lockTaken = () => {};
      const locked = new Promise<void>((r) => (lockTaken = r));
      const exchangeInFlight = db.transaction(async (tx) => {
        await tx
          .select({ id: oauthAuthorizationCodes.id })
          .from(oauthAuthorizationCodes)
          .where(eq(oauthAuthorizationCodes.codeHash, hashToken(theirCode.code)))
          .for("update");
        lockTaken();
        await released;
      });
      await locked;

      const ending = endGrantForClient(db, userId, clientId);
      try {
        const outcome = await Promise.race([
          ending.then(() => "ended"),
          new Promise<string>((r) => setTimeout(() => r("still waiting"), 2_000)),
        ]);
        expect(outcome).toBe("ended");
      } finally {
        release();
        await exchangeInFlight;
        await ending;
      }
      expect((await codeRow(theirCode.code)).usedAt).toBeNull();
    });

    it("in an organization ends that organization's rows and leaves the personal ones as they were", async () => {
      const userId = await insertTestUser(db);
      const clientId = await client();
      const mine = await grant(userId, clientId, PERSONAL);
      const myCode = await plantCode(userId, clientId, PERSONAL);
      await plantConsent(userId, clientId, PERSONAL);
      const theirs = await grant(userId, clientId, householdA);
      const theirCode = await plantCode(userId, clientId, householdA);
      const others = await grant(userId, clientId, householdB);

      const result = await endGrantForClient(db, userId, clientId, householdA);

      expect(result).toMatchObject({
        removed: true,
        refreshTokensRevoked: 1,
        accessTokensRevoked: 1,
        codesInvalidated: 1,
        approvalRemoved: false,
      });
      expect((await accessRow(theirs.access)).revokedAt).not.toBeNull();
      expect((await refreshRow(theirs.refresh)).revokedAt).not.toBeNull();
      expect((await codeRow(theirCode.code)).usedAt).not.toBeNull();
      expect((await accessRow(mine.access)).revokedAt).toBeNull();
      expect((await refreshRow(mine.refresh)).revokedAt).toBeNull();
      expect((await codeRow(myCode.code)).usedAt).toBeNull();
      expect(await consentSpaces(userId, clientId)).toEqual([PERSONAL]);
      expect(await hasConsent(db, userId, clientId)).toBe(true);
      expect((await accessRow(others.access)).revokedAt).toBeNull();
      expect((await refreshRow(others.refresh)).revokedAt).toBeNull();
    });

    it("in an organization removes the consent given in that organization", async () => {
      const userId = await insertTestUser(db);
      const clientId = await client();
      await plantConsent(userId, clientId, householdA);

      const result = await endGrantForClient(db, userId, clientId, householdA);

      expect(result).toMatchObject({ removed: true, approvalRemoved: true });
      expect(await consentSpaces(userId, clientId)).toEqual([]);
    });
  });

  describe("a consent", () => {
    it("given in the personal space does not stand for an organization", async () => {
      const userId = await insertTestUser(db);
      const clientId = await client();
      await plantConsent(userId, clientId, PERSONAL);

      expect(await hasConsent(db, userId, clientId)).toBe(true);
      expect(await hasConsent(db, userId, clientId, householdA)).toBe(false);
    });

    it("given in an organization does not stand for the personal space, nor for another organization", async () => {
      const userId = await insertTestUser(db);
      const clientId = await client();
      await plantConsent(userId, clientId, householdA);

      expect(await hasConsent(db, userId, clientId, householdA)).toBe(true);
      expect(await hasConsent(db, userId, clientId)).toBe(false);
      expect(await hasConsent(db, userId, clientId, householdB)).toBe(false);
    });

    it("is recorded in the space it was given in, the personal one unless named", async () => {
      const userId = await insertTestUser(db);
      const personalClient = await client();
      const organizationClient = await client();

      await consent.recordConsent(db, userId, personalClient);
      await consent.recordConsent(db, userId, organizationClient, householdA);

      expect(await consentSpaces(userId, personalClient)).toEqual([PERSONAL]);
      expect(await consentSpaces(userId, organizationClient)).toEqual([householdA]);
    });
  });

  describe("an authorization code", () => {
    const flow = (clientId: string) => ({
      clientId,
      redirectUri: REDIRECT,
      codeChallenge: createHash("sha256").update("verifier").digest("base64url"),
      codeChallengeMethod: "S256",
      state: null,
      scope: null,
    });
    const codeIn = (url: string) => new URL(url).searchParams.get("code")!;

    it("is issued in the personal space unless a space is named", async () => {
      const userId = await insertTestUser(db);
      const clientId = await client();

      const personal = codeIn(await issueAuthorizationCode(db, userId, flow(clientId)));
      const inOrganization = codeIn(await issueAuthorizationCode(db, userId, flow(clientId), householdA));

      expect((await codeRow(personal)).space).toBeNull();
      expect((await codeRow(inOrganization)).space).toBe(householdA);
    });
  });

  describe("the approved apps list", () => {
    it("lists personal approvals and personal tokens only", async () => {
      const userId = await insertTestUser(db);
      const personalClient = await client("Personal app");
      const approvedInOrganization = await client("Approved in an organization");
      const tokensInOrganization = await client("Signed in to an organization");
      const earlier = new Date(Date.now() - 2 * HOUR);
      await plantConsent(userId, personalClient, PERSONAL, earlier);
      await grant(userId, personalClient, PERSONAL, { createdAt: earlier });
      // The same client was issued newer tokens in an organization.
      await grant(userId, personalClient, householdA);
      await plantConsent(userId, approvedInOrganization, householdA);
      await grant(userId, tokensInOrganization, householdA);

      const apps = await listApprovedApps(db, userId);

      expect(apps.map((a) => a.clientId)).toEqual([personalClient]);
      expect(apps[0].approvedAt).toBe(earlier.toISOString());
      expect(apps[0].lastTokenAt).toBe(earlier.toISOString());
    });

    it("does not list a client whose only live tokens are an organization's", async () => {
      const userId = await insertTestUser(db);
      const clientId = await client();
      // Personal tokens that ended, and live ones in an organization.
      await grant(userId, clientId, PERSONAL, { revoked: true });
      await grant(userId, clientId, householdA);

      expect(await listApprovedApps(db, userId)).toEqual([]);
    });
  });

  describe("the setup status", () => {
    const status = async (userId: string) => {
      sessionUserId.mockResolvedValue(userId);
      const res = await setupStatus({} as NextRequest);
      return (await res.json()) as { agentConnected: boolean; agentClientName: string | null; agentClientNames: string[] };
    };

    it("does not count a client connected to an organization as the person's agent", async () => {
      const userId = await insertTestUser(db);
      const clientId = await client("Organization client");
      await grant(userId, clientId, householdA);

      expect(await status(userId)).toMatchObject({
        agentConnected: false,
        agentClientName: null,
        agentClientNames: [],
      });
    });

    it("names the personal client, and not a newer one connected to an organization", async () => {
      const userId = await insertTestUser(db);
      const personalClient = await client("Personal client");
      const organizationClient = await client("Organization client");
      await grant(userId, personalClient, PERSONAL, { createdAt: new Date(Date.now() - HOUR) });
      await grant(userId, organizationClient, householdA);

      expect(await status(userId)).toMatchObject({
        agentConnected: true,
        agentClientName: "Personal client",
        agentClientNames: ["Personal client"],
      });
    });
  });
});
