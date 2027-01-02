/**
 * Invitations to a team, and the one way a team begins.
 *
 * A link is `<base>/join/<token>`: 32 random bytes, base64url, stored only
 * as its sha256. It is spent once, by a login whose sign-in address is the
 * invited one, so the link by itself lets nobody in.
 *
 * Staff create a team and name its owner, who gets an invitation like
 * anyone else: the person who creates a team is not in it. That is the only
 * invitation that carries the owner role. `inviteMember` cannot write one,
 * because nobody may give a role equal to or above their own.
 *
 * Writes to one organization's invitations and roster run one at a time,
 * under its row lock, so the counts below are exact.
 */
import { randomBytes } from "node:crypto";
import { and, asc, count, desc, eq, gt, isNull, lt, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import { hashToken } from "@datatorag-mcp/auth";
import {
  organizationInvites,
  organizationMembers,
  organizations,
  users,
  type Database,
  type OrganizationRole,
  type Tx,
} from "@datatorag-mcp/db";
import {
  INVITE_DAYS,
  MAX_INVITES_PER_ADDRESS_PER_DAY,
  MAX_INVITES_PER_DAY,
  MAX_TEAM_SIZE,
  MAX_TEAMS_OWNED,
} from "./limits";
import { mayManage } from "./rank";
import { seatForNext, settleTeam } from "../billing/seats";
import { addMember, insertOrganization, lockOrganization, makeOwner, roleIn, teamName } from "./store";

const DAY_MS = 24 * 60 * 60 * 1000;
export const INVITE_TTL_MS = INVITE_DAYS * DAY_MS;
/** How long a row stays after its invitation ended. */
export const INVITE_KEPT_MS = 90 * DAY_MS;

/** The token's shape in a URL: exactly what `writeInvite` makes. */
export const INVITE_TOKEN = /^[A-Za-z0-9_-]{43}$/;

const addressSchema = z.string().trim().toLowerCase().email().max(254);

/** The address as it is stored, or null when it is not one. */
export function inviteAddress(value: unknown): string | null {
  const parsed = addressSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** The sign-in address keeps the case the provider sent. */
const signInIs = (address: string) => eq(sql`lower(${users.email})`, address);

const isOpen = and(isNull(organizationInvites.acceptedAt), isNull(organizationInvites.cancelledAt));
/** Open and not expired, by the database's clock. */
const isLive = and(isOpen, gt(organizationInvites.expiresAt, sql`now()`));

async function nameOf(tx: Tx, organizationId: string): Promise<string> {
  const [row] = await tx
    .select({ name: organizations.name })
    .from(organizations)
    .where(eq(organizations.id, organizationId));
  return row.name;
}

export type NewInvite = { id: string; token: string; expiresAt: Date };

async function writeInvite(
  tx: Tx,
  input: { organizationId: string; address: string; role: OrganizationRole; invitedBy: string }
): Promise<NewInvite> {
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + INVITE_TTL_MS);
  const [{ id }] = await tx
    .insert(organizationInvites)
    .values({
      organizationId: input.organizationId,
      email: input.address,
      role: input.role,
      tokenHash: hashToken(token),
      invitedBy: input.invitedBy,
      expiresAt,
    })
    .returning({ id: organizationInvites.id });
  return { id, token, expiresAt };
}

/** The mailbox behind an address, as far as its spelling tells: without a plus
 * tag, and at Gmail without dots and under one of its two names. For counting
 * only. An invitation goes to the address as typed, and only that one accepts
 * it. Said once, in SQL, for the rows and for the address asked about. */
const mailboxOf = (address: string | typeof organizationInvites.email) => {
  const email = typeof address === "string" ? sql`${address}::text` : address;
  const name = sql`split_part(split_part(${email}, '@', 1), '+', 1)`;
  const domain = sql`split_part(${email}, '@', 2)`;
  return sql<string>`CASE WHEN ${domain} IN ('gmail.com', 'googlemail.com')
    THEN replace(${name}, '.', '') || '@gmail.com' ELSE ${name} || '@' || ${domain} END`;
};

/** Holds the address's mailbox until the transaction ends, so that two writers
 * at once cannot both count below one of its limits, which no team's lock
 * covers. An advisory lock: there may be no row yet to lock. Taken after the
 * organization's lock where a writer takes both. */
async function holdAddress(tx: Tx, address: string): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended('organizations.address:' || (${mailboxOf(address)}), 0))`
  );
}

const inTheLastDay = gt(organizationInvites.createdAt, sql`now() - interval '24 hours'`);

/** Whether the address has had all the invitations it can get in a day, from
 * every team together and in every spelling of it. One canceled or replaced was sent all the same. */
async function invitedTooOften(tx: Tx, address: string): Promise<boolean> {
  await holdAddress(tx, address);
  const [sent] = await tx
    .select({ n: count() })
    .from(organizationInvites)
    .where(and(sql`${mailboxOf(organizationInvites.email)} = ${mailboxOf(address)}`, inTheLastDay));
  return sent.n >= MAX_INVITES_PER_ADDRESS_PER_DAY;
}

/** Whether the address is at its limit of teams, those owned and those it is
 * invited to own, `except` aside. */
async function ownsTooMany(tx: Tx, address: string, except?: string): Promise<boolean> {
  await holdAddress(tx, address);
  // Invitations first. One accepted between the two reads is then counted
  // twice; the other way around it would be counted in neither.
  const [invited] = await tx
    .select({ n: count() })
    .from(organizationInvites)
    .innerJoin(organizations, eq(organizations.id, organizationInvites.organizationId))
    .where(
      and(
        eq(organizationInvites.email, address),
        eq(organizationInvites.role, "owner"),
        isLive,
        isNull(organizations.deletedAt),
        except ? ne(organizations.id, except) : undefined
      )
    );
  const [owned] = await tx
    .select({ n: count() })
    .from(organizationMembers)
    .innerJoin(organizations, eq(organizations.id, organizationMembers.organizationId))
    .innerJoin(users, eq(users.id, organizationMembers.userId))
    .where(and(signInIs(address), eq(organizationMembers.role, "owner"), isNull(organizations.deletedAt)));
  return owned.n + invited.n >= MAX_TEAMS_OWNED;
}

export type CreateTeamResult =
  | { organizationId: string; name: string; address: string; invite: NewInvite }
  | { refused: "bad_name" | "bad_address" | "too_many_teams" | "address_limit" };

/** Makes a team and its owner's invitation. The team has nobody in it until
 * the owner accepts. Who may create one is the caller's question. */
export async function createTeam(
  db: Database,
  input: { creatorId: string; name: unknown; ownerAddress: unknown }
): Promise<CreateTeamResult> {
  const name = teamName(input.name);
  if (name === null) return { refused: "bad_name" };
  const address = inviteAddress(input.ownerAddress);
  if (address === null) return { refused: "bad_address" };
  return db.transaction(async (tx) => {
    if (await ownsTooMany(tx, address)) return { refused: "too_many_teams" as const };
    if (await invitedTooOften(tx, address)) return { refused: "address_limit" as const };
    const organizationId = await insertOrganization(tx, name, input.creatorId);
    const invite = await writeInvite(tx, { organizationId, address, role: "owner", invitedBy: input.creatorId });
    return { organizationId, name, address, invite };
  });
}

/** Asked under the organization's lock, so the answer holds until its end. */
async function hasOwner(tx: Tx, organizationId: string): Promise<boolean> {
  const [owner] = await tx
    .select({ userId: organizationMembers.userId })
    .from(organizationMembers)
    .where(and(eq(organizationMembers.organizationId, organizationId), eq(organizationMembers.role, "owner")))
    .limit(1);
  return owner !== undefined;
}

/** Names the owner again while a team has none, because nobody accepted yet or
 * because the owner's account is gone. The open owner invitation is cancelled,
 * so a link sent to a wrong address stops working, and so is any other open
 * one to the new address, which can hold one at a time. Everybody else's
 * stay. For whoever may create a team, which is the caller's question. */
export async function reinviteOwner(
  db: Database,
  input: { organizationId: string; actorId: string; ownerAddress: unknown }
): Promise<
  | { name: string; address: string; invite: NewInvite }
  | { refused: "bad_address" | "too_many_teams" | "address_limit" | "not_found" | "has_owner" }
> {
  const { organizationId, actorId } = input;
  const address = inviteAddress(input.ownerAddress);
  if (address === null) return { refused: "bad_address" };
  return db.transaction(async (tx) => {
    if (!(await lockOrganization(tx, organizationId))) return { refused: "not_found" as const };
    const ofThisTeam = eq(organizationInvites.organizationId, organizationId);
    if (await hasOwner(tx, organizationId)) return { refused: "has_owner" as const };
    if (await ownsTooMany(tx, address, organizationId)) return { refused: "too_many_teams" as const };
    if (await invitedTooOften(tx, address)) return { refused: "address_limit" as const };
    await tx
      .update(organizationInvites)
      .set({ cancelledAt: sql`now()`, cancelledBy: actorId })
      .where(
        and(ofThisTeam, isOpen, or(eq(organizationInvites.role, "owner"), eq(organizationInvites.email, address)))
      );
    const invite = await writeInvite(tx, { organizationId, address, role: "owner", invitedBy: actorId });
    return { name: await nameOf(tx, organizationId), address, invite };
  });
}

export type InviteRefusal =
  | "bad_address"
  /** The actor is not in the organization, or there is none. */
  | "not_found"
  /** The actor is a plain member. */
  | "not_allowed"
  /** An admin giving the admin role, or replacing an admin's invitation. */
  | "owner_only"
  | "already_member"
  | "team_full"
  | "too_many_invites"
  /** The address has had its share, from this team or others. */
  | "address_limit";

/** Why `actor` may not give or take back `role`, or null when they may. */
function rankRefusal(actor: OrganizationRole | null, role: OrganizationRole) {
  if (actor === null) return "not_found" as const;
  if (actor === "member") return "not_allowed" as const;
  return mayManage(actor, role) ? null : ("owner_only" as const);
}

/** Invites one address. An open invitation to it is cancelled first, so the
 * newest link is the only one that works. */
export async function inviteMember(
  db: Database,
  input: { organizationId: string; actorId: string; address: unknown; role: OrganizationRole }
): Promise<{ teamName: string; address: string; invite: NewInvite } | { refused: InviteRefusal }> {
  const { organizationId, actorId, role } = input;
  const address = inviteAddress(input.address);
  return db.transaction(async (tx) => {
    if (!(await lockOrganization(tx, organizationId))) return { refused: "not_found" as const };
    const actorRole = await roleIn(tx, organizationId, actorId);
    const refused = rankRefusal(actorRole, role);
    if (refused) return { refused };
    if (address === null) return { refused: "bad_address" as const };

    const [member] = await tx
      .select({ userId: organizationMembers.userId })
      .from(organizationMembers)
      .innerJoin(users, eq(users.id, organizationMembers.userId))
      .where(and(eq(organizationMembers.organizationId, organizationId), signInIs(address)))
      .limit(1);
    if (member) return { refused: "already_member" as const };

    const ofThisTeam = eq(organizationInvites.organizationId, organizationId);
    const [open] = await tx
      .select({ id: organizationInvites.id, role: organizationInvites.role })
      .from(organizationInvites)
      .where(and(ofThisTeam, eq(organizationInvites.email, address), isOpen))
      .limit(1);
    const replacing = open ? rankRefusal(actorRole, open.role) : null;
    if (replacing) return { refused: replacing };

    const [sent] = await tx
      .select({ n: count() })
      .from(organizationInvites)
      .where(and(ofThisTeam, inTheLastDay));
    if (sent.n >= MAX_INVITES_PER_DAY) return { refused: "too_many_invites" as const };

    const [members] = await tx
      .select({ n: count() })
      .from(organizationMembers)
      .where(eq(organizationMembers.organizationId, organizationId));
    const live = await tx
      .select({ id: organizationInvites.id })
      .from(organizationInvites)
      .where(and(ofThisTeam, isLive));
    if (members.n + live.filter((i) => i.id !== open?.id).length >= MAX_TEAM_SIZE) {
      return { refused: "team_full" as const };
    }
    // Last: it can be other teams' doing, which only somebody who could
    // otherwise invite the address should learn.
    if (await invitedTooOften(tx, address)) return { refused: "address_limit" as const };

    if (open) await markCancelled(tx, open.id, actorId);
    const invite = await writeInvite(tx, { organizationId, address, role, invitedBy: actorId });
    return { teamName: await nameOf(tx, organizationId), address, invite };
  });
}

async function markCancelled(tx: Tx, inviteId: string, actorId: string): Promise<void> {
  await tx
    .update(organizationInvites)
    .set({ cancelledAt: sql`now()`, cancelledBy: actorId })
    .where(and(eq(organizationInvites.id, inviteId), isOpen));
}

/** Cancels an open invitation, an expired one included. */
export async function cancelInvite(
  db: Database,
  input: { organizationId: string; inviteId: string; actorId: string }
): Promise<"cancelled" | "not_found" | "not_allowed" | "owner_only"> {
  const { organizationId, inviteId, actorId } = input;
  return db.transaction(async (tx) => {
    if (!(await lockOrganization(tx, organizationId))) return "not_found";
    const actorRole = await roleIn(tx, organizationId, actorId);
    // Before the invitation is looked up: a member learns nothing of it.
    const refused = rankRefusal(actorRole, "member");
    if (refused) return refused;
    const [open] = await tx
      .select({ role: organizationInvites.role })
      .from(organizationInvites)
      .where(
        and(eq(organizationInvites.id, inviteId), eq(organizationInvites.organizationId, organizationId), isOpen)
      )
      .limit(1);
    if (!open) return "not_found";
    const outranked = rankRefusal(actorRole, open.role);
    if (outranked) return outranked;
    await markCancelled(tx, inviteId, actorId);
    return "cancelled";
  });
}

export type WaitingTeam = {
  id: string;
  name: string;
  inviteId: string | null;
  address: string | null;
  expiresAt: Date | null;
};

/** Teams nobody owns yet, newest first, each with the owner invitation still
 * open. For whoever may create a team, which is the caller's question. */
export async function teamsWaitingForOwner(db: Database): Promise<WaitingTeam[]> {
  return db
    .select({
      id: organizations.id,
      name: organizations.name,
      inviteId: organizationInvites.id,
      address: organizationInvites.email,
      expiresAt: organizationInvites.expiresAt,
    })
    .from(organizations)
    .leftJoin(
      organizationInvites,
      and(eq(organizationInvites.organizationId, organizations.id), eq(organizationInvites.role, "owner"), isOpen)
    )
    .where(
      and(
        isNull(organizations.deletedAt),
        sql`NOT EXISTS (
          SELECT 1 FROM ${organizationMembers}
          WHERE ${organizationMembers.organizationId} = ${organizations.id} AND ${organizationMembers.role} = 'owner'
        )`
      )
    )
    .orderBy(desc(organizations.createdAt), asc(organizations.id));
}

export type PendingInvite = {
  id: string;
  address: string;
  role: OrganizationRole;
  /** Null when the account that sent it is gone. */
  invitedBy: string | null;
  expiresAt: Date;
};

/** The open invitations, expired ones included, oldest first. It does not
 * ask who is reading: check `roleIn` first. */
export async function pendingInvitesOf(db: Database, organizationId: string): Promise<PendingInvite[]> {
  return db
    .select({
      id: organizationInvites.id,
      address: organizationInvites.email,
      role: organizationInvites.role,
      invitedBy: users.email,
      expiresAt: organizationInvites.expiresAt,
    })
    .from(organizationInvites)
    .innerJoin(organizations, eq(organizations.id, organizationInvites.organizationId))
    .leftJoin(users, eq(users.id, organizationInvites.invitedBy))
    .where(and(eq(organizationInvites.organizationId, organizationId), isOpen, isNull(organizations.deletedAt)))
    .orderBy(asc(organizationInvites.createdAt), asc(organizationInvites.id));
}

export type InviteView = {
  teamName: string;
  address: string;
  role: OrganizationRole;
  invitedBy: string | null;
  expiresAt: Date;
  /** Whether they would get a seat; null for a team without seats. */
  seat: boolean | null;
};

/** What a link shows, or null for one that is unknown, expired, cancelled,
 * used, or for a deleted team: they all read the same. Writes nothing. */
export async function readInvite(db: Database, token: string): Promise<InviteView | null> {
  if (!INVITE_TOKEN.test(token)) return null;
  const [row] = await db
    .select({
      organizationId: organizations.id,
      teamName: organizations.name,
      address: organizationInvites.email,
      role: organizationInvites.role,
      invitedBy: users.email,
      expiresAt: organizationInvites.expiresAt,
    })
    .from(organizationInvites)
    .innerJoin(organizations, eq(organizations.id, organizationInvites.organizationId))
    .leftJoin(users, eq(users.id, organizationInvites.invitedBy))
    .where(and(eq(organizationInvites.tokenHash, hashToken(token)), isLive, isNull(organizations.deletedAt)))
    .limit(1);
  if (!row) return null;
  const { organizationId, ...invite } = row;
  return { ...invite, seat: await seatForNext(db, organizationId, invite.role) };
}

/** The team a used link let this person into, while they are still in it: so
 * opening one's own link again says so, not that it is broken. */
export async function joinedBy(db: Database, token: string, userId: string): Promise<{ teamName: string } | null> {
  if (!INVITE_TOKEN.test(token)) return null;
  const [row] = await db
    .select({ teamName: organizations.name })
    .from(organizationInvites)
    .innerJoin(organizations, eq(organizations.id, organizationInvites.organizationId))
    .innerJoin(
      organizationMembers,
      and(
        eq(organizationMembers.organizationId, organizationInvites.organizationId),
        eq(organizationMembers.userId, organizationInvites.acceptedBy)
      )
    )
    .where(
      and(
        eq(organizationInvites.tokenHash, hashToken(token)),
        eq(organizationInvites.acceptedBy, userId),
        isNull(organizations.deletedAt)
      )
    )
    .limit(1);
  return row ?? null;
}

/** Joins the team, once. The login's address is one its provider verified:
 * sign-in refuses any other. */
export async function acceptInvite(
  db: Database,
  input: { token: string; userId: string }
): Promise<
  /** `joined` is false for somebody who was in the team already. */
  { organizationId: string; role: OrganizationRole; joined: boolean } | { refused: "gone" | "other_address" }
> {
  const { token, userId } = input;
  if (!INVITE_TOKEN.test(token)) return { refused: "gone" };
  const isThis = eq(organizationInvites.tokenHash, hashToken(token));
  return db.transaction(async (tx) => {
    const [found] = await tx
      .select({ organizationId: organizationInvites.organizationId })
      .from(organizationInvites)
      .where(isThis)
      .limit(1);
    // The organization before the invitation, the order every other writer
    // takes, so a cancel and an accept cannot wait on each other.
    if (!found || !(await lockOrganization(tx, found.organizationId))) return { refused: "gone" as const };
    const [invite] = await tx.select().from(organizationInvites).where(and(isThis, isLive)).limit(1);
    if (!invite) return { refused: "gone" as const };
    const [login] = await tx
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.id, userId), signInIs(invite.email)))
      .limit(1);
    if (!login) return { refused: "other_address" as const };
    // No owner invitation is open once there is an owner. No database rule
    // says so, so it is asked here before one could make a second.
    if (invite.role === "owner" && (await hasOwner(tx, invite.organizationId))) return { refused: "gone" as const };

    await tx
      .update(organizationInvites)
      .set({ acceptedAt: sql`now()`, acceptedBy: userId })
      .where(eq(organizationInvites.id, invite.id));
    const { organizationId, role, invitedBy } = invite;
    const added = await addMember(tx, { organizationId, userId, role, invitedBy, actorId: userId });
    // Somebody already in the team keeps their role, unless they were named
    // its owner.
    if (!added && role === "owner") await makeOwner(tx, { organizationId, userId, actorId: userId });
    await settleTeam(tx, organizationId);
    return { organizationId, role, joined: added };
  });
}

/** Deletes the rows of invitations that ended long enough ago: an address
 * nobody signed in with is not kept for longer than that. */
export async function sweepInvites(db: Database, now = new Date()): Promise<number> {
  const ended = sql`coalesce(${organizationInvites.acceptedAt}, ${organizationInvites.cancelledAt}, ${organizationInvites.expiresAt})`;
  const rows = await db
    .delete(organizationInvites)
    .where(lt(ended, sql`${new Date(now.getTime() - INVITE_KEPT_MS).toISOString()}::timestamptz`))
    .returning({ id: organizationInvites.id });
  return rows.length;
}
