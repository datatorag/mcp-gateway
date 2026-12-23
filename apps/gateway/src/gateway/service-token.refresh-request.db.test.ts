/**
 * One refresh with no other caller, for each provider that refreshes under
 * the rotating-token lock, pinned to the byte: the one request that leaves,
 * the token that is handed back, the row that is stored, and the row let go
 * of afterward. Driven through `resolveServiceToken` on an expired
 * connection, the path every tool call takes.
 *
 * The request is read the way `fetch` itself builds it (`new Request`), so
 * the method, the headers, and the body are what goes on the wire, whichever
 * form the code handed them over in. The body is compared as the string that
 * was sent, never parsed: the order of its fields and its encoding are part
 * of what is pinned.
 *
 * Real Postgres, because what is under test is what reaches the row and
 * whether its lock is still held.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/google-revoke", () => ({ revokeGoogleToken: vi.fn(async () => true) }));

import { eq, sql } from "drizzle-orm";
import { serviceConnections, type Database } from "@datatorag-mcp/db";
import { getTestDb, stopTestDb, insertTestUser, isDockerAvailable } from "../test-utils/db";
import { upsertServiceAccount } from "./connected-accounts";
import { resolveServiceToken } from "./service-token";
import { storedTokens } from "../test-utils/stored-tokens";

/** A request as it leaves: header names lowercased and sorted, as `Headers`
 * lists them, and the body as sent. */
type Sent = { url: string; method: string; headers: Array<[string, string]>; body: string };

type Provider = {
  service: string;
  /** What the refresh reads its client credentials from. */
  env: Record<string, string>;
  /** Unset for the test, so the developer's own environment cannot change the request. */
  unset?: string[];
  /** The scopes the connection was granted, where the provider reports any. */
  scope?: string;
  /** The provider's own id and name for the account, where it has one. */
  identity?: { externalAccountId: string; label: string };
  url: string;
  headers: Array<[string, string]>;
  body: string;
  /** Fields of a successful answer beside the tokens and the expiry. */
  answerExtras: Record<string, unknown>;
  /** The lifetime the answer states, in seconds. */
  expiresIn: number;
};

const EMAIL = "owner@example.test";

/** Each app's made-up client, so a pinned body below is written once and
 * reads as the provider sends it: field order, encoding, and separators. */
const ATLASSIAN_CLIENT = { id: "atl-cid", secret: "atl-secret" };
const NOTION_CLIENT = { id: "notion-cid", secret: "notion-secret" };
const SLACK_CLIENT = { id: "slack-cid", secret: "slack-secret" };
const BREVO_CLIENT = { id: "brevo-cid", secret: "brevo-secret" };

/** The Basic authorization value for a client id and secret. */
const basic = (client: { id: string; secret: string }) =>
  `Basic ${Buffer.from(`${client.id}:${client.secret}`).toString("base64")}`;

const PROVIDERS: Provider[] = [
  {
    service: "atlassian",
    env: { ATLASSIAN_CLIENT_ID: ATLASSIAN_CLIENT.id, ATLASSIAN_CLIENT_SECRET: ATLASSIAN_CLIENT.secret },
    url: "https://auth.atlassian.com/oauth/token",
    headers: [["content-type", "application/json"]],
    body: `{"grant_type":"refresh_token","client_id":"${ATLASSIAN_CLIENT.id}","client_secret":"${ATLASSIAN_CLIENT.secret}","refresh_token":"fake-refresh-1"}`,
    answerExtras: {},
    expiresIn: 3600,
  },
  {
    service: "notion",
    env: { NOTION_OAUTH_CLIENT_ID: NOTION_CLIENT.id, NOTION_OAUTH_CLIENT_SECRET: NOTION_CLIENT.secret },
    identity: { externalAccountId: "fake-workspace-id", label: "Example Workspace" },
    url: "https://api.notion.com/v1/oauth/token",
    headers: [
      ["authorization", basic(NOTION_CLIENT)],
      ["content-type", "application/json"],
    ],
    body: '{"grant_type":"refresh_token","refresh_token":"fake-refresh-1"}',
    answerExtras: {},
    expiresIn: 3600,
  },
  {
    service: "posthog",
    // A client with no secret: its id is the address of its metadata document.
    env: { GATEWAY_BASE_URL: "https://gateway.example.test" },
    unset: ["POSTHOG_CONNECTOR_BASE_URL"],
    identity: { externalAccountId: "12345", label: "Example Project" },
    url: "https://oauth.posthog.com/oauth/token/",
    headers: [["content-type", "application/x-www-form-urlencoded"]],
    body: "grant_type=refresh_token&client_id=https%3A%2F%2Fgateway.example.test%2Fauth%2Fposthog%2Fclient.json&refresh_token=fake-refresh-1",
    answerExtras: {},
    expiresIn: 604800,
  },
  {
    service: "slack",
    env: { SLACK_CONNECTOR_CLIENT_ID: SLACK_CLIENT.id, SLACK_CONNECTOR_CLIENT_SECRET: SLACK_CLIENT.secret },
    scope: "channels:read",
    identity: { externalAccountId: "fake-team-id", label: "Example Team" },
    url: "https://slack.com/api/oauth.v2.access",
    headers: [["content-type", "application/x-www-form-urlencoded"]],
    body: `client_id=${SLACK_CLIENT.id}&client_secret=${SLACK_CLIENT.secret}&grant_type=refresh_token&refresh_token=fake-refresh-1`,
    // Slack says `ok` on every answer, and the refresh reads it.
    answerExtras: { ok: true, token_type: "user" },
    expiresIn: 43200,
  },
  {
    service: "brevo",
    env: { BREVO_OAUTH_CLIENT_ID: BREVO_CLIENT.id, BREVO_OAUTH_CLIENT_SECRET: BREVO_CLIENT.secret },
    url: "https://oauth.brevo.com/realms/partner/oauth/token",
    headers: [["content-type", "application/x-www-form-urlencoded"]],
    body: `grant_type=refresh_token&client_id=${BREVO_CLIENT.id}&client_secret=${BREVO_CLIENT.secret}&refresh_token=fake-refresh-1`,
    answerExtras: {},
    expiresIn: 3600,
  },
];

describe.skipIf(!isDockerAvailable())("one refresh with no other caller, per rotating provider", () => {
  let db: Database;
  const savedEnv = { ...process.env };
  let sent: Sent[];
  /** The provider's answer to its nth request. */
  let answer: (n: number) => Record<string, unknown>;

  beforeAll(async () => {
    db = await getTestDb();
  }, 120_000);
  afterAll(async () => {
    await stopTestDb();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    process.env = { ...savedEnv };
  });

  describe.each(PROVIDERS)("$service", (p) => {
    beforeEach(() => {
      Object.assign(process.env, p.env);
      for (const key of p.unset ?? []) delete process.env[key];
      sent = [];
      // The nth answer rotates to pair n + 1; the connection starts on pair 1.
      answer = (n) => ({
        ...p.answerExtras,
        access_token: `fake-access-${n + 1}`,
        refresh_token: `fake-refresh-${n + 1}`,
        expires_in: p.expiresIn,
      });
      // Every request is recorded and answered here, whatever its address,
      // so none leaves the machine and one too many is seen.
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string | URL, init?: RequestInit) => {
          const request = new Request(url, init);
          sent.push({
            url: request.url,
            method: request.method,
            headers: Array.from(request.headers.entries()),
            body: await request.text(),
          });
          return new Response(JSON.stringify(answer(sent.length)), { status: 200 });
        })
      );
    });

    /** A connection on pair 1 whose access token has expired. */
    async function expiredConnection() {
      const userId = await insertTestUser(db);
      await upsertServiceAccount(
        db,
        userId,
        p.service,
        EMAIL,
        { access_token: "fake-access-1", refresh_token: "fake-refresh-1", ...(p.scope ? { scope: p.scope } : {}) },
        null,
        new Date(Date.now() - 1000),
        p.identity ?? {}
      );
      return userId;
    }

    /** What a resolve hands back for this connection with `token`. */
    const handedBack = (token: string) => ({
      token,
      accountEmail: EMAIL,
      scopes: p.scope ?? null,
      ...(p.identity ? { externalAccountId: p.identity.externalAccountId } : {}),
    });

    const stored = (userId: string) => storedTokens(db, { userId });

    async function refreshRecord(userId: string) {
      const [row] = await db
        .select({
          lastRefreshAt: serviceConnections.lastRefreshAt,
          lastRefreshError: serviceConnections.lastRefreshError,
          refreshPermanentFailures: serviceConnections.refreshPermanentFailures,
          scopes: serviceConnections.scopes,
        })
        .from(serviceConnections)
        .where(eq(serviceConnections.userId, userId));
      return row;
    }

    it("sends exactly one request, the same to the byte", async () => {
      const userId = await expiredConnection();
      await resolveServiceToken(db, userId, p.service);
      expect(sent).toEqual([{ url: p.url, method: "POST", headers: p.headers, body: p.body }]);
    });

    it("hands back the answer's access token", async () => {
      const userId = await expiredConnection();
      expect(await resolveServiceToken(db, userId, p.service)).toEqual(handedBack("fake-access-2"));
    });

    it("stores the answer's pair and its expiry, and clears the record of earlier failures", async () => {
      const userId = await expiredConnection();
      // One earlier refusal on the row, so the reset is seen to happen.
      await db
        .update(serviceConnections)
        .set({ lastRefreshAt: new Date(0), lastRefreshError: "invalid_grant", refreshPermanentFailures: 1 })
        .where(eq(serviceConnections.userId, userId));

      const before = Date.now();
      await resolveServiceToken(db, userId, p.service);
      const after = Date.now();

      const row = await stored(userId);
      expect(row.access).toBe("fake-access-2");
      expect(row.refresh).toBe("fake-refresh-2");
      expect(row.expires!.getTime()).toBeGreaterThanOrEqual(before + p.expiresIn * 1000);
      expect(row.expires!.getTime()).toBeLessThanOrEqual(after + p.expiresIn * 1000);

      const record = await refreshRecord(userId);
      expect(record.lastRefreshError).toBeNull();
      expect(record.refreshPermanentFailures).toBe(0);
      expect(record.lastRefreshAt!.getTime()).toBeGreaterThanOrEqual(before);
      expect(record.lastRefreshAt!.getTime()).toBeLessThanOrEqual(after);
      // A refresh never changes what was granted.
      expect(record.scopes).toBe(p.scope ?? null);
    });

    it("keeps the refresh token it had, and stores no expiry, when the answer carries neither", async () => {
      answer = () => ({ ...p.answerExtras, access_token: "fake-access-2" });
      const userId = await expiredConnection();
      expect(await resolveServiceToken(db, userId, p.service)).toEqual(handedBack("fake-access-2"));
      expect(await stored(userId)).toEqual({ access: "fake-access-2", refresh: "fake-refresh-1", expires: null });
    });

    it("lets go of the row: the fresh token is served with no request, and the row can be locked at once", async () => {
      const userId = await expiredConnection();
      await resolveServiceToken(db, userId, p.service);
      expect(sent).toHaveLength(1);

      expect(await resolveServiceToken(db, userId, p.service)).toEqual(handedBack("fake-access-2"));
      expect(sent).toHaveLength(1);

      // NOWAIT fails at once on a row another transaction still holds.
      const locked = await db.transaction((tx) =>
        tx.execute(
          sql`select ${serviceConnections.id} from ${serviceConnections} where ${serviceConnections.userId} = ${userId} for update nowait`
        )
      );
      expect(locked).toHaveLength(1);
    });

    it("leaves nothing of the first refresh behind: the next one is sent, with the rotated refresh token", async () => {
      const userId = await expiredConnection();
      await resolveServiceToken(db, userId, p.service);

      expect(await resolveServiceToken(db, userId, p.service, undefined, { forceRefresh: true })).toEqual(
        handedBack("fake-access-3")
      );
      expect(sent).toEqual([
        { url: p.url, method: "POST", headers: p.headers, body: p.body },
        { url: p.url, method: "POST", headers: p.headers, body: p.body.replace("fake-refresh-1", "fake-refresh-2") },
      ]);
      expect(await stored(userId)).toMatchObject({ access: "fake-access-3", refresh: "fake-refresh-3" });
    });
  });
});
