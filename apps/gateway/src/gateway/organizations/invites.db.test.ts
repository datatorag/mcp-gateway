/**
 * Team invitations on a real Postgres: who may invite whom, the limits, and
 * that a link is spent once, by the address it was sent to.
 *
 * Gated on a Docker daemon the way the other db suites are.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, asc, eq, sql } from "drizzle-orm";
import { randomBytes, randomUUID } from "node:crypto";
import { hashToken } from "@datatorag-mcp/auth";
import {
  organizationInvites,
  organizationMemberEvents,
  organizationMembers,
  organizations,
  users,
  type Database,
  type OrganizationRole,
} from "@datatorag-mcp/db";
import { getTestDb, isDockerAvailable, stopTestDb } from "../../test-utils/db";
import { untilWaitingOn } from "../../test-utils/lock-wait";

// Which addresses are ours. Every fixture address is, unless a test says no.

const {
  acceptInvite,
  cancelInvite,
  createTeam,
  INVITE_KEPT_MS,
  INVITE_TOKEN,
  INVITE_TTL_MS,
  inviteAddress,
  inviteMember,
  pendingInvitesOf,
  readInvite,
  reinviteOwner,
  sweepInvites,
} = await import("./invites");
const { removeMember, roleIn, rosterOf } = await import("./store");
const { MAX_INVITES_PER_ADDRESS_PER_DAY, MAX_INVITES_PER_DAY, MAX_TEAM_SIZE, MAX_TEAMS_OWNED } = await import("./limits");

const dockerAvailable = isDockerAvailable();

describe("inviteAddress", () => {
  it.each([
    ["  Tom@Example.TEST ", "tom@example.test"],
    ["tom+work@example.test", "tom+work@example.test"],
  ])("keeps %j as %j", (raw, kept) => {
    expect(inviteAddress(raw)).toBe(kept);
  });

  it.each(["", "tom", "tom@", "@example.test", "tom@example", "a b@example.test", "tom@example.test\nBcc: x@y.test", "tom@example.test,ana@example.test", "Tom <tom@example.test>", 7, null, undefined, {}])(
    "refuses %j",
    (raw) => {
      expect(inviteAddress(raw)).toBeNull();
    }
  );
});

describe.skipIf(!dockerAvailable)("team invitations", () => {
  let db: Database;

  beforeAll(async () => {
    db = await getTestDb();
  }, 120_000);

  afterAll(async () => {
    await stopTestDb();
  });

  const newAddress = () => `person-${randomUUID()}@example.test`;

  async function login(email = newAddress()): Promise<{ id: string; email: string }> {
    const [row] = await db.insert(users).values({ email, emailVerified: true }).returning();
    return row;
  }

  async function made(input: { creatorId: string; ownerAddress: string; name?: string }) {
    const result = await createTeam(db, { name: "Fixture team", ...input });
    if ("refused" in result) throw new Error(result.refused);
    return result;
  }

  async function invited(input: { organizationId: string; actorId: string; address: string; role?: OrganizationRole }) {
    const result = await inviteMember(db, { role: "member", ...input });
    if ("refused" in result) throw new Error(result.refused);
    return result.invite;
  }

  async function add(organizationId: string, role: OrganizationRole) {
    const person = await login();
    await db.insert(organizationMembers).values({ organizationId, userId: person.id, role });
    return person;
  }

  /** As if every invitation to `address` so far was sent yesterday. */
  const aDayPasses = (address: string) =>
    db
      .update(organizationInvites)
      .set({ createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000) })
      .where(eq(organizationInvites.email, address.toLowerCase()));

  /** A team staff created, whose owner has accepted. */
  async function team() {
    const staff = await login();
    const owner = await login();
    const { organizationId, invite } = await made({ creatorId: staff.id, ownerAddress: owner.email });
    expect(await acceptInvite(db, { token: invite.token, userId: owner.id })).toMatchObject({ organizationId });
    return { organizationId, staff, owner };
  }

  /** Runs two writers on one organization at the same moment, `first` ahead of
   * `second` in the wait for its lock, and answers what each got. */
  async function inOrder<A, B>(organizationId: string, first: () => Promise<A>, second: () => Promise<B>) {
    let a!: Promise<A>;
    let b!: Promise<B>;
    await db.transaction(async (tx) => {
      await tx.select().from(organizations).where(eq(organizations.id, organizationId)).for("update");
      a = first();
      await untilWaitingOn(db, tx, 1);
      b = second();
      await untilWaitingOn(db, tx, 2);
    });
    return Promise.all([a, b]);
  }

  const ownersOf = async (organizationId: string) =>
    (await rosterOf(db, organizationId)).filter((m) => m.role === "owner").map((m) => m.userId);

  const rowOf = async (id: string) =>
    (await db.select().from(organizationInvites).where(eq(organizationInvites.id, id)))[0];

  const deleteTeam = (id: string) =>
    db.update(organizations).set({ deletedAt: new Date() }).where(eq(organizations.id, id));

  /** Moves an invitation into the past, so it has expired. */
  const expire = (id: string) =>
    db
      .update(organizationInvites)
      .set({ createdAt: new Date(Date.now() - INVITE_TTL_MS - 2_000), expiresAt: new Date(Date.now() - 1_000) })
      .where(eq(organizationInvites.id, id));

  describe("createTeam", () => {
    it("leaves the creator out, and gives the named address the owner's invitation", async () => {
      const staff = await login();
      const address = newAddress();
      const result = await made({ creatorId: staff.id, ownerAddress: ` ${address.toUpperCase()} `, name: "Acme" });
      expect(result).toMatchObject({ name: "Acme", address });
      expect(await rosterOf(db, result.organizationId)).toEqual([]);
      expect(await roleIn(db, result.organizationId, staff.id)).toBeNull();
      expect(await pendingInvitesOf(db, result.organizationId)).toEqual([
        { id: result.invite.id, address, role: "owner", invitedBy: staff.email, expiresAt: result.invite.expiresAt },
      ]);

      const owner = await login(address);
      expect(await acceptInvite(db, { token: result.invite.token, userId: owner.id })).toEqual({
        organizationId: result.organizationId,
        role: "owner",
        joined: true,
      });
      expect((await rosterOf(db, result.organizationId)).map((m) => [m.userId, m.role])).toEqual([[owner.id, "owner"]]);
    });

    it("stores the hash and never the token, and lasts seven days", async () => {
      const staff = await login();
      const { invite } = await made({ creatorId: staff.id, ownerAddress: newAddress() });
      expect(invite.token).toMatch(INVITE_TOKEN);
      const row = await rowOf(invite.id);
      expect(row.tokenHash).toBe(hashToken(invite.token));
      expect(JSON.stringify(row)).not.toContain(invite.token);
      expect(Math.abs(row.expiresAt.getTime() - row.createdAt.getTime() - 7 * 24 * 60 * 60 * 1000)).toBeLessThan(10_000);
    });

    it("writes nothing when it refuses", async () => {
      const staff = await login();
      const ownerAddress = newAddress();
      const create = (over: object) => createTeam(db, { creatorId: staff.id, name: "Acme", ownerAddress, ...over });
      expect(await create({ name: "acme.com" })).toEqual({ refused: "bad_name" });
      expect(await create({ ownerAddress: "nobody" })).toEqual({ refused: "bad_address" });
      expect(await db.select().from(organizations).where(eq(organizations.createdBy, staff.id))).toEqual([]);
    });

    it("counts teams owned and owner invitations waiting, also when creations arrive together", async () => {
      const staff = await login();
      const owner = await login(`Person-${randomUUID()}@Example.test`);
      const first = await made({ creatorId: staff.id, ownerAddress: owner.email });
      await acceptInvite(db, { token: first.invite.token, userId: owner.id });
      const rest = await Promise.all(
        Array.from({ length: MAX_TEAMS_OWNED + 2 }, () =>
          createTeam(db, { creatorId: staff.id, name: "More", ownerAddress: owner.email })
        )
      );
      expect(rest.filter((r) => "invite" in r)).toHaveLength(MAX_TEAMS_OWNED - 1);
      expect(rest.filter((r) => "refused" in r)).toEqual(Array(3).fill({ refused: "too_many_teams" }));
      await deleteTeam(first.organizationId);
      await aDayPasses(owner.email);
      expect(await createTeam(db, { creatorId: staff.id, name: "More", ownerAddress: owner.email })).toHaveProperty("invite");
    });
  });

  it("an accept that lands between a creation's two counts is still counted", async () => {
    const staff = await login();
    const owner = await login();
    const waiting: Awaited<ReturnType<typeof made>>[] = [];
    for (let i = 0; i < MAX_TEAMS_OWNED; i++) {
      waiting.push(await made({ creatorId: staff.id, ownerAddress: owner.email }));
    }
    // Holds the invitations table, so the creation stops at its read of them
    // while the accepts are written and committed. Teams owned, read before
    // that, would have been read too early.
    let creating!: ReturnType<typeof createTeam>;
    await db.transaction(async (tx) => {
      await tx.execute(sql`LOCK TABLE organization_invites IN ACCESS EXCLUSIVE MODE`);
      creating = createTeam(db, { creatorId: staff.id, name: "One too many", ownerAddress: owner.email });
      await untilWaitingOn(db, tx, 1);
      for (const { organizationId, invite } of waiting) {
        await tx.insert(organizationMembers).values({ organizationId, userId: owner.id, role: "owner" });
        await tx.update(organizationInvites).set({ acceptedAt: new Date() }).where(eq(organizationInvites.id, invite.id));
      }
    });
    expect(await creating).toEqual({ refused: "too_many_teams" });
  });

  describe("reinviteOwner", () => {
    it("stops the link sent to a wrong address, and lets the right one own the team", async () => {
      const staff = await login();
      const colleague = await login();
      const wrong = await login();
      const right = await login();
      const { organizationId, invite } = await made({ creatorId: staff.id, ownerAddress: wrong.email });
      const again = await reinviteOwner(db, { organizationId, actorId: colleague.id, ownerAddress: right.email });
      if ("refused" in again) throw new Error(again.refused);
      expect(again).toMatchObject({ name: "Fixture team", address: right.email });
      expect(await acceptInvite(db, { token: invite.token, userId: wrong.id })).toEqual({ refused: "gone" });
      expect(await rowOf(invite.id)).toMatchObject({ cancelledBy: colleague.id });
      expect(await acceptInvite(db, { token: again.invite.token, userId: right.id })).toMatchObject({ organizationId });
      expect(await roleIn(db, organizationId, right.id)).toBe("owner");
    });

    it("works after the first invitation expired, and at the limit for the same address", async () => {
      const staff = await login();
      const ownerAddress = newAddress();
      const teams: Awaited<ReturnType<typeof made>>[] = [];
      for (let i = 0; i < MAX_TEAMS_OWNED; i++) teams.push(await made({ creatorId: staff.id, ownerAddress }));
      await aDayPasses(ownerAddress);
      const [{ organizationId, invite }] = teams;
      expect(await reinviteOwner(db, { organizationId, actorId: staff.id, ownerAddress })).toHaveProperty("invite");
      await expire((await pendingInvitesOf(db, organizationId))[0].id);
      expect(await reinviteOwner(db, { organizationId, actorId: staff.id, ownerAddress })).toHaveProperty("invite");
      expect(await pendingInvitesOf(db, organizationId)).toHaveLength(1);
      expect((await rowOf(invite.id)).cancelledAt).not.toBeNull();
    });

    it("racing the old link's accept: whichever is first, one owner at most and no spare owner link", async () => {
      const staff = await login();
      const race = async (acceptFirst: boolean) => {
        const [before, after] = [await login(), await login()];
        const { organizationId, invite } = await made({ creatorId: staff.id, ownerAddress: before.email });
        const accept = () => acceptInvite(db, { token: invite.token, userId: before.id });
        const rename = () => reinviteOwner(db, { organizationId, actorId: staff.id, ownerAddress: after.email });
        const results = acceptFirst
          ? await inOrder(organizationId, accept, rename)
          : await inOrder(organizationId, rename, accept);
        return { organizationId, before, results };
      };

      const accepted = await race(true);
      expect(accepted.results).toEqual([
        { organizationId: accepted.organizationId, role: "owner", joined: true },
        { refused: "has_owner" },
      ]);
      expect(await ownersOf(accepted.organizationId)).toEqual([accepted.before.id]);
      expect(await pendingInvitesOf(db, accepted.organizationId)).toEqual([]);

      const renamed = await race(false);
      expect(renamed.results).toEqual([expect.objectContaining({ invite: expect.anything() }), { refused: "gone" }]);
      expect(await ownersOf(renamed.organizationId)).toEqual([]);
      expect(await pendingInvitesOf(db, renamed.organizationId)).toHaveLength(1);
    });

    describe("a team whose owner's account is gone", () => {
      async function ownerless() {
        const { organizationId, staff, owner } = await team();
        const admin = await add(organizationId, "admin");
        await db.delete(users).where(eq(users.id, owner.id));
        return { organizationId, staff, admin };
      }

      it("makes somebody already in it the owner, and records the change", async () => {
        const { organizationId, staff, admin } = await ownerless();
        const again = await reinviteOwner(db, { organizationId, actorId: staff.id, ownerAddress: admin.email });
        if ("refused" in again) throw new Error(again.refused);
        expect(await acceptInvite(db, { token: again.invite.token, userId: admin.id })).toMatchObject({ organizationId });
        expect(await roleIn(db, organizationId, admin.id)).toBe("owner");
        expect(await rosterOf(db, organizationId)).toHaveLength(1);
        const events = await db
          .select()
          .from(organizationMemberEvents)
          .where(
            and(eq(organizationMemberEvents.organizationId, organizationId), eq(organizationMemberEvents.memberUserId, admin.id))
          );
        expect(events).toEqual([
          expect.objectContaining({ action: "role_changed", fromRole: "admin", toRole: "owner", actorId: admin.id }),
        ]);
      });

      it("removing the member who was named, as they accept: they end as the owner either way", async () => {
        for (const acceptFirst of [true, false]) {
          const { organizationId, staff, admin } = await ownerless();
          const named = await add(organizationId, "member");
          const again = await reinviteOwner(db, { organizationId, actorId: staff.id, ownerAddress: named.email });
          if ("refused" in again) throw new Error(again.refused);
          const accept = () => acceptInvite(db, { token: again.invite.token, userId: named.id });
          const remove = () => removeMember(db, { organizationId, memberId: named.id, actorId: admin.id });
          const results = acceptFirst
            ? await inOrder(organizationId, accept, remove)
            : await inOrder(organizationId, remove, accept);
          // Removed first, they are new to it again.
          const joined = { organizationId, role: "owner", joined: !acceptFirst };
          expect(results).toEqual(acceptFirst ? [joined, "owner_stays"] : ["removed", joined]);
          expect(await ownersOf(organizationId)).toEqual([named.id]);
        }
      });

      it("keeps the invitations of everybody else, and replaces the new owner's own", async () => {
        const { organizationId, staff, admin } = await ownerless();
        const other = await invited({ organizationId, actorId: admin.id, address: newAddress() });
        const next = await login();
        const asMember = await invited({ organizationId, actorId: admin.id, address: next.email });
        const again = await reinviteOwner(db, { organizationId, actorId: staff.id, ownerAddress: next.email });
        if ("refused" in again) throw new Error(again.refused);
        expect(await readInvite(db, other.token)).not.toBeNull();
        expect(await readInvite(db, asMember.token)).toBeNull();
        expect(await acceptInvite(db, { token: again.invite.token, userId: next.id })).toMatchObject({ organizationId });
        expect(await roleIn(db, organizationId, next.id)).toBe("owner");
      });
    });

    it("refuses once the team has an owner, and changes nothing when it refuses", async () => {
      const { organizationId, staff } = await team();
      const reinvite = (id: string, ownerAddress: unknown) =>
        reinviteOwner(db, { organizationId: id, actorId: staff.id, ownerAddress });
      expect(await reinvite(organizationId, newAddress())).toEqual({ refused: "has_owner" });
      expect(await reinvite(randomUUID(), newAddress())).toEqual({ refused: "not_found" });

      const waiting = await made({ creatorId: staff.id, ownerAddress: newAddress() });
      const busy = newAddress();
      for (let i = 0; i < MAX_TEAMS_OWNED; i++) await made({ creatorId: staff.id, ownerAddress: busy });
      expect(await reinvite(waiting.organizationId, busy)).toEqual({ refused: "too_many_teams" });
      expect(await reinvite(waiting.organizationId, "nobody")).toEqual({ refused: "bad_address" });
      expect(await readInvite(db, waiting.invite.token)).not.toBeNull();
    });
  });

  it("an owner's link is refused, and not spent, by a team that has an owner", async () => {
    const { organizationId, staff, owner } = await team();
    const member = await add(organizationId, "member");
    const outsider = await login();
    for (const person of [member, outsider]) {
      // Nothing writes this row: it stands for a mistake elsewhere.
      const token = randomBytes(32).toString("base64url");
      const [{ id }] = await db
        .insert(organizationInvites)
        .values({
          organizationId,
          email: person.email,
          role: "owner",
          tokenHash: hashToken(token),
          invitedBy: staff.id,
          expiresAt: new Date(Date.now() + INVITE_TTL_MS),
        })
        .returning({ id: organizationInvites.id });
      expect(await acceptInvite(db, { token, userId: person.id })).toEqual({ refused: "gone" });
      expect((await rowOf(id)).acceptedAt).toBeNull();
    }
    expect(await ownersOf(organizationId)).toEqual([owner.id]);
    expect(await roleIn(db, organizationId, member.id)).toBe("member");
    expect(await roleIn(db, organizationId, outsider.id)).toBeNull();
  });

  it("two logins whose addresses differ only in case: either may use the link, and only one does", async () => {
    const { organizationId, owner } = await team();
    const address = newAddress();
    const [lower, upper] = [await login(address), await login(address.toUpperCase())];
    const { token } = await invited({ organizationId, actorId: owner.id, address });
    const results = await Promise.all([lower, upper].map((who) => acceptInvite(db, { token, userId: who.id })));
    expect(results).toContainEqual({ organizationId, role: "member", joined: true });
    expect(results).toContainEqual({ refused: "gone" });
    const joined = (await rosterOf(db, organizationId)).filter((m) => m.userId !== owner.id);
    expect(joined).toHaveLength(1);
    // The address is in the team now, whichever of the two it was.
    expect(await inviteMember(db, { organizationId, actorId: owner.id, address, role: "member" })).toEqual({
      refused: "already_member",
    });
  });

  describe("inviteMember", () => {
    it.each([
      ["owner", "admin", null],
      ["owner", "member", null],
      ["owner", "owner", "owner_only"],
      ["admin", "member", null],
      ["admin", "admin", "owner_only"],
      ["admin", "owner", "owner_only"],
      ["member", "member", "not_allowed"],
      ["stranger", "member", "not_found"],
      ["staff", "member", "not_found"],
    ] as const)("%s inviting as %s: %s", async (who, role, refusal) => {
      const { organizationId, owner, staff } = await team();
      const actor =
        who === "owner" ? owner : who === "staff" ? staff : who === "stranger" ? await login() : await add(organizationId, who);
      const result = await inviteMember(db, { organizationId, actorId: actor.id, address: newAddress(), role });
      if (refusal) {
        expect(result).toEqual({ refused: refusal });
        expect(await pendingInvitesOf(db, organizationId)).toEqual([]);
      } else {
        expect(result).toHaveProperty("invite");
        expect(await pendingInvitesOf(db, organizationId)).toMatchObject([{ role, invitedBy: actor.email }]);
      }
    });

    it("answers the same whether or not the address has a login", async () => {
      const { organizationId, owner } = await team();
      const known = await login();
      const shape = async (address: string) => {
        const result = await inviteMember(db, { organizationId, actorId: owner.id, address, role: "member" });
        return Object.keys(result).sort();
      };
      expect(await shape(known.email)).toEqual(await shape(newAddress()));
    });

    it("refuses a bad address, a member in any case, and a deleted team", async () => {
      const { organizationId, owner } = await team();
      const invite = (address: string) => inviteMember(db, { organizationId, actorId: owner.id, address, role: "member" });
      expect(await invite("nobody")).toEqual({ refused: "bad_address" });
      const mixed = await login(`Person-${randomUUID()}@Example.test`);
      await db.insert(organizationMembers).values({ organizationId, userId: mixed.id, role: "member" });
      expect(await invite(mixed.email.toLowerCase())).toEqual({ refused: "already_member" });
      await deleteTeam(organizationId);
      expect(await invite(newAddress())).toEqual({ refused: "not_found" });
    });

    it("a second invitation to an address replaces the first, an expired one included", async () => {
      const { organizationId, owner } = await team();
      const person = await login();
      const input = { organizationId, actorId: owner.id, address: person.email };
      const first = await invited(input);
      const second = await invited(input);
      expect(await acceptInvite(db, { token: first.token, userId: person.id })).toEqual({ refused: "gone" });
      expect(await rowOf(first.id)).toMatchObject({ cancelledBy: owner.id, acceptedAt: null });
      await expire(second.id);
      const third = await invited({ ...input, role: "admin" });
      expect((await pendingInvitesOf(db, organizationId)).map((i) => i.id)).toEqual([third.id]);
      expect(await acceptInvite(db, { token: third.token, userId: person.id })).toMatchObject({ organizationId });
      expect(await roleIn(db, organizationId, person.id)).toBe("admin");
    });

    it("an admin cannot replace an invitation to become an admin", async () => {
      const { organizationId, owner } = await team();
      const admin = await add(organizationId, "admin");
      const address = newAddress();
      const pending = await invited({ organizationId, actorId: owner.id, address, role: "admin" });
      expect(await inviteMember(db, { organizationId, actorId: admin.id, address, role: "member" })).toEqual({
        refused: "owner_only",
      });
      expect((await rowOf(pending.id)).cancelledAt).toBeNull();
    });

    it("stops at the size limit, members and live invitations together, also when they arrive together", async () => {
      const { organizationId, owner } = await team();
      while ((await rosterOf(db, organizationId)).length < MAX_TEAM_SIZE - 3) await add(organizationId, "member");
      const invite = (address = newAddress()) =>
        inviteMember(db, { organizationId, actorId: owner.id, address, role: "member" });
      const results = await Promise.all(Array.from({ length: 5 }, () => invite()));
      expect(results.filter((r) => "invite" in r)).toHaveLength(3);
      expect(results.filter((r) => "refused" in r)).toEqual([{ refused: "team_full" }, { refused: "team_full" }]);
      // Replacing one takes no seat; an expired one gives its seat back.
      const [one, two] = await pendingInvitesOf(db, organizationId);
      expect(await invite(one.address)).toHaveProperty("invite");
      expect(await invite()).toEqual({ refused: "team_full" });
      await expire(two.id);
      expect(await invite()).toHaveProperty("invite");
    });

    it("stops at the daily limit, cancelled ones included, and starts again a day later", async () => {
      const { organizationId, owner } = await team();
      const invite = () => inviteMember(db, { organizationId, actorId: owner.id, address: newAddress(), role: "member" });
      // The owner's own invitation is the first of the day.
      for (let i = 1; i < MAX_INVITES_PER_DAY; i++) {
        const result = await invite();
        if ("refused" in result) throw new Error(result.refused);
        await cancelInvite(db, { organizationId, inviteId: result.invite.id, actorId: owner.id });
      }
      expect(await invite()).toEqual({ refused: "too_many_invites" });
      await db
        .update(organizationInvites)
        .set({ createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000) })
        .where(eq(organizationInvites.organizationId, organizationId));
      expect(await invite()).toHaveProperty("invite");
    });
  });

  describe("the limit for one address, across teams", () => {
    const refused = { refused: "address_limit" };
    /** An address that has had all it can get today, from as many teams. */
    async function worn() {
      const address = newAddress();
      for (let i = 0; i < MAX_INVITES_PER_ADDRESS_PER_DAY; i++) {
        const { organizationId, owner } = await team();
        await invited({ organizationId, actorId: owner.id, address });
      }
      return address;
    }

    it("counts every team's invitations, and starts again a day later", async () => {
      const address = await worn();
      const { organizationId, owner } = await team();
      const invite = (to: string) => inviteMember(db, { organizationId, actorId: owner.id, address: to, role: "member" });
      expect(await invite(address)).toEqual(refused);
      expect(await invite(` ${address.toUpperCase()} `)).toEqual(refused);
      // Nothing was written, and the team's own invitations go on.
      expect(await pendingInvitesOf(db, organizationId)).toEqual([]);
      expect(await invite(newAddress())).toHaveProperty("invite");
      await aDayPasses(address);
      expect(await invite(address)).toHaveProperty("invite");
    });

    it("counts those canceled and those replaced, and a refusal leaves the last link working", async () => {
      const { organizationId, owner } = await team();
      const person = await login();
      const input = { organizationId, actorId: owner.id, address: person.email };
      const first = await invited(input);
      await cancelInvite(db, { organizationId, inviteId: first.id, actorId: owner.id });
      for (let i = 2; i < MAX_INVITES_PER_ADDRESS_PER_DAY; i++) await invited(input);
      const last = await invited(input);
      expect(await inviteMember(db, { ...input, role: "member" })).toEqual(refused);
      expect((await rowOf(last.id)).cancelledAt).toBeNull();
      expect(await acceptInvite(db, { token: last.token, userId: person.id })).toMatchObject({ organizationId });
    });

    it("counts a mailbox and not its spellings, and still sends to the address as typed", async () => {
      const id = randomUUID().replaceAll("-", "");
      const { organizationId, owner } = await team();
      const invite = (address: string) => inviteMember(db, { organizationId, actorId: owner.id, address, role: "member" });
      const [a, b] = [id.slice(0, 8), id.slice(8)];
      for (const [spellings, another] of [
        // A plus tag, at any domain. Dots are part of the name there.
        [[`${id}@example.test`, `${id}+1@example.test`, `${id}+a+b@example.test`, `${id}+2@Example.test`], `${a}.${b}@example.test`],
        // At Gmail dots are nothing either, and it has two names.
        [[`${a}${b}@gmail.com`, `${a}.${b}@gmail.com`, `${a}.${b}+x@googlemail.com`, `${a[0]}.${id.slice(1)}@gmail.com`], `x${id}@gmail.com`],
      ] as const) {
        for (const address of spellings.slice(0, 3)) {
          expect(await invite(address)).toMatchObject({ address });
        }
        expect(await invite(spellings[3])).toEqual(refused);
        expect(await invite(another)).toHaveProperty("invite");
      }
    });

    it("an invitation to an address with a tag is accepted by that address alone", async () => {
      const id = randomUUID();
      const { organizationId, owner } = await team();
      const [tagged, plain] = [await login(`${id}+team@example.test`), await login(`${id}@example.test`)];
      const { token } = await invited({ organizationId, actorId: owner.id, address: tagged.email });
      expect(await acceptInvite(db, { token, userId: plain.id })).toHaveProperty("refused");
      expect(await acceptInvite(db, { token, userId: tagged.id })).toMatchObject({ organizationId });
    });

    it("holds when spellings of one mailbox are invited at the same moment", async () => {
      const id = randomUUID();
      const { organizationId: _, ...one } = await team();
      const results = await Promise.all(
        Array.from({ length: 5 }, (_unused, i) =>
          createTeam(db, { creatorId: one.staff.id, name: "Acme", ownerAddress: `${id}+${i}@example.test` })
        )
      );
      expect(results.filter((r) => "invite" in r)).toHaveLength(MAX_INVITES_PER_ADDRESS_PER_DAY);
    });

    it("holds for staff too: a new team's owner, and naming the owner again", async () => {
      const address = await worn();
      const staff = await login();
      expect(await createTeam(db, { creatorId: staff.id, name: "Acme", ownerAddress: address })).toEqual(refused);
      expect(await db.select().from(organizations).where(eq(organizations.createdBy, staff.id))).toEqual([]);
      const { organizationId, invite } = await made({ creatorId: staff.id, ownerAddress: newAddress() });
      expect(await reinviteOwner(db, { organizationId, actorId: staff.id, ownerAddress: address })).toEqual(refused);
      expect((await rowOf(invite.id)).cancelledAt).toBeNull();
    });

    it("holds when several teams invite the address at the same moment", async () => {
      const address = newAddress();
      const senders = [];
      for (let i = 0; i < MAX_INVITES_PER_ADDRESS_PER_DAY + 3; i++) senders.push(await team());
      const staff = await login();
      const results = await Promise.all([
        ...senders.map(({ organizationId, owner }) =>
          inviteMember(db, { organizationId, actorId: owner.id, address, role: "member" })
        ),
        createTeam(db, { creatorId: staff.id, name: "Acme", ownerAddress: address }),
      ]);
      expect(results.filter((r) => "invite" in r)).toHaveLength(MAX_INVITES_PER_ADDRESS_PER_DAY);
      expect(results.filter((r) => "refused" in r)).toEqual(Array(4).fill(refused));
    });

    it("the team's own reasons come first", async () => {
      const address = await worn();
      const { organizationId, owner } = await team();
      const member = await add(organizationId, "member");
      const invite = (actorId: string) => inviteMember(db, { organizationId, actorId, address, role: "member" });
      expect(await invite(member.id)).toEqual({ refused: "not_allowed" });
      while ((await rosterOf(db, organizationId)).length < MAX_TEAM_SIZE) await add(organizationId, "member");
      expect(await invite(owner.id)).toEqual({ refused: "team_full" });
    });
  });

  describe("cancelInvite", () => {
    it.each([
      ["owner", "admin", "cancelled"],
      ["owner", "member", "cancelled"],
      ["admin", "member", "cancelled"],
      ["admin", "admin", "owner_only"],
      ["member", "member", "not_allowed"],
      ["stranger", "member", "not_found"],
    ] as const)("%s cancelling an invitation as %s: %s", async (who, role, expected) => {
      const { organizationId, owner } = await team();
      const actor = who === "owner" ? owner : who === "stranger" ? await login() : await add(organizationId, who);
      const { id } = await invited({ organizationId, actorId: owner.id, address: newAddress(), role });
      expect(await cancelInvite(db, { organizationId, inviteId: id, actorId: actor.id })).toBe(expected);
      expect((await rowOf(id)).cancelledBy).toBe(expected === "cancelled" ? actor.id : null);
    });

    it("finds neither another team's invitation nor one already ended", async () => {
      const one = await team();
      const other = await team();
      const { id } = await invited({ organizationId: one.organizationId, actorId: one.owner.id, address: newAddress() });
      const cancel = (t: typeof one) =>
        cancelInvite(db, { organizationId: t.organizationId, inviteId: id, actorId: t.owner.id });
      expect(await cancel(other)).toBe("not_found");
      expect(await cancel(one)).toBe("cancelled");
      expect(await cancel(one)).toBe("not_found");
    });
  });

  describe("accepting", () => {
    it("joins once, with the invitation's role, and records it", async () => {
      const { organizationId, owner } = await team();
      const person = await login(`Person-${randomUUID()}@Example.test`);
      const { id, token } = await invited({ organizationId, actorId: owner.id, address: person.email, role: "admin" });
      const results = await Promise.all([1, 2, 3].map(() => acceptInvite(db, { token, userId: person.id })));
      expect(results.filter((r) => "organizationId" in r)).toHaveLength(1);
      expect(results.filter((r) => "refused" in r)).toEqual([{ refused: "gone" }, { refused: "gone" }]);
      expect(await rowOf(id)).toMatchObject({ acceptedBy: person.id, cancelledAt: null });
      const [member] = await db
        .select()
        .from(organizationMembers)
        .where(and(eq(organizationMembers.organizationId, organizationId), eq(organizationMembers.userId, person.id)));
      expect(member).toMatchObject({ role: "admin", invitedBy: owner.id });
      const events = await db
        .select()
        .from(organizationMemberEvents)
        .where(eq(organizationMemberEvents.organizationId, organizationId))
        .orderBy(asc(organizationMemberEvents.createdAt));
      expect(events.map((e) => [e.action, e.memberUserId, e.toRole, e.actorId])).toEqual([
        ["added", owner.id, "owner", owner.id],
        ["added", person.id, "admin", person.id],
      ]);
    });

    it("refuses another login, and leaves the invitation for the right one", async () => {
      const { organizationId, owner } = await team();
      const person = await login();
      const other = await login();
      const { token } = await invited({ organizationId, actorId: owner.id, address: person.email });
      expect(await acceptInvite(db, { token, userId: other.id })).toEqual({ refused: "other_address" });
      expect(await roleIn(db, organizationId, other.id)).toBeNull();
      expect(await acceptInvite(db, { token, userId: person.id })).toMatchObject({ organizationId });
    });

    it("an unknown, malformed, expired, or cancelled link, and one of a deleted team, all read as gone", async () => {
      const { organizationId, owner } = await team();
      const person = await login();
      const input = { organizationId, actorId: owner.id, address: person.email };
      const gone = async (token: string) => {
        expect(await readInvite(db, token)).toBeNull();
        expect(await acceptInvite(db, { token, userId: person.id })).toEqual({ refused: "gone" });
      };
      await gone("A".repeat(43));
      await gone("short");
      const expired = await invited(input);
      await expire(expired.id);
      await gone(expired.token);
      const cancelled = await invited(input);
      await cancelInvite(db, { organizationId, inviteId: cancelled.id, actorId: owner.id });
      await gone(cancelled.token);
      const orphaned = await invited(input);
      expect(await readInvite(db, orphaned.token)).toMatchObject({ address: person.email });
      await deleteTeam(organizationId);
      await gone(orphaned.token);
      expect(await pendingInvitesOf(db, organizationId)).toEqual([]);
    });

    it("an accept and a cancel at once end one way, never both", async () => {
      for (let i = 0; i < 8; i++) {
        const { organizationId, owner } = await team();
        const person = await login();
        const { id, token } = await invited({ organizationId, actorId: owner.id, address: person.email });
        const [accepted, cancelled] = await Promise.all([
          acceptInvite(db, { token, userId: person.id }),
          cancelInvite(db, { organizationId, inviteId: id, actorId: owner.id }),
        ]);
        const joined = "organizationId" in accepted;
        expect(cancelled).toBe(joined ? "not_found" : "cancelled");
        expect(await roleIn(db, organizationId, person.id)).toBe(joined ? "member" : null);
      }
    });

    it("reading a link shows the invitation and spends nothing", async () => {
      const { organizationId, owner } = await team();
      const person = await login();
      const { token, expiresAt } = await invited({ organizationId, actorId: owner.id, address: person.email });
      for (let i = 0; i < 2; i++) {
        expect(await readInvite(db, token)).toEqual({
          teamName: "Fixture team",
          address: person.email,
          role: "member",
          invitedBy: owner.email,
          expiresAt,
          seat: null,
        });
      }
      expect(await acceptInvite(db, { token, userId: person.id })).toMatchObject({ organizationId });
    });

    it("removing an admin cancels the open invitations they sent, and no others", async () => {
      const { organizationId, owner } = await team();
      const admin = await add(organizationId, "admin");
      const joined = await login();
      const accepted = await invited({ organizationId, actorId: admin.id, address: joined.email });
      await acceptInvite(db, { token: accepted.token, userId: joined.id });
      const theirs = await invited({ organizationId, actorId: admin.id, address: newAddress() });
      const others = await invited({ organizationId, actorId: owner.id, address: newAddress() });
      await removeMember(db, { organizationId, memberId: admin.id, actorId: owner.id });
      expect(await readInvite(db, theirs.token)).toBeNull();
      expect(await rowOf(theirs.id)).toMatchObject({ cancelledBy: owner.id });
      expect(await rowOf(accepted.id)).toMatchObject({ cancelledAt: null });
      expect((await pendingInvitesOf(db, organizationId)).map((i) => i.id)).toEqual([others.id]);
      expect(await roleIn(db, organizationId, joined.id)).toBe("member");
    });

    it("an invitation outlives the admin who sent it and left, and a removed person can be invited again", async () => {
      const { organizationId, owner } = await team();
      const admin = await add(organizationId, "admin");
      const person = await login();
      const { token } = await invited({ organizationId, actorId: admin.id, address: person.email });
      await removeMember(db, { organizationId, memberId: admin.id, actorId: admin.id });
      expect(await acceptInvite(db, { token, userId: person.id })).toMatchObject({ organizationId });
      await removeMember(db, { organizationId, memberId: person.id, actorId: owner.id });
      expect(await acceptInvite(db, { token, userId: person.id })).toEqual({ refused: "gone" });
      const again = await invited({ organizationId, actorId: owner.id, address: person.email });
      expect(await acceptInvite(db, { token: again.token, userId: person.id })).toMatchObject({ organizationId });
    });
  });

  it("the sweep deletes what ended ninety days ago, however it ended, and keeps the rest", async () => {
    const { organizationId, owner } = await team();
    const long = new Date(Date.now() - INVITE_KEPT_MS - 60_000);
    const recent = new Date(Date.now() - INVITE_KEPT_MS + 60_000);
    const created = new Date(long.getTime() - INVITE_TTL_MS);
    const plant = async (what: string, values: object) => {
      const { id } = await invited({ organizationId, actorId: owner.id, address: newAddress() });
      await db
        .update(organizationInvites)
        .set({ createdAt: created, ...values })
        .where(eq(organizationInvites.id, id));
      return { what, id };
    };
    const planted = [
      await plant("accepted long ago", { acceptedAt: long }),
      await plant("cancelled long ago", { cancelledAt: long }),
      await plant("expired long ago", { expiresAt: long }),
      await plant("accepted recently", { acceptedAt: recent, expiresAt: long }),
      await plant("cancelled recently", { cancelledAt: recent, expiresAt: long }),
      await plant("expired recently", { expiresAt: recent }),
      await plant("still live", {}),
    ];
    expect(await sweepInvites(db)).toBe(3);
    const left: string[] = [];
    for (const { what, id } of planted) if (await rowOf(id)) left.push(what);
    expect(left).toEqual(["accepted recently", "cancelled recently", "expired recently", "still live"]);
  });
});
