/**
 * What ends a dashboard session, on real Postgres: sign-out and "sign in
 * with the other account" revoke the web session the cookie names, and
 * nothing else a value in that cookie could name.
 */
import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import express from "express";
import cookieParser from "cookie-parser";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import type { Database } from "@datatorag-mcp/db";
import { oauthAccessTokens, organizations } from "@datatorag-mcp/db";
import { hashToken } from "@datatorag-mcp/auth";
import { getTestDb, insertTestUser, isDockerAvailable, stopTestDb } from "@/test-utils/db";
import { WEB_SESSION_CLIENT_ID } from "@/lib/web-session";

const dropLinksForUser = vi.fn();
vi.mock("./file-download", async (orig) => ({
  ...(await orig<typeof import("./file-download")>()),
  dropLinksForUser: (userId: string) => dropLinksForUser(userId),
}));
vi.mock("../lib/posthog-server", () => ({ getPosthog: () => null }));

import { createAuthRouter } from "./auth";

/** An address code in the shape an organization's `slug` holds. */
const organizationCode = () => Array.from({ length: 12 }, () => "256789bcdfghjkmnpqrstvwxz"[randomInt(25)]).join("");

describe.skipIf(!isDockerAvailable())("ending a dashboard session (real db)", () => {
  let db: Database;
  let server: Server;
  let base: string;

  beforeAll(async () => {
    db = await getTestDb();
    const app = express();
    app.use(cookieParser());
    server = createServer(app);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address();
    if (typeof addr === "string" || addr === null) throw new Error("no port");
    base = `http://127.0.0.1:${addr.port}`;
    app.use(
      createAuthRouter(db, {
        googleClientId: "cid",
        googleClientSecret: "s",
        gwsClientId: "",
        gwsClientSecret: "",
        atlassianClientId: "",
        atlassianClientSecret: "",
        notionClientId: "",
        notionClientSecret: "",
        baseUrl: base,
      })
    );
  }, 120_000);

  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await stopTestDb();
  });

  beforeEach(() => vi.clearAllMocks());

  async function token(
    userId: string,
    clientId: string,
    organizationId: string | null = null,
    ended: { revokedAt?: Date; expiresAt?: Date } = {}
  ) {
    const raw = randomBytes(16).toString("base64url");
    await db.insert(oauthAccessTokens).values({
      token: raw,
      tokenHash: hashToken(raw),
      clientId,
      userId,
      organizationId,
      expiresAt: new Date(Date.now() + 3_600_000),
      ...ended,
    });
    return raw;
  }

  async function revokedAt(raw: string) {
    const [row] = await db
      .select({ revokedAt: oauthAccessTokens.revokedAt })
      .from(oauthAccessTokens)
      .where(eq(oauthAccessTokens.tokenHash, hashToken(raw)));
    return row.revokedAt;
  }

  describe.each(["/auth/logout", "/auth/connect/switch-account"])("POST %s", (path) => {
    const send = (session: string) =>
      fetch(`${base}${path}`, {
        method: "POST",
        redirect: "manual",
        headers: { cookie: `dtrmcp_session=${session}`, origin: base },
      });

    it("ends the web session and drops its user's links", async () => {
      const userId = await insertTestUser(db);
      const session = await token(userId, WEB_SESSION_CLIENT_ID);
      const elsewhere = await token(userId, WEB_SESSION_CLIENT_ID);
      const res = await send(session);
      expect(res.headers.get("set-cookie") ?? "").toContain("dtrmcp_session=;");
      expect(await revokedAt(session)).not.toBeNull();
      expect(await revokedAt(elsewhere)).toBeNull();
      expect(dropLinksForUser.mock.calls).toEqual([[userId]]);
    });

    it("does nothing for a session that had already ended", async () => {
      const userId = await insertTestUser(db);
      const past = new Date(Date.now() - 60_000);
      const signedOut = await token(userId, WEB_SESSION_CLIENT_ID, null, { revokedAt: past });
      const lapsed = await token(userId, WEB_SESSION_CLIENT_ID, null, { expiresAt: past });
      await send(signedOut);
      await send(lapsed);
      expect(await revokedAt(signedOut)).toEqual(past);
      expect(await revokedAt(lapsed)).toBeNull();
      expect(dropLinksForUser).not.toHaveBeenCalled();
    });

    it("leaves an MCP client's token, and a session of another space, as they were", async () => {
      const userId = await insertTestUser(db);
      const [org] = await db
        .insert(organizations)
        .values({ kind: "household", name: "Household", slug: organizationCode() })
        .returning({ id: organizations.id });
      for (const raw of [
        await token(userId, randomUUID()),
        await token(userId, WEB_SESSION_CLIENT_ID, org.id),
      ]) {
        const res = await send(raw);
        // The browser is signed out all the same.
        expect(res.headers.get("set-cookie") ?? "").toContain("dtrmcp_session=;");
        expect(await revokedAt(raw)).toBeNull();
      }
      expect(dropLinksForUser).not.toHaveBeenCalled();
    });
  });
});
