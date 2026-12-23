/**
 * The closed-gate walk: with no organization address listed, everything an
 * organization could be reached through answers as it would for an
 * organization that does not exist.
 *
 * The worst case is seeded directly: an organization with a well-shaped
 * code, a member, and an access token issued for that organization. Then
 * each surface in `SURFACES` is walked with the list empty. A change that
 * adds a way to reach an organization adds its line to that list.
 *
 * Two kinds of line:
 *
 *   - `answersNull`: a read that must give null;
 *   - `unmounted`: an address that must fall through every router to the
 *     last handler, with the answer an address nobody serves gets.
 *
 * The app here is the routers that serve the personal space's metadata
 * documents, under the same names, and a last handler standing where the
 * site's own catch-all stands. It is not the gateway's whole app: that is
 * assembled inside `server.ts`, which starts listening when it is loaded,
 * so a test cannot ask it. `buildApp` is the one place that says what the
 * app is.
 *
 * Gated on a Docker daemon the way the other db suites are.
 */

import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import express, { type Express } from "express";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { oauthAccessTokens, organizationMembers, organizations, type Database } from "@datatorag-mcp/db";
import { hashToken } from "@datatorag-mcp/auth";
import { getTestDb, insertTestUser, isDockerAvailable, stopTestDb } from "../../test-utils/db";
import { createMetadataRouter } from "../oauth/metadata";
import { createProtectedResourceRouter, PROTECTED_RESOURCE_PATH } from "../oauth/protected-resource";
import { generateOrganizationCode } from "./organization-code";
import { isListed, openOrganization, organizationAddressesOpen } from "./org-gate";
import {
  organizationAuthorizationServerMetadataUrl,
  organizationBaseUrl,
  organizationMcpUrl,
  organizationProtectedResourceMetadataUrl,
} from "./space-address";

const KEY = "ORGANIZATION_ADDRESSES";

/** What the walk is handed: the seeded worst case and the running app. */
type Walk = {
  db: Database;
  /** The app's own address, for a request. */
  app: string;
  organizationId: string;
  code: string;
  /** A member of the organization. */
  userId: string;
  /** A live access token issued to the member for the organization. */
  token: string;
};

type Surface = { name: string; closed: (walk: Walk) => Promise<void> };

/** A read that must give null while the gate is closed. */
const answersNull = (name: string, read: (walk: Walk) => Promise<unknown>): Surface => ({
  name,
  closed: async (walk) => expect(await read(walk)).toBeNull(),
});

/** The body the last handler answers with, and nothing before it does. */
const NOT_SERVED = "not served";

type Answer = { status: number; contentType: string | null; body: string };

async function ask(walk: Walk, method: string, path: string, bearer?: string): Promise<Answer> {
  const res = await fetch(`${walk.app}${path}`, {
    method,
    headers: bearer ? { authorization: `Bearer ${bearer}` } : {},
    ...(method === "POST" ? { body: "{}" } : {}),
  });
  return { status: res.status, contentType: res.headers.get("content-type"), body: await res.text() };
}

/**
 * An address that no router may answer: asked with no bearer and with the
 * organization's own token, it gets exactly what an address nobody serves
 * gets, and so does the same address with a code no organization has.
 */
const unmounted = (name: string, method: string, address: (code: string) => string): Surface => ({
  name: `${method} ${name}`,
  closed: async (walk) => {
    const nobodyServes = await ask(walk, method, `/nobody-serves-${randomUUID()}`);
    expect(nobodyServes.body).toBe(NOT_SERVED);
    for (const bearer of [undefined, walk.token]) {
      expect(await ask(walk, method, address(walk.code), bearer)).toEqual(nobodyServes);
      expect(await ask(walk, method, address(generateOrganizationCode()), bearer)).toEqual(nobodyServes);
    }
  },
});

const SURFACES: Surface[] = [
  { name: "the gate opens no address", closed: async () => expect(organizationAddressesOpen()).toBe(false) },
  { name: "the gate does not list the code", closed: async (walk) => expect(isListed(walk.code)).toBe(false) },
  answersNull("openOrganization by code", (walk) => openOrganization(walk.db, walk.code)),
  answersNull("openOrganization by id", (walk) => openOrganization(walk.db, walk.organizationId)),
  unmounted("the MCP endpoint", "GET", (code) => organizationMcpUrl("", code)),
  unmounted("the MCP endpoint", "POST", (code) => organizationMcpUrl("", code)),
  unmounted("the MCP endpoint", "DELETE", (code) => organizationMcpUrl("", code)),
  unmounted("the organization's root", "GET", (code) => organizationBaseUrl("", code)),
  unmounted("the protected-resource metadata", "GET", (code) => organizationProtectedResourceMetadataUrl("", code)),
  unmounted("the authorization-server metadata", "GET", (code) => organizationAuthorizationServerMetadataUrl("", code)),
  unmounted("the protected-resource metadata under the root", "GET", (code) =>
    `${organizationBaseUrl("", code)}${PROTECTED_RESOURCE_PATH}`
  ),
];

/** The app the walk asks. */
function buildApp(baseUrl: string): Express {
  const app = express();
  app.use(createMetadataRouter(baseUrl));
  app.use(createProtectedResourceRouter(baseUrl));
  app.use((_req, res) => {
    res.status(404).type("text/plain").send(NOT_SERVED);
  });
  return app;
}

describe.skipIf(!isDockerAvailable())("the closed-gate walk", () => {
  let server: Server;
  let walk: Walk;
  let before: string | undefined;

  beforeAll(async () => {
    const db = await getTestDb();
    const userId = await insertTestUser(db);
    const organizationId = randomUUID();
    const code = generateOrganizationCode();
    await db.insert(organizations).values({ id: organizationId, kind: "household", name: "Household A", slug: code, createdBy: userId });
    await db.insert(organizationMembers).values({ organizationId, userId, role: "owner" });
    const token = ["walk", "organization", randomUUID()].join("-");
    await db.insert(oauthAccessTokens).values({
      token,
      tokenHash: hashToken(token),
      clientId: "walk-client",
      userId,
      organizationId,
      scope: "mcp:tools",
      expiresAt: new Date(Date.now() + 3_600_000),
    });

    server = createServer(buildApp("https://gateway.example.test"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (typeof address === "string" || address === null) throw new Error("no port");
    walk = { db, app: `http://127.0.0.1:${address.port}`, organizationId, code, userId, token };
  }, 120_000);

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await stopTestDb();
  });

  beforeEach(() => {
    before = process.env[KEY];
    delete process.env[KEY];
  });
  afterEach(() => {
    if (before === undefined) delete process.env[KEY];
    else process.env[KEY] = before;
  });

  it("starts from the worst case: the organization, its member, and its token all exist", async () => {
    const [organization] = await walk.db.select().from(organizations).where(eq(organizations.id, walk.organizationId));
    expect(organization).toMatchObject({ slug: walk.code });
    const members = await walk.db
      .select({ userId: organizationMembers.userId })
      .from(organizationMembers)
      .where(eq(organizationMembers.organizationId, walk.organizationId));
    expect(members).toEqual([{ userId: walk.userId }]);
    const tokens = await walk.db
      .select({ userId: oauthAccessTokens.userId, revokedAt: oauthAccessTokens.revokedAt })
      .from(oauthAccessTokens)
      .where(eq(oauthAccessTokens.organizationId, walk.organizationId));
    expect(tokens).toEqual([{ userId: walk.userId, revokedAt: null }]);
  });

  it.each(SURFACES)("$name", async (surface) => {
    await surface.closed(walk);
  });

  it("is a walk of a live app: the personal space's documents are served by it", async () => {
    const served = await ask(walk, "GET", PROTECTED_RESOURCE_PATH);
    expect(served.status).toBe(200);
    expect(served.body).not.toBe(NOT_SERVED);
  });

  it("is closed by the gate and nothing else: listing the code opens the organization", async () => {
    process.env[KEY] = walk.code;
    expect(organizationAddressesOpen()).toBe(true);
    expect(await openOrganization(walk.db, walk.code)).toMatchObject({ id: walk.organizationId });
    expect(await openOrganization(walk.db, walk.organizationId)).toMatchObject({ id: walk.organizationId });
  });
});
