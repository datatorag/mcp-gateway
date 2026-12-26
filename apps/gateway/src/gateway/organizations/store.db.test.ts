/**
 * The team store on a real Postgres: who may join, leave, and remove whom,
 * what the event log keeps, and what a change to a roster leaves alone.
 *
 * Gated on a Docker daemon the way the other db suites are.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, asc, eq, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import {
  organizationMemberEvents,
  organizationMembers,
  organizations,
  type Database,
  type OrganizationRole,
} from "@datatorag-mcp/db";
import { getTestDb, insertTestUser, isDockerAvailable, stopTestDb } from "../../test-utils/db";
import { untilWaitingOn } from "../../test-utils/lock-wait";
import { seedConnection, seedOrganization } from "../../test-utils/seed-connection";

// The codes the next creations are given; past the end, real ones.
const codes = vi.hoisted(() => ({ next: [] as string[] }));
vi.mock("../access/organization-code", async (orig) => {
  const actual = await orig<typeof import("../access/organization-code")>();
  return { ...actual, generateOrganizationCode: () => codes.next.shift() ?? actual.generateOrganizationCode() };
});

const { addMember, insertOrganization, removeMember, roleIn, rosterOf, teamsOf } = await import("./store");

const dockerAvailable = isDockerAvailable();

describe.skipIf(!dockerAvailable)("the team store", () => {
  let db: Database;

  beforeAll(async () => {
    db = await getTestDb();
  }, 120_000);

  afterAll(async () => {
    await stopTestDb();
  });

  beforeEach(() => {
    codes.next = [];
  });

  /** An organization with `ownerId` as its owner. */
  async function newTeam(ownerId: string, name = "Fixture team"): Promise<string> {
    return db.transaction(async (tx) => {
      const organizationId = await insertOrganization(tx, name, ownerId);
      await addMember(tx, { organizationId, userId: ownerId, role: "owner", invitedBy: null, actorId: ownerId });
      return organizationId;
    });
  }

  /** A team with an owner, two admins, and two members. */
  async function fullTeam() {
    const people = {
      owner: await insertTestUser(db),
      admin: await insertTestUser(db),
      otherAdmin: await insertTestUser(db),
      member: await insertTestUser(db),
      otherMember: await insertTestUser(db),
      stranger: await insertTestUser(db),
    };
    const organizationId = await newTeam(people.owner);
    const roles: [keyof typeof people, OrganizationRole][] = [
      ["admin", "admin"],
      ["otherAdmin", "admin"],
      ["member", "member"],
      ["otherMember", "member"],
    ];
    for (const [who, role] of roles) {
      await db.insert(organizationMembers).values({ organizationId, userId: people[who], role });
    }
    return { organizationId, people };
  }

  const eventsOf = (organizationId: string) =>
    db
      .select({
        member: organizationMemberEvents.memberUserId,
        action: organizationMemberEvents.action,
        from: organizationMemberEvents.fromRole,
        to: organizationMemberEvents.toRole,
        actor: organizationMemberEvents.actorId,
      })
      .from(organizationMemberEvents)
      .where(eq(organizationMemberEvents.organizationId, organizationId))
      .orderBy(asc(organizationMemberEvents.createdAt));

  describe("insertOrganization", () => {
    it("makes a row with a code and nobody in it", async () => {
      const userId = await insertTestUser(db);
      const id = await db.transaction((tx) => insertOrganization(tx, "Acme Inc.", userId));
      const [row] = await db.select().from(organizations).where(eq(organizations.id, id));
      expect(row).toMatchObject({ kind: "company", name: "Acme Inc.", createdBy: userId, deletedAt: null });
      expect(row.slug).toMatch(/^[256789bcdfghjkmnpqrstvwxz]{12}$/);
      expect(await rosterOf(db, id)).toEqual([]);
      expect(await eventsOf(id)).toEqual([]);
    });

    it("draws another code when one is taken, and gives up after three", async () => {
      const userId = await insertTestUser(db);
      const [{ slug }] = await db
        .select({ slug: organizations.slug })
        .from(organizations)
        .where(eq(organizations.id, await newTeam(userId)));
      codes.next = [slug, slug];
      await newTeam(userId);
      codes.next = [slug, slug, slug];
      await expect(newTeam(userId)).rejects.toThrow("already taken");
      expect(await teamsOf(db, userId)).toHaveLength(2);
    });
  });

  describe("addMember", () => {
    it("adds the person, records who did it, and refuses to add them twice", async () => {
      const owner = await insertTestUser(db);
      const joining = await insertTestUser(db);
      const organizationId = await newTeam(owner);
      const add = (role: OrganizationRole) =>
        db.transaction((tx) =>
          addMember(tx, { organizationId, userId: joining, role, invitedBy: owner, actorId: joining })
        );
      expect(await add("member")).toBe(true);
      expect(await add("admin")).toBe(false);
      expect(await roleIn(db, organizationId, joining)).toBe("member");
      expect(await eventsOf(organizationId)).toEqual([
        { member: owner, action: "added", from: null, to: "owner", actor: owner },
        { member: joining, action: "added", from: null, to: "member", actor: joining },
      ]);
    });
  });

  it("two additions of one person at once leave one membership and one event", async () => {
    const owner = await insertTestUser(db);
    const joining = await insertTestUser(db);
    const organizationId = await newTeam(owner);
    const add = (role: OrganizationRole) =>
      db.transaction((tx) =>
        addMember(tx, { organizationId, userId: joining, role, invitedBy: owner, actorId: joining })
      );
    const results = await Promise.all([add("member"), add("admin"), add("member")]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect((await rosterOf(db, organizationId)).filter((m) => m.userId === joining)).toHaveLength(1);
    expect((await eventsOf(organizationId)).filter((e) => e.member === joining)).toHaveLength(1);
  });

  describe("reads", () => {
    it("the roster is everyone, in the order they joined", async () => {
      const { organizationId, people } = await fullTeam();
      const roster = await rosterOf(db, organizationId);
      expect(roster.map((m) => [m.userId, m.role])).toEqual([
        [people.owner, "owner"],
        [people.admin, "admin"],
        [people.otherAdmin, "admin"],
        [people.member, "member"],
        [people.otherMember, "member"],
      ]);
      expect(Object.keys(roster[0]).sort()).toEqual(["email", "joinedAt", "name", "role", "userId"]);
    });

    it("a deleted team, an unknown one, and one the person is not in all read as no role", async () => {
      const { organizationId, people } = await fullTeam();
      expect(await roleIn(db, organizationId, people.admin)).toBe("admin");
      expect(await roleIn(db, organizationId, people.stranger)).toBeNull();
      expect(await roleIn(db, randomUUID(), people.admin)).toBeNull();
      await db.update(organizations).set({ deletedAt: new Date() }).where(eq(organizations.id, organizationId));
      expect(await roleIn(db, organizationId, people.admin)).toBeNull();
      expect(await teamsOf(db, people.admin)).toEqual([]);
      expect(await rosterOf(db, organizationId)).toEqual([]);
    });
  });

  describe("removeMember", () => {
    it.each([
      ["owner", "admin", "removed"],
      ["owner", "member", "removed"],
      ["owner", "owner", "owner_stays"],
      ["owner", "stranger", "not_found"],
      ["admin", "owner", "owner_stays"],
      ["admin", "otherAdmin", "owner_only"],
      ["admin", "member", "removed"],
      ["admin", "admin", "removed"],
      ["member", "owner", "not_allowed"],
      ["member", "admin", "not_allowed"],
      ["member", "otherMember", "not_allowed"],
      ["member", "stranger", "not_allowed"],
      ["member", "member", "removed"],
      ["stranger", "member", "not_found"],
      ["stranger", "stranger", "not_found"],
    ] as const)("%s acting on %s: %s", async (actor, target, expected) => {
      const { organizationId, people } = await fullTeam();
      const before = await rosterOf(db, organizationId);
      const role = before.find((m) => m.userId === people[target])?.role;
      const result = await removeMember(db, { organizationId, memberId: people[target], actorId: people[actor] });
      expect(result).toBe(expected);
      const after = await rosterOf(db, organizationId);
      const events = (await eventsOf(organizationId)).slice(1);
      if (expected === "removed") {
        expect(after).toEqual(before.filter((m) => m.userId !== people[target]));
        expect(events).toEqual([
          { member: people[target], action: "removed", from: role, to: null, actor: people[actor] },
        ]);
      } else {
        expect(after).toEqual(before);
        expect(events).toEqual([]);
      }
    });

    it("the owner of another team is a stranger here, and a deleted team has nobody to remove", async () => {
      const { organizationId, people } = await fullTeam();
      const other = await insertTestUser(db);
      await newTeam(other);
      const remove = (actorId: string) => removeMember(db, { organizationId, memberId: people.member, actorId });
      expect(await remove(other)).toBe("not_found");
      expect(await roleIn(db, organizationId, people.member)).toBe("member");
      await db.update(organizations).set({ deletedAt: new Date() }).where(eq(organizations.id, organizationId));
      expect(await remove(people.owner)).toBe("not_found");
      expect(await remove(people.member)).toBe("not_found");
      const left = await db.select().from(organizationMembers).where(eq(organizationMembers.organizationId, organizationId));
      expect(left).toHaveLength(5);
    });

    it("two people removing one member at once: one removes, and one event is written", async () => {
      const { organizationId, people } = await fullTeam();
      const results = await Promise.all(
        [people.owner, people.admin].map((actorId) =>
          removeMember(db, { organizationId, memberId: people.member, actorId })
        )
      );
      expect(results.sort()).toEqual(["not_found", "removed"]);
      expect((await eventsOf(organizationId)).filter((e) => e.action === "removed")).toHaveLength(1);
    });

    it("an admin removed while acting: the removal that waited is refused", async () => {
      const { organizationId, people } = await fullTeam();
      let removing!: ReturnType<typeof removeMember>;
      await db.transaction(async (tx) => {
        await tx.select().from(organizations).where(eq(organizations.id, organizationId)).for("update");
        await tx
          .delete(organizationMembers)
          .where(
            and(eq(organizationMembers.organizationId, organizationId), eq(organizationMembers.userId, people.admin))
          );
        removing = removeMember(db, { organizationId, memberId: people.member, actorId: people.admin });
        // Commit only once the removal is waiting for this lock.
        await untilWaitingOn(db, tx, 1);
      });
      expect(await removing).toBe("not_found");
      expect(await roleIn(db, organizationId, people.member)).toBe("member");
    });

    it("leaves the person's own connections, and their other teams, as they were", async () => {
      const { organizationId, people } = await fullTeam();
      const other = await seedOrganization(db);
      await db.insert(organizationMembers).values({ organizationId: other, userId: people.member, role: "member" });
      await seedConnection(db, { userId: people.member, service: "notion", email: "someone@example.test" });
      const mine = async () => {
        const rows = await db.execute(sql`
          SELECT to_jsonb(s) AS row FROM service_connections s WHERE user_id = ${people.member}
          UNION ALL SELECT to_jsonb(c) FROM connected_accounts c WHERE user_id = ${people.member}
          UNION ALL SELECT to_jsonb(u) FROM users u WHERE id = ${people.member}
        `);
        return rows.map((r) => r.row);
      };
      const before = await mine();
      expect(before).toHaveLength(3);
      expect(await removeMember(db, { organizationId, memberId: people.member, actorId: people.owner })).toBe("removed");
      expect(await mine()).toEqual(before);
      expect(await roleIn(db, other, people.member)).toBe("member");
    });
  });
});
