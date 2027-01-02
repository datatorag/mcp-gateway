/**
 * Teams: who is in an organization, and who may change that.
 *
 * A team is an organization's roster and nothing more. No row here is read
 * at `/mcp`: joining or leaving changes no token, connection, plan, or tool
 * answer. The page says "team"; the tables and this code say organization.
 *
 * Every change to a roster goes through this module, under the
 * organization's row lock, and writes `organization_member_events` in the
 * same transaction.
 */
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import {
  organizationInvites,
  organizationMemberEvents,
  organizationMembers,
  organizations,
  users,
  type Database,
  type Tx,
  type OrganizationRole,
} from "@datatorag-mcp/db";
import { settleTeam } from "../billing/seats";
import { mayManage } from "./rank";
import { generateOrganizationCode } from "../access/organization-code";

export const TEAM_NAME_MAX = 60;

const NAME_CHARACTERS = /^[\p{L}\p{M}\p{N} &'\u2019,.()-]+$/u;
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;
/** Characters that show as nothing, some of which count as letters or marks:
 * they could make a name look blank, or split a web address unseen. */
const INVISIBLE = /\p{Default_Ignorable_Code_Point}/u;
/** A dot straight before a letter or a digit, marks between them aside: what
 * a mail client reads as a web address and turns into a link. */
const LINK_LIKE = /\.\p{M}*[\p{L}\p{N}]/u;
/** What a person reads as a web address: a dot or the word, set apart, before
 * a common ending. Only the endings that are hardly ever the next word. */
const SPELLED_OUT = /(?:\.|\bdot\b)[ ().,-]*(?:com|net|org)\b/iu;
/** Letters and digits that look like a dot, standing where one would. Among
 * their own letters and digits they are what they are. */
const DOT_LOOKALIKE =
  /[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}0-9]\p{M}* ?[\ua4f8\ua78f\u1427\u02d1\u0660\u06f0]\p{M}* ?[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}0-9]/u;
const WEB_ADDRESS = [LINK_LIKE, SPELLED_OUT, DOT_LOOKALIKE];

/** The name as it is stored, or null when it is refused. It is shown in an
 * email to somebody who does not know the sender, so it cannot hold a line
 * break or a web address, in the ways of writing one we know of. */
export function teamName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.normalize("NFC").trim().replace(/ +/g, " ");
  if ([...name].length > TEAM_NAME_MAX) return null;
  if (INVISIBLE.test(name) || !NAME_CHARACTERS.test(name) || !LETTER_OR_DIGIT.test(name)) return null;
  if (WEB_ADDRESS.some((form) => form.test(name))) return null;
  return name;
}

/** Locks the organization until the transaction ends. False when there is
 * none, or it is deleted. */
export async function lockOrganization(tx: Tx, organizationId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: organizations.id })
    .from(organizations)
    .where(and(eq(organizations.id, organizationId), isNull(organizations.deletedAt)))
    .for("update");
  return row !== undefined;
}

/** The person's role in the organization, or null when they are not in it,
 * it does not exist, or it is deleted: the three answer alike. */
export async function roleIn(
  db: Database | Tx,
  organizationId: string,
  userId: string
): Promise<OrganizationRole | null> {
  const [row] = await db
    .select({ role: organizationMembers.role })
    .from(organizationMembers)
    .innerJoin(organizations, eq(organizations.id, organizationMembers.organizationId))
    .where(
      and(
        eq(organizationMembers.organizationId, organizationId),
        eq(organizationMembers.userId, userId),
        isNull(organizations.deletedAt)
      )
    )
    .limit(1);
  return row?.role ?? null;
}

/** Two codes colliding is about as likely as guessing one, so a second
 * collision in a row means something else is wrong. */
const CODE_ATTEMPTS = 3;

/** Makes an organization with nobody in it. `name` has been through
 * `teamName`; who may do this is the caller's question. */
export async function insertOrganization(tx: Tx, name: string, createdBy: string): Promise<string> {
  for (let attempt = 0; attempt < CODE_ATTEMPTS; attempt++) {
    const [row] = await tx
      .insert(organizations)
      .values({ kind: "company", name, slug: generateOrganizationCode(), createdBy })
      .onConflictDoNothing({ target: organizations.slug })
      .returning({ id: organizations.id });
    if (row) return row.id;
  }
  throw new Error("[organizations] every generated code was already taken");
}

/** Adds the person and records it. False when they are already a member,
 * whose role stays as it was. The caller holds the organization's lock, or
 * has just made it, and has decided that this role may be given. */
export async function addMember(
  tx: Tx,
  input: {
    organizationId: string;
    userId: string;
    role: OrganizationRole;
    invitedBy: string | null;
    actorId: string;
  }
): Promise<boolean> {
  const { organizationId, userId, role, invitedBy, actorId } = input;
  const added = await tx
    .insert(organizationMembers)
    .values({ organizationId, userId, role, invitedBy })
    .onConflictDoNothing()
    .returning({ userId: organizationMembers.userId });
  if (added.length === 0) return false;
  await tx
    .insert(organizationMemberEvents)
    .values({ organizationId, memberUserId: userId, action: "added", toRole: role, actorId });
  return true;
}

/** Makes somebody already in the organization its owner, and records it. The
 * caller holds the organization's lock and knows that it has no owner. */
export async function makeOwner(
  tx: Tx,
  input: { organizationId: string; userId: string; actorId: string }
): Promise<void> {
  const { organizationId, userId, actorId } = input;
  const fromRole = await roleIn(tx, organizationId, userId);
  if (fromRole === null) throw new Error("[organizations] only a member can be made the owner");
  await tx
    .update(organizationMembers)
    .set({ role: "owner" })
    .where(and(eq(organizationMembers.organizationId, organizationId), eq(organizationMembers.userId, userId)));
  await tx
    .insert(organizationMemberEvents)
    .values({ organizationId, memberUserId: userId, action: "role_changed", fromRole, toRole: "owner", actorId });
}

export type Team = { id: string; name: string; role: OrganizationRole };

/** The person's teams, in the order they joined them. */
export async function teamsOf(db: Database, userId: string): Promise<Team[]> {
  return db
    .select({ id: organizations.id, name: organizations.name, role: organizationMembers.role })
    .from(organizationMembers)
    .innerJoin(organizations, eq(organizations.id, organizationMembers.organizationId))
    .where(and(eq(organizationMembers.userId, userId), isNull(organizations.deletedAt)))
    .orderBy(asc(organizationMembers.createdAt), asc(organizations.id));
}

export type RosterMember = {
  userId: string;
  name: string | null;
  email: string;
  role: OrganizationRole;
  joinedAt: Date;
};

/** Everyone in the organization, in the order they joined; nobody for a
 * deleted one. It does not ask who is reading: check `roleIn` first. */
export async function rosterOf(db: Database | Tx, organizationId: string): Promise<RosterMember[]> {
  return db
    .select({
      userId: users.id,
      name: users.name,
      email: users.email,
      role: organizationMembers.role,
      joinedAt: organizationMembers.createdAt,
    })
    .from(organizationMembers)
    .innerJoin(users, eq(users.id, organizationMembers.userId))
    .innerJoin(organizations, eq(organizations.id, organizationMembers.organizationId))
    .where(and(eq(organizationMembers.organizationId, organizationId), isNull(organizations.deletedAt)))
    .orderBy(asc(organizationMembers.createdAt), asc(users.id));
}

/**
 * - `not_found`: the actor is not in the organization, or the person is not.
 * - `not_allowed`: a member acting on somebody else.
 * - `owner_only`: an admin acting on another admin.
 * - `owner_stays`: the owner can be neither removed nor leave.
 */
export type RemoveMemberResult = "removed" | "not_found" | "not_allowed" | "owner_only" | "owner_stays";

/** Removes a member, or lets one leave when the actor is that member. The
 * open invitations a removed person sent are cancelled with them, so they
 * cannot come back by one; those of a person who leaves still stand. */
export async function removeMember(
  db: Database,
  input: { organizationId: string; memberId: string; actorId: string }
): Promise<RemoveMemberResult> {
  const { organizationId, memberId, actorId } = input;
  return db.transaction(async (tx) => {
    if (!(await lockOrganization(tx, organizationId))) return "not_found";
    const actorRole = await roleIn(tx, organizationId, actorId);
    if (!actorRole) return "not_found";
    const leaving = memberId === actorId;
    if (!leaving && actorRole === "member") return "not_allowed";
    const memberRole = leaving ? actorRole : await roleIn(tx, organizationId, memberId);
    if (!memberRole) return "not_found";
    if (memberRole === "owner") return "owner_stays";
    if (!leaving && !mayManage(actorRole, memberRole)) return "owner_only";

    await tx
      .delete(organizationMembers)
      .where(and(eq(organizationMembers.organizationId, organizationId), eq(organizationMembers.userId, memberId)));
    await tx
      .insert(organizationMemberEvents)
      .values({ organizationId, memberUserId: memberId, action: "removed", fromRole: memberRole, actorId });
    if (!leaving) {
      await tx
        .update(organizationInvites)
        .set({ cancelledAt: sql`now()`, cancelledBy: actorId })
        .where(
          and(
            eq(organizationInvites.organizationId, organizationId),
            eq(organizationInvites.invitedBy, memberId),
            isNull(organizationInvites.acceptedAt),
            isNull(organizationInvites.cancelledAt)
          )
        );
    }
    await settleTeam(tx, organizationId, [memberId]);
    return "removed";
  });
}
