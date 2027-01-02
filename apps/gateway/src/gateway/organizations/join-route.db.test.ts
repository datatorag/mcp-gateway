/**
 * The invitation link's pages, through the real router over real HTTP, with
 * real sessions and a real Postgres. What must hold: reading spends nothing,
 * only the invited login joins, and the token appears in no address but the
 * link's own.
 *
 * Gated on a Docker daemon the way the other db suites are.
 */
import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import express from "express";
import cookieParser from "cookie-parser";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { hashToken } from "@datatorag-mcp/auth";
import {
  oauthAccessTokens,
  organizationBilling,
  organizationInvites,
  organizationMembers,
  users,
  type Database,
  type OrganizationRole,
} from "@datatorag-mcp/db";
import { getTestDb, isDockerAvailable, stopTestDb } from "../../test-utils/db";

const capture = vi.hoisted(() => vi.fn());
vi.mock("../../lib/posthog-server", () => ({ getPosthog: () => ({ capture }), shutdownPosthog: vi.fn() }));

const { cancelInvite, createTeam, inviteMember, acceptInvite, reinviteOwner } = await import("./invites");
const { createJoinRouter, JOIN_COOKIE } = await import("./join-route");
const { removeMember, roleIn } = await import("./store");
const { JOIN_COPY } = await import("./copy");
const { SESSION_COOKIE } = await import("../../lib/cookies");
const { liveWebSessionUserId } = await import("../../lib/web-session");

const BASE = "https://gw.example.test";
const escaped = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;");

describe.skipIf(!isDockerAvailable())("the invitation link's pages", () => {
  let db: Database;
  let server: Server;
  let base: string;

  beforeAll(async () => {
    db = await getTestDb();
    const app = express();
    app.use(cookieParser());
    app.use(createJoinRouter(db, { baseUrl: BASE }));
    app.use((_req, res) => res.status(299).send("fell through"));
    server = createServer(app);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const at = server.address();
    if (typeof at === "string" || at === null) throw new Error("no port");
    base = `http://127.0.0.1:${at.port}`;
  }, 120_000);

  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await stopTestDb();
  });

  async function person(email = `person-${randomUUID()}@example.test`) {
    const [row] = await db.insert(users).values({ email, emailVerified: true }).returning();
    const session = `session-${randomUUID()}`;
    await db.insert(oauthAccessTokens).values({
      token: session, tokenHash: hashToken(session), clientId: "web", userId: row.id, expiresAt: new Date(Date.now() + 60_000),
    });
    return { ...row, session };
  }
  type Person = Awaited<ReturnType<typeof person>>;

  async function invitation(role: OrganizationRole = "member", name = "Smith & Co.") {
    const staff = await person();
    const owner = await person();
    const invited = await person(`Person-${randomUUID()}@Example.test`);
    const made = await createTeam(db, { creatorId: staff.id, name, ownerAddress: owner.email });
    if ("refused" in made) throw new Error(made.refused);
    const organizationId = made.organizationId;
    if (role === "owner") return { organizationId, owner, invited: owner, sender: staff, ...made.invite };
    await acceptInvite(db, { token: made.invite.token, userId: owner.id });
    const sent = await inviteMember(db, { organizationId, actorId: owner.id, address: invited.email, role });
    if ("refused" in sent) throw new Error(sent.refused);
    return { organizationId, owner, invited, sender: owner, ...sent.invite };
  }

  async function ask(method: "GET" | "POST", path: string, who?: Person | null, over: { cookies?: string; origin?: string | null } = {}) {
    const cookies = [who ? `${SESSION_COOKIE}=${who.session}` : "", over.cookies ?? ""].filter(Boolean).join("; ");
    const origin = over.origin === undefined ? BASE : over.origin;
    const res = await fetch(`${base}${path}`, {
      method,
      redirect: "manual",
      headers: { ...(cookies ? { cookie: cookies } : {}), ...(method === "POST" && origin ? { origin } : {}) },
    });
    return {
      status: res.status,
      text: await res.text(),
      location: res.headers.get("location"),
      headers: res.headers,
      cookies: res.headers.getSetCookie(),
    };
  }

  it("shows who invited whom, to what, and what the team will see, and reading it spends nothing", async () => {
    const i = await invitation("admin");
    for (const who of [null, i.invited, i.invited]) {
      const page = await ask("GET", `/join/${i.token}`, who);
      expect(page.status).toBe(200);
      expect(page.text).toContain(escaped(JOIN_COPY.title("Smith & Co.")));
      expect(page.text).toContain(escaped(JOIN_COPY.invited(i.sender.email, i.invited.email.toLowerCase(), "admin")));
      for (const said of [JOIN_COPY.keeps, JOIN_COPY.seen, JOIN_COPY.leave]) expect(page.text).toContain(escaped(said));
      expect(page.text).toContain(who ? escaped(JOIN_COPY.join("Smith & Co.")) : JOIN_COPY.signIn);
    }
    expect(await roleIn(db, i.organizationId, i.invited.id)).toBeNull();
  });

  it.each([
    ["an open one", "member", 2, JOIN_COPY.seatOpen],
    ["none open", "member", 1, JOIN_COPY.noSeatOpen],
    ["none open, for an owner, who comes first", "owner", 1, JOIN_COPY.seatOpen],
  ] as const)("says what joining does to their plan on a team with seats: %s", async (_which, role, seats, said) => {
    const i = await invitation(role);
    const customer = `cus_${randomUUID()}`;
    await db.insert(organizationBilling).values({ organizationId: i.organizationId, stripeCustomerId: customer, stripeSubscriptionId: `sub_${randomUUID()}`, seats, status: "active" });
    if (role === "owner") await db.insert(organizationMembers).values({ organizationId: i.organizationId, userId: (await person()).id, role: "member" });
    const page = await ask("GET", `/join/${i.token}`);
    for (const words of [JOIN_COPY.keepsWithSeats, said]) expect(page.text).toContain(escaped(words));
    expect(page.text).not.toContain(escaped(JOIN_COPY.keeps));

    await db.update(organizationBilling).set({ status: "canceled" }).where(eq(organizationBilling.stripeCustomerId, customer));
    expect((await ask("GET", `/join/${i.token}`)).text).toContain(escaped(JOIN_COPY.keeps));
  });

  it("runs no script, is stored nowhere, and names its address to no other site", async () => {
    const i = await invitation();
    const page = await ask("GET", `/join/${i.token}`);
    expect(page.text).not.toMatch(/<script|<img|<link|https?:\/\//i);
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(page.headers.get("referrer-policy")).toBe("same-origin");
    expect(page.headers.get("x-robots-tag")).toBe("noindex, nofollow");
  });

  it("the invited login joins with one press, and the page then says so, also when opened again", async () => {
    const i = await invitation("admin");
    capture.mockClear();
    const press = await ask("POST", `/join/${i.token}`, i.invited);
    expect([press.status, press.location]).toEqual([303, `/join/${i.token}`]);
    expect(await roleIn(db, i.organizationId, i.invited.id)).toBe("admin");
    expect(capture.mock.calls).toEqual([[{ distinctId: i.invited.id, event: "team_joined", properties: { role: "admin" } }]]);
    await ask("POST", `/join/${i.token}`, i.invited);
    expect(capture).toHaveBeenCalledTimes(1);
    const page = await ask("GET", `/join/${i.token}`, i.invited);
    expect([page.status, page.text.includes(escaped(JOIN_COPY.joinedTitle("Smith & Co.")))]).toEqual([200, true]);
    // The dashboard records its referrer, which would be this address.
    expect(page.text).toContain(`<a class="button" rel="noreferrer" href="/dashboard">`);
    // To anybody else, and to them once removed, it is a used link.
    expect((await ask("GET", `/join/${i.token}`, i.owner)).status).toBe(410);
    // Signed out, they may be the one who joined: the page has their way in.
    const signedOut = await ask("GET", `/join/${i.token}`);
    expect(signedOut.status).toBe(410);
    expect(signedOut.text).toContain(escaped(JOIN_COPY.goneJoined));
    expect(signedOut.text).toContain(`<a class="button" rel="noreferrer" href="/dashboard">`);
    await removeMember(db, { organizationId: i.organizationId, memberId: i.invited.id, actorId: i.owner.id });
    expect((await ask("GET", `/join/${i.token}`, i.invited)).status).toBe(410);
  });

  it("counts a person once: a member who becomes the owner has not joined again", async () => {
    const i = await invitation();
    await ask("POST", `/join/${i.token}`, i.invited);
    await db.delete(users).where(eq(users.id, i.owner.id));
    const again = await reinviteOwner(db, {
      organizationId: i.organizationId, actorId: i.invited.id, ownerAddress: i.invited.email,
    });
    if ("refused" in again) throw new Error(again.refused);
    capture.mockClear();
    await ask("POST", `/join/${again.invite.token}`, i.invited);
    expect(await roleIn(db, i.organizationId, i.invited.id)).toBe("owner");
    expect(capture).not.toHaveBeenCalled();
  });

  it("tells a new owner that they cannot leave, and not that they can", async () => {
    const i = await invitation("owner");
    const page = await ask("GET", `/join/${i.token}`, i.invited);
    expect(page.text).toContain(escaped(JOIN_COPY.ownerStays));
    expect(page.text).not.toContain(escaped(JOIN_COPY.leave));
  });

  it("signed out, the press signs in and comes back, with the token in a one-shot cookie and in no address", async () => {
    const i = await invitation();
    const press = await ask("POST", `/join/${i.token}`);
    expect(press.status).toBe(303);
    expect(press.location).toBe("/auth/google?next=%2Fjoin%2Fresume");
    const cookie = press.cookies.find((c) => c.startsWith(`${JOIN_COOKIE}=`))!;
    expect(cookie).toContain(`${JOIN_COOKIE}=${i.token};`);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/Secure/i);

    const back = await ask("GET", "/join/resume", i.invited, { cookies: `${JOIN_COOKIE}=${i.token}` });
    expect(back.location).toBe(`/join/${i.token}`);
    expect(back.cookies.join()).toMatch(new RegExp(`${JOIN_COOKIE}=;.*1970`));
    expect((await ask("GET", "/join/resume", i.invited)).status).toBe(410);
    expect((await ask("GET", "/join/resume", i.invited, { cookies: `${JOIN_COOKIE}=//evil.example` })).status).toBe(410);
  });

  it("another login is told whose link it is, cannot join, and can sign in as somebody else", async () => {
    const i = await invitation();
    const other = await person();
    const page = await ask("GET", `/join/${i.token}`, other);
    expect(page.status).toBe(403);
    expect(page.text).toContain(escaped(JOIN_COPY.other(i.invited.email.toLowerCase(), other.email, i.sender.email)));
    await ask("POST", `/join/${i.token}`, other);
    expect(await roleIn(db, i.organizationId, other.id)).toBeNull();

    const switched = await ask("POST", `/join/${i.token}/other-account`, other);
    expect(switched.location).toBe("/auth/google?next=%2Fjoin%2Fresume");
    expect(switched.cookies.join()).toContain(`${SESSION_COOKIE}=;`);
    expect(await liveWebSessionUserId(db, other.session)).toBeNull();
    // What a connect they left half done would hand to the next login.
    for (const left of ["gws_connect_hint", "dtr_dup_ack_pending", "dtr_dup_ack"]) {
      expect(switched.cookies.join(), left).toContain(`${left}=;`);
    }
    await ask("POST", `/join/${i.token}`, i.invited);
    expect(await roleIn(db, i.organizationId, i.invited.id)).toBe("member");
  });

  it("a press from another site, or from nowhere, does nothing", async () => {
    const i = await invitation();
    for (const path of [`/join/${i.token}`, `/join/${i.token}/other-account`]) {
      // None at all is refused too: a browser's form always names one.
      for (const origin of ["https://evil.example", "null", `${BASE}.evil.example`, null]) {
        const press = await ask("POST", path, i.invited, { origin });
        expect([press.status, press.cookies], `${path} from ${origin}`).toEqual([403, []]);
      }
    }
    expect(await roleIn(db, i.organizationId, i.invited.id)).toBeNull();
    expect(await liveWebSessionUserId(db, i.invited.session)).toBe(i.invited.id);
  });

  it("a cancelled link and an unknown one read the same, signed in or out", async () => {
    const i = await invitation();
    await cancelInvite(db, { organizationId: i.organizationId, inviteId: i.id, actorId: i.owner.id });
    const unknown = "A".repeat(43);
    for (const who of [null, i.invited]) {
      const [cancelled, never] = [await ask("GET", `/join/${i.token}`, who), await ask("GET", `/join/${unknown}`, who)];
      expect([cancelled.status, cancelled.text]).toEqual([410, never.text]);
      expect(cancelled.text).toContain(escaped(JOIN_COPY.goneTitle));
    }
    expect((await ask("POST", `/join/${unknown}`)).status).toBe(410);
  });

  it("a dead link leads nowhere, whoever holds it and however it died", async () => {
    const used = await invitation();
    await ask("POST", `/join/${used.token}`, used.invited);
    const expired = await invitation();
    await db
      .update(organizationInvites)
      .set({ createdAt: new Date(Date.now() - 9 * 24 * 3600_000), expiresAt: new Date(Date.now() - 1_000) })
      .where(eq(organizationInvites.id, expired.id));
    const third = await person();
    for (const [i, holders] of [[used, [null, third]], [expired, [null, third, expired.invited]]] as const) {
      for (const who of holders) {
        for (const method of ["GET", "POST"] as const) {
          let page = await ask(method, `/join/${i.token}`, who);
          // Signed in, the press goes back to the page, which then says it.
          if (page.status === 303) page = await ask("GET", page.location!, who);
          expect([page.status, page.text.includes(escaped(JOIN_COPY.goneTitle))]).toEqual([410, true]);
          expect(page.cookies.join()).not.toContain(JOIN_COOKIE);
        }
        if (who) expect(await roleIn(db, i.organizationId, who.id)).toBeNull();
      }
    }
  });

  it("an unexpected error shows a page of ours, and says nothing of it there or in the log", async () => {
    // The driver's own error, as it arrives today: its detail holds values.
    const failure = Object.assign(new Error("Failed query: select secret_column params: tom@example.test"), {
      name: "PostgresError", code: "23505", detail: "Key (email)=(tom@example.test) already exists.",
    });
    const broken = new Proxy({}, { get: () => () => { throw failure; } });
    const app = express();
    app.use(cookieParser());
    app.use(createJoinRouter(broken as Database, { baseUrl: BASE }));
    const failing = createServer(app);
    await new Promise<void>((r) => failing.listen(0, "127.0.0.1", r));
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { port } = failing.address() as { port: number };
      const token = "A".repeat(43);
      for (const method of ["GET", "POST"]) {
        const res = await fetch(`http://127.0.0.1:${port}/join/${token}`, { method, headers: { origin: BASE, cookie: `${SESSION_COOKIE}=x` } });
        const text = await res.text();
        expect(res.status).toBe(500);
        expect(text).toContain(JOIN_COPY.failedTitle);
        expect(text).not.toMatch(/Failed query|secret_column|at .*\.ts/);
      }
      const lines = JSON.stringify(logged.mock.calls);
      expect(lines).toContain("PostgresError 23505");
      expect(lines).not.toMatch(/secret_column|tom@example|AAAA/);
    } finally {
      logged.mockRestore();
      await new Promise<void>((r) => failing.close(() => r()));
    }
  });

  it("a link that lost or gained a character is answered here too, never by the app, whose pages report their address", async () => {
    const i = await invitation();
    for (const path of ["/join/short", `/join/${i.token}x`, `/join/${i.token}.`, `/join/${i.token}/more`]) {
      for (const method of ["GET", "POST"] as const) {
        const page = await ask(method, path);
        expect([page.status, page.headers.get("referrer-policy")], `${method} ${path}`).toEqual([410, "same-origin"]);
        expect(page.text).toContain(escaped(JOIN_COPY.goneTitle));
      }
    }
    expect((await ask("GET", "/join")).status).toBe(299);
    expect((await ask("GET", "/joined")).status).toBe(299);
  });
});
