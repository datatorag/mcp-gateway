/**
 * The team routes, through their real handlers on a real Postgres: who they
 * answer at all, what each role may do, and what an owner or admin is shown
 * of a member. Only the session, the email provider, and analytics are
 * stand-ins.
 *
 * Gated on a Docker daemon the way the other db suites are.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import {
  agentRunUsage,
  organizationBilling,
  organizationInvites,
  organizationMembers,
  organizations,
  usageEvents,
  users,
  type Database,
  type OrganizationRole,
} from "@datatorag-mcp/db";
import { getTestDb, isDockerAvailable, stopTestDb } from "@/test-utils/db";
import { seedConnection } from "@/test-utils/seed-connection";

const ORIGIN = "https://gw.example.test";
const h = vi.hoisted(() => ({
  db: null as unknown,
  userId: null as string | null,
  send: vi.fn(),
  capture: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ get db() { return h.db; } }));
vi.mock("@/lib/session", () => ({ getSessionUserId: async () => h.userId }));
vi.mock("@/lib/brevo", () => ({ sendBrevoEmail: h.send }));
const stripe = vi.hoisted(() => ({
  billingPortal: { sessions: { create: vi.fn(async () => ({ url: "https://billing.stripe.com/p/1" })) } },
}));
vi.mock("@/lib/stripe", () => ({ getStripe: () => stripe }));
vi.mock("@/lib/posthog-server", () => ({ getPosthog: () => ({ capture: h.capture }) }));
vi.mock("@/gateway/usage/rate-limit", async (orig) => ({
  ...(await orig<typeof import("@/gateway/usage/rate-limit")>()),
  dashboardApiLimiter: { check: () => ({ ok: true }) },
}));
vi.mock("@datatorag-mcp/config", async (orig) => {
  const actual = await orig<typeof import("@datatorag-mcp/config")>();
  return { ...actual, getEnv: () => ({ GATEWAY_BASE_URL: ORIGIN, LEADS_CONFIRMATION_FROM: "sender@example.test" }) };
});

const teams = await import("./route");
const ownerInvite = await import("./[id]/owner-invite/route");
const invites = await import("./[id]/invites/route");
const invite = await import("./[id]/invites/[inviteId]/route");
const member = await import("./[id]/members/[userId]/route");
const seats = await import("./[id]/seats/route");
const seatPreview = await import("./[id]/seats/preview/route");
const seatPortal = await import("./[id]/seats/portal/route");
const recent = await import("../usage/recent/route");
const me = await import("../me/route");
const { acceptInvite } = await import("@/gateway/organizations/invites");
const { deliverInvite } = await import("@/gateway/organizations/send-invite");

type Handler = (req: NextRequest, ctx: { params: Promise<Record<string, string>> | undefined }) => Promise<Response>;

describe.skipIf(!isDockerAvailable())("the team routes", () => {
  let db: Database;

  beforeAll(async () => {
    db = await getTestDb();
    h.db = db;
  }, 120_000);

  afterAll(async () => {
    await stopTestDb();
  });

  beforeEach(async () => {
    // The tests share addresses, and an address has a limit for the day.
    await db.update(organizationInvites).set({ createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000) });
    h.capture.mockReset();
    h.send.mockReset().mockResolvedValue(true);
  });

  async function person(over: Partial<typeof users.$inferInsert> = {}) {
    const [row] = await db
      .insert(users)
      .values({ email: `person-${randomUUID()}@example.test`, name: "A Person", emailVerified: true, ...over })
      .returning();
    return row;
  }

  async function call(
    who: { id: string } | null,
    handler: unknown,
    method: string,
    params: Record<string, string> = {},
    body?: unknown,
    headers: Record<string, string> = { origin: ORIGIN, "content-type": "application/json" }
  ) {
    h.userId = who?.id ?? null;
    const req = new NextRequest(`${ORIGIN}/api/teams`, {
      method,
      headers: method === "GET" ? {} : headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    // As Next calls it: a route with no ids in its path gets no `params`.
    const res = await (handler as Handler)(req, {
      params: Object.keys(params).length > 0 ? Promise.resolve(params) : undefined,
    });
    const text = await res.text();
    return { status: res.status, text, json: JSON.parse(text) };
  }

  const tokenOf = (url: string) => url.slice(url.lastIndexOf("/") + 1);

  /** A team made and joined through the routes, with one of each role. */
  async function team() {
    const staff = await person({ role: "admin" });
    const owner = await person();
    const made = await call(staff, teams.POST, "POST", {}, { name: "Acme", ownerEmail: owner.email });
    expect(made.status).toBe(201);
    const id = made.json.id as string;
    await acceptInvite(db, { token: tokenOf(made.json.url), userId: owner.id });
    const add = async (role: OrganizationRole) => {
      const added = await person();
      await db.insert(organizationMembers).values({ organizationId: id, userId: added.id, role });
      return added;
    };
    return { id, staff, owner, admin: await add("admin"), member: await add("member"), stranger: await person() };
  }

  const everyRoute = (id: string, other: string = randomUUID()) =>
    [
      ["GET teams", teams.GET, "GET", {}, undefined],
      ["POST teams", teams.POST, "POST", {}, { name: "Acme", ownerEmail: "someone@example.test" }],
      ["POST owner-invite", ownerInvite.POST, "POST", { id }, { ownerEmail: "someone@example.test" }],
      ["POST invites", invites.POST, "POST", { id }, { email: "someone@example.test" }],
      ["DELETE invite", invite.DELETE, "DELETE", { id, inviteId: other }, undefined],
      ["DELETE member", member.DELETE, "DELETE", { id, userId: other }, undefined],
      ["POST seats", seats.POST, "POST", { id }, { seats: 3, interval: "monthly" }],
      ["PATCH seats", seats.PATCH, "PATCH", { id }, { from: 3, to: 4, at: 1 }],
      ["POST seats preview", seatPreview.POST, "POST", { id }, { from: 3, to: 4 }],
      ["POST seats portal", seatPortal.POST, "POST", { id }, {}],
    ] as [string, unknown, string, Record<string, string>, unknown][];

  it("a signed-out caller gets 401, and a person teams are not open to gets one 404, for a real team and an invented one", async () => {
    const { id, stranger } = await team();
    for (const [name, handler, method, params, body] of everyRoute(id)) {
      expect((await call(null, handler, method, params, body)).status, name).toBe(401);
      const real = await call(stranger, handler, method, params, body);
      const invented = await call(stranger, handler, method, params.id ? { ...params, id: randomUUID() } : params, body);
      expect([real.status, real.text], name).toEqual([404, `{"error":"Not found","code":"not_found"}`]);
      expect(invented, name).toEqual(real);
    }
  });

  it("someone in another team gets the same 404, and so does an id that is not one", async () => {
    const mine = await team();
    const theirs = await team();
    for (const [name, handler, method, params, body] of everyRoute(theirs.id).slice(2)) {
      expect((await call(mine.owner, handler, method, params, body)).status, name).toBe(404);
      expect((await call(mine.owner, handler, method, { ...params, id: "1 OR 1=1" }, body)).status, name).toBe(404);
    }
  });

  it("nobody from outside reaches into a team: not another team's people, and not staff", async () => {
    const theirs = await team();
    const mine = await team();
    const pending = await call(theirs.owner, invites.POST, "POST", { id: theirs.id }, { email: "tom@example.test" });
    expect(pending.status).toBe(201);
    const before = (await call(theirs.owner, teams.GET, "GET")).json.teams[0];
    const writes = [
      ["invite", invites.POST, "POST", { id: theirs.id }, { email: "ana@example.test" }],
      ["cancel", invite.DELETE, "DELETE", { id: theirs.id, inviteId: before.invites[0].id }, undefined],
      ["remove", member.DELETE, "DELETE", { id: theirs.id, userId: theirs.member.id }, undefined],
      // Their invitation, named under the caller's own team.
      ["cancel through one's own", invite.DELETE, "DELETE", { id: mine.id, inviteId: before.invites[0].id }, undefined],
      ["remove through one's own", member.DELETE, "DELETE", { id: mine.id, userId: theirs.member.id }, undefined],
    ] as const;
    for (const role of ["owner", "admin", "member", "staff"] as const) {
      for (const [name, handler, method, params, body] of writes) {
        const refused = await call(mine[role], handler, method, params, body);
        // A plain member is stopped by their role in their own team first.
        const ownTeam = role === "member" && name.endsWith("own");
        expect([refused.status, refused.json.code], `${role}: ${name}`).toEqual(ownTeam ? [403, "not_allowed"] : [404, "not_found"]);
      }
    }
    expect((await call(theirs.owner, teams.GET, "GET")).json.teams[0]).toEqual(before);
  });

  it("the rank rule holds through the routes", async () => {
    const t = await team();
    const second = await person();
    await db.insert(organizationMembers).values({ organizationId: t.id, userId: second.id, role: "admin" });
    const sent = await call(t.owner, invites.POST, "POST", { id: t.id }, { email: "tom@example.test", role: "admin" });
    expect(sent.status).toBe(201);
    const [{ id: inviteId }] = (await call(t.owner, teams.GET, "GET")).json.teams[0].invites;
    const cancel = (who: { id: string }) => call(who, invite.DELETE, "DELETE", { id: t.id, inviteId });
    const remove = (who: { id: string }, whom: { id: string }) =>
      call(who, member.DELETE, "DELETE", { id: t.id, userId: whom.id });
    const code = async (r: ReturnType<typeof call>) => [(await r).status, (await r).json.code];

    expect(await code(cancel(t.admin))).toEqual([403, "owner_only"]);
    expect(await code(cancel(t.member))).toEqual([403, "not_allowed"]);
    expect(await code(remove(t.admin, second))).toEqual([403, "owner_only"]);
    expect(await code(remove(t.member, second))).toEqual([403, "not_allowed"]);
    expect(await code(remove(t.admin, t.owner))).toEqual([409, "owner_stays"]);
    expect(await code(remove(t.member, t.owner))).toEqual([403, "not_allowed"]);
    expect(await code(remove(t.owner, t.owner))).toEqual([409, "owner_stays"]);
    expect(await code(cancel(t.owner))).toEqual([200, undefined]);
    expect(await code(remove(t.owner, second))).toEqual([200, undefined]);
  });

  it("an id is the same id in capitals: a member can leave with theirs", async () => {
    const t = await team();
    const left = await call(t.member, member.DELETE, "DELETE", { id: t.id.toUpperCase(), userId: t.member.id.toUpperCase() });
    expect(left.json).toEqual({ ok: true });
    expect(h.capture).toHaveBeenLastCalledWith(expect.objectContaining({ properties: { left: true } }));
  });

  it("a write from another site, from none, or as a form is refused, and changes nothing", async () => {
    const t = await team();
    const json = { "content-type": "application/json" };
    for (const headers of [{ ...json, origin: "https://evil.example" }, json, { origin: ORIGIN, "content-type": "text/plain" }]) {
      for (const [name, handler, method, params, body] of everyRoute(t.id, t.member.id).slice(1)) {
        expect((await call(t.owner, handler, method, params, body, headers as Record<string, string>)).status, name).toBe(403);
      }
    }
    const view = await call(t.owner, teams.GET, "GET");
    expect(view.json.teams[0].members).toHaveLength(3);
    expect(view.json.teams[0].invites).toEqual([]);
  });

  it("/api/me says teams are open to staff and to anyone in one, until they leave", async () => {
    const t = await team();
    const open = async (who: { id: string }) => (await call(who, me.GET, "GET")).json.user.seesTeams;
    for (const role of ["staff", "owner", "admin", "member"] as const) expect(await open(t[role]), role).toBe(true);
    expect(await open(t.stranger)).toBe(false);
    await call(t.member, member.DELETE, "DELETE", { id: t.id, userId: t.member.id });
    expect(await open(t.member)).toBe(false);
  });

  it("a person in two teams is sent both, each with what their role there may see", async () => {
    const [mine, theirs] = [await team(), await team()];
    await db.insert(organizationMembers).values({ organizationId: theirs.id, userId: mine.owner.id, role: "member" });
    const view = (await call(mine.owner, teams.GET, "GET")).json;
    const seen = Object.fromEntries(view.teams.map((x: { id: string }) => [x.id, x]));
    expect(Object.keys(seen).sort()).toEqual([mine.id, theirs.id].sort());
    expect(seen[mine.id]).toMatchObject({ role: "owner", invites: [] });
    expect(seen[mine.id].members[0]).toHaveProperty("toolCalls");
    expect(seen[theirs.id].role).toBe("member");
    expect(seen[theirs.id]).not.toHaveProperty("invites");
    for (const m of seen[theirs.id].members) expect(m).not.toHaveProperty("toolCalls");
  });

  it("staff in a team are its member there, and still see the teams that wait for an owner", async () => {
    const t = await team();
    await db.insert(organizationMembers).values({ organizationId: t.id, userId: t.staff.id, role: "member" });
    const waiting = await call(t.staff, teams.POST, "POST", {}, { name: "Next", ownerEmail: "someone@example.test" });
    const view = (await call(t.staff, teams.GET, "GET")).json;
    expect(view).toMatchObject({ canCreate: true, teams: [{ id: t.id, role: "member" }] });
    expect(view.teams[0]).not.toHaveProperty("invites");
    expect(view.waiting.map((w: { id: string }) => w.id)).toContain(waiting.json.id);
    const invited = await call(t.staff, invites.POST, "POST", { id: t.id }, { email: "tom@example.test" });
    expect([invited.status, invited.json.code]).toEqual([403, "not_allowed"]);
  });

  describe("creating a team", () => {
    it("is for staff, invites the owner, and leaves the creator out", async () => {
      const staff = await person({ role: "admin" });
      const owner = await person();
      const made = await call(staff, teams.POST, "POST", {}, { name: " Acme ", ownerEmail: owner.email.toUpperCase() });
      expect(made.status).toBe(201);
      expect(made.json).toEqual({
        id: expect.any(String),
        address: owner.email,
        emailed: true,
        inviteId: expect.any(String),
        url: expect.stringMatching(/^https:\/\/gw\.example\.test\/join\/[A-Za-z0-9_-]{43}$/),
      });
      expect(h.send).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ to: owner.email, replyTo: staff.email, textContent: expect.stringContaining(made.json.url) })
      );
      const view = await call(staff, teams.GET, "GET");
      expect(view.json).toMatchObject({ canCreate: true, teams: [] });
      expect(view.json.waiting).toContainEqual(
        expect.objectContaining({ id: made.json.id, name: "Acme", address: owner.email, inviteId: made.json.inviteId })
      );
    });

    it("a team's own owner cannot create one, and is not told who can", async () => {
      const t = await team();
      const refused = await call(t.owner, teams.POST, "POST", {}, { name: "Acme", ownerEmail: t.owner.email });
      expect(refused.status).toBe(404);
      const again = await call(t.owner, ownerInvite.POST, "POST", { id: t.id }, { ownerEmail: t.owner.email });
      expect(again.status).toBe(404);
      const view = await call(t.owner, teams.GET, "GET");
      expect(view.json.canCreate).toBe(false);
      expect(view.json).not.toHaveProperty("waiting");
    });

    it("names the owner again while there is none, and says so once there is one", async () => {
      const staff = await person({ role: "admin" });
      const right = await person();
      const made = await call(staff, teams.POST, "POST", {}, { name: "Acme", ownerEmail: "wrong@example.test" });
      const again = await call(staff, ownerInvite.POST, "POST", { id: made.json.id }, { ownerEmail: right.email });
      expect(again.status).toBe(201);
      expect(await acceptInvite(db, { token: tokenOf(made.json.url), userId: right.id })).toEqual({ refused: "gone" });
      expect(await acceptInvite(db, { token: tokenOf(again.json.url), userId: right.id })).toMatchObject({ role: "owner" });
      const third = await call(staff, ownerInvite.POST, "POST", { id: made.json.id }, { ownerEmail: right.email });
      expect([third.status, third.json.code]).toEqual([409, "has_owner"]);
      expect((await call(staff, teams.GET, "GET")).json.waiting.map((w: { id: string }) => w.id)).not.toContain(made.json.id);
    });
  });

  describe("inviting", () => {
    it("emails the address, answers the link, and lists it as pending without the link", async () => {
      const t = await team();
      h.send.mockClear();
      const sent = await call(t.admin, invites.POST, "POST", { id: t.id }, { email: "Tom@Example.test" });
      expect([sent.status, sent.json.address, sent.json.emailed]).toEqual([201, "tom@example.test", true]);
      expect(h.send).toHaveBeenCalledTimes(1);
      const view = await call(t.owner, teams.GET, "GET");
      expect(view.json.teams[0].invites).toEqual([
        { id: expect.any(String), address: "tom@example.test", role: "member", invitedBy: t.admin.email, expiresAt: expect.any(String) },
      ]);
      expect(view.text).not.toContain(tokenOf(sent.json.url));
      const cancelled = await call(t.owner, invite.DELETE, "DELETE", { id: t.id, inviteId: view.json.teams[0].invites[0].id });
      expect(cancelled.json).toEqual({ ok: true });
      expect((await call(t.owner, teams.GET, "GET")).json.teams[0].invites).toEqual([]);
    });

    it("keeps the invitation and says so when the email does not go out", async () => {
      const t = await team();
      h.send.mockResolvedValue(false);
      const sent = await call(t.owner, invites.POST, "POST", { id: t.id }, { email: "tom@example.test" });
      expect([sent.status, sent.json.emailed]).toEqual([201, false]);
      expect((await call(t.owner, teams.GET, "GET")).json.teams[0].invites).toHaveLength(1);
    });

    it("keeps the invitation when the sender's account is gone before the email", async () => {
      h.send.mockClear();
      const sent = await deliverInvite(db, {
        senderId: randomUUID(), teamName: "Acme", role: "member", address: "tom@example.test",
        invite: { id: randomUUID(), token: "A".repeat(43), expiresAt: new Date() },
      });
      expect([sent.emailed, sent.url]).toEqual([false, `${ORIGIN}/join/${"A".repeat(43)}`]);
      expect(h.send).not.toHaveBeenCalled();
    });

    it("has no way to ask for an owner: any role but admin is a member", async () => {
      const t = await team();
      for (const role of ["owner", "OWNER", ["admin"], null, 7]) {
        const sent = await call(t.owner, invites.POST, "POST", { id: t.id }, { email: `p-${randomUUID()}@example.test`, role });
        expect(sent.status).toBe(201);
      }
      const { invites: pending } = (await call(t.owner, teams.GET, "GET")).json.teams[0];
      expect(pending.map((i: { role: string }) => i.role)).toEqual(Array(5).fill("member"));
    });

    it("refuses in words, by what was wrong", async () => {
      const t = await team();
      const as = (who: { id: string }, body: unknown) => call(who, invites.POST, "POST", { id: t.id }, body);
      const seen = async (r: ReturnType<typeof as>) => [(await r).status, (await r).json.code, (await r).json.error];
      expect(await seen(as(t.owner, { email: "nobody" }))).toEqual([400, "bad_address", "Enter a full email address, like name@company.com."]);
      expect(await seen(as(t.owner, undefined))).toEqual([400, "bad_address", expect.any(String)]);
      expect(await seen(as(t.owner, { email: t.member.email }))).toEqual([409, "already_member", `${t.member.email} is already in this team.`]);
      expect(await seen(as(t.admin, { email: "tom@example.test", role: "admin" }))).toEqual([403, "owner_only", "Your role in this team doesn't allow that."]);
      expect(await seen(as(t.member, { email: "tom@example.test" }))).toEqual([403, "not_allowed", "Only the team's owner and admins can do that."]);
      expect(h.send).toHaveBeenCalledTimes(1); // the owner's own, from team()
      const busy = `busy-${randomUUID()}@example.test`;
      for (let i = 0; i < 3; i++) expect((await as(t.owner, { email: busy })).status).toBe(201);
      expect(await seen(as(t.owner, { email: busy }))).toEqual([
        429, "address_limit", "This person has had 3 invites in the last 24 hours. Try again tomorrow.",
      ]);
      expect(h.send).toHaveBeenCalledTimes(4);
    });
  });

  it("a member can leave, after which teams do not exist for them; the owner cannot", async () => {
    const t = await team();
    const leave = (who: { id: string }) => call(who, member.DELETE, "DELETE", { id: t.id, userId: who.id });
    expect((await leave(t.member)).json).toEqual({ ok: true });
    expect((await call(t.member, teams.GET, "GET")).status).toBe(404);
    expect((await leave(t.owner)).json.code).toBe("owner_stays");
    expect((await call(t.admin, member.DELETE, "DELETE", { id: t.id, userId: t.owner.id })).json.code).toBe("owner_stays");
  });

  it("events carry the actor's own id, and no address, team name, or anyone else's id", async () => {
    const t = await team();
    await call(t.owner, invites.POST, "POST", { id: t.id }, { email: "tom@example.test" });
    await call(t.owner, member.DELETE, "DELETE", { id: t.id, userId: t.member.id });
    await call(t.admin, member.DELETE, "DELETE", { id: t.id, userId: t.admin.id });
    expect(h.capture.mock.calls.map(([e]) => e)).toEqual([
      { distinctId: t.staff.id, event: "team_created", properties: { emailed: true } },
      { distinctId: t.owner.id, event: "team_invite_sent", properties: { role: "member", emailed: true } },
      { distinctId: t.owner.id, event: "team_member_removed", properties: { left: false } },
      { distinctId: t.admin.id, event: "team_member_removed", properties: { left: true } },
    ]);
  });

  describe("team-admin-sees-totals-only", () => {
    it("no route shows an owner, an admin, or staff anything a member's call contained", async () => {
      const t = await team();
      const marker = `marker-${randomUUID()}`;
      const m = marker;
      await db.insert(usageEvents).values({
        userId: t.member.id, toolName: m, connector: m, accountEmail: m, status: "user_error", latencyMs: 1,
        errorMessage: m, client: m, service: m, method: m, resource: m, paramNames: m, argumentNames: m,
      });
      await db.insert(agentRunUsage).values({
        runId: m, userId: t.member.id, threadId: m, skill: m, model: m, startedAt: new Date(),
      });
      await seedConnection(db, { userId: t.member.id, service: "notion", email: `${m}@example.test`, label: m, externalAccountId: m });

      // The control: the same search finds it in the member's own usage.
      expect((await call(t.member, recent.GET, "GET")).text).toContain(marker);

      for (const who of [t.owner, t.admin, t.staff]) {
        const view = await call(who, teams.GET, "GET");
        expect(view.status).toBe(200);
        expect(view.text).not.toContain(marker);
      }
      for (const who of [t.admin, t.owner]) {
        for (const [name, handler, method, params, body] of everyRoute(t.id, who === t.owner ? t.member.id : randomUUID())) {
          expect((await call(who, handler, method, params, body)).text, name).not.toContain(marker);
        }
      }
    });

    it("an owner and an admin get exactly these fields, and a plain member no totals and no invitations", async () => {
      const t = await team();
      await db.insert(usageEvents).values({ userId: t.member.id, toolName: "tool", status: "success", latencyMs: 1 });
      const roster = ["email", "joinedAt", "name", "role", "userId"];
      for (const who of [t.owner, t.admin]) {
        const { json } = await call(who, teams.GET, "GET");
        expect(Object.keys(json).sort()).toEqual(["canCreate", "teams", "userId"]);
        expect(Object.keys(json.teams[0]).sort()).toEqual(["id", "invites", "members", "name", "role"]);
        for (const row of json.teams[0].members) {
          expect(Object.keys(row).sort()).toEqual([...roster, "agentRuns", "toolCalls"].sort());
        }
        expect(json.teams[0].members.find((x: { userId: string }) => x.userId === t.member.id)).toMatchObject({ toolCalls: 1, agentRuns: 0 });
      }
      const { json } = await call(t.member, teams.GET, "GET");
      expect(Object.keys(json.teams[0]).sort()).toEqual(["id", "members", "name", "role"]);
      for (const row of json.teams[0].members) expect(Object.keys(row).sort()).toEqual(roster);
    });

    it("who has a seat: everybody's for the owner and an admin, and a member's own", async () => {
      const t = await team();
      await db.insert(organizationBilling).values({ organizationId: t.id, stripeCustomerId: `cus_${randomUUID()}`, stripeSubscriptionId: `sub_${randomUUID()}`, seats: 50, status: "active" });
      const seated = async (who: typeof t.owner) => {
        const { json } = await call(who, teams.GET, "GET");
        const members = json.teams[0].members as { userId: string; hasSeat?: true }[];
        return { on: members.filter((m) => m.hasSeat).map((m) => m.userId).sort(), all: members.map((m) => m.userId).sort() };
      };
      for (const who of [t.owner, t.admin]) {
        const { on, all } = await seated(who);
        expect(on).toEqual(all);
      }
      expect((await seated(t.member)).on).toEqual([t.member.id]);
      await db.update(organizationBilling).set({ seats: 1 }).where(eq(organizationBilling.organizationId, t.id));
      expect((await seated(t.admin)).on).toEqual([t.owner.id]);
      expect((await seated(t.member)).on).toEqual([]);
    });

    describe("seats", () => {
      const forSale = () => {
        for (const name of ["API_KEY", "SEAT_MONTHLY_PRICE_ID", "SEAT_YEARLY_PRICE_ID", "SEAT_PORTAL_CONFIGURATION_ID"]) {
          vi.stubEnv(`STRIPE_${name}`, "set");
        }
      };
      afterEach(() => vi.unstubAllEnvs());
      const seen = async (who: { id: string }) => (await call(who, teams.GET, "GET")).json.teams[0];

      it("are offered to the owner only, and only while they are for sale", async () => {
        const t = await team();
        expect(await seen(t.owner)).not.toHaveProperty("mayBuySeats");
        forSale();
        expect((await seen(t.owner)).mayBuySeats).toBe(true);
        for (const who of [t.admin, t.member]) expect(await seen(who)).not.toHaveProperty("mayBuySeats");
      });

      it("the owner sees what the team pays for, an admin how many there are, and a member neither", async () => {
        const t = await team();
        const [renews, ends] = ["2027-02-01T00:00:00.000Z", "2027-03-01T00:00:00.000Z"];
        await db.insert(organizationBilling).values({
          organizationId: t.id, stripeCustomerId: `cus_${randomUUID()}`, stripeSubscriptionId: `sub_${randomUUID()}`,
          seats: 2, status: "past_due", currentPeriodEnd: new Date(renews), endsAt: new Date(ends),
        });
        const numbers = { paid: 2, open: 0, without: 1 };
        expect((await seen(t.owner)).seats).toEqual({ ...numbers, billing: { pastDue: true, renewsAt: renews, endsAt: ends } });
        expect((await seen(t.admin)).seats).toEqual(numbers);
        expect(await seen(t.member)).not.toHaveProperty("seats");
        await db.update(organizationBilling).set({ seats: 5, status: "active" }).where(eq(organizationBilling.organizationId, t.id));
        expect((await seen(t.admin)).seats).toEqual({ paid: 5, open: 2, without: 0 });
        await db.update(organizationBilling).set({ status: "canceled" }).where(eq(organizationBilling.organizationId, t.id));
        expect(await seen(t.owner)).not.toHaveProperty("seats");
      });

      it("the portal opens for the owner, and an admin is told that it is not theirs", async () => {
        const t = await team();
        forSale();
        const open = (who: { id: string }) => call(who, seatPortal.POST, "POST", { id: t.id }, {});
        expect([(await open(t.owner)).status, (await open(t.owner)).json.code]).toEqual([409, "no_seats"]);
        await db.insert(organizationBilling).values({ organizationId: t.id, stripeCustomerId: `cus_${randomUUID()}` });
        expect((await open(t.owner)).json).toEqual({ url: "https://billing.stripe.com/p/1" });
        expect([(await open(t.admin)).status, (await open(t.admin)).json.code]).toEqual([403, "owner_only"]);
      });
    });

    it("never answers the organization's code", async () => {
      const t = await team();
      const [{ slug }] = await db.select().from(organizations).where(eq(organizations.id, t.id));
      for (const who of [t.owner, t.staff]) expect((await call(who, teams.GET, "GET")).text).not.toContain(slug);
    });
  });
});
