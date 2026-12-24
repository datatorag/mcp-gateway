import { dropLinksForUser } from "./file-download";
import { eq, and, ne, or, isNotNull, sql, desc, gte } from "drizzle-orm";
import type { Database } from "@datatorag-mcp/db";
import { connectedAccounts, serviceConnections, usageEvents, users } from "@datatorag-mcp/db";
import { randomUUID } from "node:crypto";
import { attemptAtlassianRevokeUpstream, LOCKED_TOKEN_TIMEOUT_MS, revokeUpstream } from "./service-token";
import type { AtlassianRevokeOutcome } from "./connectors/atlassian/tokens";
import { trackAccountDisconnected, type DisconnectedConnection, type DisconnectTrigger } from "./track";
import { getPosthog } from "../lib/posthog-server";
import { sealedColumns } from "./token-crypto";
import { accountsInConnectOrder, personalAccountsOf, personalConnectionsOf } from "./access/space";
import { grantedServiceCount, scopeDelta } from "./scope-grant";
import { refreshClearedFields } from "./refresh-failure";
import { getConnectableService } from "@/app/dashboard/connections/service-registry";

/**
 * List all connected accounts for a user, joined with service connection
 * metadata, in connect order (`accountsInConnectOrder`). Every surface that
 * shows a login's accounts reads this, so they all show one order.
 */
export async function listConnectedAccounts(db: Database, userId: string) {
  return db
    .select({
      id: connectedAccounts.id,
      connectorType: connectedAccounts.connectorType,
      accountEmail: connectedAccounts.accountEmail,
      label: connectedAccounts.label,
      externalAccountId: connectedAccounts.externalAccountId,
      isDefault: connectedAccounts.isDefault,
      createdAt: connectedAccounts.createdAt,
      scopes: serviceConnections.scopes,
      connectedAt: serviceConnections.connectedAt,
      serviceConnectionId: connectedAccounts.serviceConnectionId,
      // SCRUM-190: reason codes and a count, never a token.
      lastRefreshError: serviceConnections.lastRefreshError,
      refreshPermanentFailures: serviceConnections.refreshPermanentFailures,
    })
    .from(connectedAccounts)
    .innerJoin(
      serviceConnections,
      eq(connectedAccounts.serviceConnectionId, serviceConnections.id)
    )
    .where(personalAccountsOf(userId))
    .orderBy(...accountsInConnectOrder);
}

/** What identifies one grant beyond its email, where one login can hold
 * several (SCRUM-366): a Notion workspace id, and its name as the label.
 * Absent for Google and Atlassian, whose rows keep a null external id. */
export type AccountIdentity = {
  externalAccountId?: string | null;
  label?: string | null;
};

/** An email address reduced to its first character and its domain:
 * `jane.doe@example.com` is `j•••@example.com`. Anything that is not an
 * address comes back fully masked, never as it was. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf("@");
  if (at < 1 || at === email.length - 1) return "•••";
  return `${email[0]}•••${email.slice(at)}`;
}

/** The rows that are one provider account: the unique key's connector,
 * email, and external id with IS NOT DISTINCT FROM. */
function sameProviderAccount(connectorType: string, accountEmail: string, externalAccountId: string | null) {
  return and(
    eq(connectedAccounts.connectorType, connectorType),
    eq(connectedAccounts.accountEmail, accountEmail),
    sql`${connectedAccounts.externalAccountId} IS NOT DISTINCT FROM ${externalAccountId}`
  );
}

/** What a disconnect says when it left the provider's grant in place
 * because another user holds the account (SCRUM-180). */
export function keptForOthersNote(service: string): string {
  const name = getConnectableService(service)?.name ?? service;
  return `Disconnected here. Another DataToRAG user still holds this account, so its ${name} access was not revoked.`;
}

/** Whether this provider account is held anywhere other than `userId`'s own
 * personal space (SCRUM-180): by another user, whatever the row's
 * organization_id, or by `userId` on a row with organization_id set. A
 * personal disconnect then leaves the provider's grant alone: those rows'
 * tokens can be one grant with the rows being removed, and revoking it would
 * break their calls while every one of them still looked connected.
 *
 * Counts every row of the account except the caller's personal-space rows
 * (`user_id <> userId OR organization_id IS NOT NULL`). */
export async function heldByAnotherUser(
  db: Database,
  userId: string,
  connectorType: string,
  accountEmail: string,
  externalAccountId: string | null
): Promise<boolean> {
  return providerAccountHeld(db, connectorType, accountEmail, externalAccountId, userId);
}

/** Whether any row holds this provider account. With `exceptPersonalOf`,
 * that user's personal-space rows are left out, which is
 * `heldByAnotherUser`; without it every row counts, that user's included. */
async function providerAccountHeld(
  db: Database | Tx,
  connectorType: string,
  accountEmail: string,
  externalAccountId: string | null,
  exceptPersonalOf?: string
): Promise<boolean> {
  const [holder] = await db
    .select({ id: connectedAccounts.id })
    .from(connectedAccounts)
    .where(
      and(
        sameProviderAccount(connectorType, accountEmail, externalAccountId),
        exceptPersonalOf === undefined
          ? undefined
          : or(ne(connectedAccounts.userId, exceptPersonalOf), isNotNull(connectedAccounts.organizationId))
      )
    )
    .limit(1);
  return holder !== undefined;
}

/**
 * Whether the account being connected is already held by ANOTHER DataToRAG
 * user, and not by this one (SCRUM-363).
 *
 * The match is the unique key's: connector, email, and the external id with
 * IS NOT DISTINCT FROM, so a second Notion workspace under one email is a
 * different account and a Google or Atlassian row matches on email alone. A
 * reconnect of an account this user already holds is never a duplicate.
 *
 * Returns only the other user's sign-in email, MASKED here, so the unmasked
 * address and the other user's id never leave this function. When several
 * other users hold it, the most recently connected is named, and of two
 * connected at the same instant the one with the lower row id.
 */
export async function connectedElsewhere(
  db: Database,
  userId: string,
  connectorType: string,
  accountEmail: string,
  externalAccountId: string | null
): Promise<{ otherSignIn: string } | null> {
  const sameAccount = sameProviderAccount(connectorType, accountEmail, externalAccountId);
  const [mine] = await db
    .select({ id: connectedAccounts.id })
    .from(connectedAccounts)
    .where(and(sameAccount, personalAccountsOf(userId)))
    .limit(1);
  if (mine) return null;
  // Other users only, whatever the row's organization_id.
  const [other] = await db
    .select({ email: users.email })
    .from(connectedAccounts)
    .innerJoin(users, eq(users.id, connectedAccounts.userId))
    .where(and(sameAccount, ne(connectedAccounts.userId, userId)))
    .orderBy(desc(connectedAccounts.createdAt), connectedAccounts.id)
    .limit(1);
  return other ? { otherSignIn: maskEmail(other.email) } : null;
}

type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];

/**
 * How long a writer of the default waits for the writers' lock
 * (`lockDefaultOf`) before it gives up. It bounds that one wait and no
 * other: the wait for a row has its own, longer bound below. A writer that
 * waits holds a pooled database connection, so the wait has an end: past it
 * Postgres refuses the statement (55P03, lock_not_available), the writer's
 * transaction rolls back with nothing written, and the caller gets the
 * error it gets for any failed write.
 */
export const DEFAULT_WRITER_LOCK_TIMEOUT_MS = 5_000;

/** What a writer's row wait allows beyond a refresh's provider call: the
 * refresh's own write and commit, and the writer's turn at the row. */
const ROW_WAIT_MARGIN_MS = 5_000;

/**
 * How long a writer of the default waits for a row another transaction
 * holds, once it has the writers' lock.
 *
 * The holder that matters is a token refresh. `refreshRotatingToken`
 * (service-token.ts) reads its connection row FOR UPDATE and keeps it while
 * it calls the provider, a call it gives up on at
 * `LOCKED_TOKEN_TIMEOUT_MS`. It counts on a reconnect queued behind it
 * landing: it reads the row again before it calls a grant dead. So a writer
 * waits LONGER than a refresh holds, by a margin. A shorter wait would
 * refuse a reconnect behind a slow refresh, dropping the tokens the
 * provider had just issued, and would refuse a disconnect after the
 * provider had already been told to revoke.
 *
 * Three numbers, about three different things:
 * - `LOCKED_TOKEN_TIMEOUT_MS`: how long one refresh HOLDS the row.
 * - This one: how long a writer WAITS for a row, derived from that hold so
 *   it stays above it.
 * - How long a refresh waits for the same row is its own bound,
 *   `REFRESH_LOCK_TIMEOUT_MS` (refresh-limits.ts). It says nothing about
 *   this one, and need not match it.
 *
 * What this does not bound: in one process a connection has one refresh at
 * a time, so a writer meets one hold. A refresh of the same connection in
 * another process (two overlap during a deploy) can hold the row after it,
 * each for the full hold time when the provider does not answer, and a
 * writer queued behind more than one hold can still be waiting when this
 * bound ends. It is then refused like a writer
 * that could not get the writers' lock: 55P03, its transaction rolled
 * back, nothing of its own written, and its caller gets the error it gets
 * for any failed write. And while one writer waits for a row it keeps the
 * writers' lock, so a second writer for the same login and service gives
 * up at `DEFAULT_WRITER_LOCK_TIMEOUT_MS`.
 */
export const DEFAULT_WRITER_ROW_LOCK_TIMEOUT_MS = LOCKED_TOKEN_TIMEOUT_MS + ROW_WAIT_MARGIN_MS;

/**
 * One writer of `is_default` at a time for a login, space, and service.
 *
 * Every write of the flag (a connect, a set-default, a promotion after a
 * disconnect) reads the accounts and then writes one of them, and two of
 * those interleaved each wrote a default: two connects at once both saw no
 * account and both inserted a default. A removal of the default row, alone
 * or with its whole service, is a writer too: a connect that read the old
 * accounts must not commit after they are gone. Each writer takes this lock
 * first, inside its transaction, so its read and its write are one step to
 * every other writer. An advisory lock, because there may be no row yet to lock,
 * and a transaction-scoped one, so it holds on a pooled connection. It is
 * released when the transaction ends, and a statement that waited for it
 * sees what the holder committed.
 *
 * It also sets how long the writer waits, for this transaction only: for
 * this lock no longer than `DEFAULT_WRITER_LOCK_TIMEOUT_MS`, and for each
 * lock it waits for afterward (a row a token refresh holds) no longer than
 * `DEFAULT_WRITER_ROW_LOCK_TIMEOUT_MS`.
 *
 * The space is the row's organization_id, null for the personal space.
 */
export async function lockDefaultOf(
  tx: Tx,
  userId: string,
  connectorType: string,
  organizationId: string | null = null
): Promise<void> {
  // The bound on the wait for the writers' lock, set before the wait.
  await tx.execute(sql`SELECT set_config('lock_timeout', ${String(DEFAULT_WRITER_LOCK_TIMEOUT_MS)}, true)`);
  const key = `connected_accounts.is_default:${userId}:${organizationId ?? ""}:${connectorType}`;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
  // The lock is held. From here to the end of the transaction the writer
  // waits on rows, which a refresh can hold for longer than that.
  await tx.execute(sql`SELECT set_config('lock_timeout', ${String(DEFAULT_WRITER_ROW_LOCK_TIMEOUT_MS)}, true)`);
}

/**
 * Makes `accountId` the one default of its service: the flag is cleared on
 * every other row FIRST and only then set, in two statements. The order is
 * the point. At no moment do two rows of one login and service carry the
 * flag, not even inside one statement, which is what a unique index on the
 * flag checks row by row; a single UPDATE that flipped both would pass or
 * fail by the order it happened to visit the rows in.
 *
 * Nothing is written when the account is not this login's for this
 * service (removed since the caller read it), so the flag is never cleared
 * with nowhere to go. The caller holds `lockDefaultOf`.
 */
async function markOnlyDefault(tx: Tx, userId: string, connectorType: string, accountId: string): Promise<void> {
  const ofService = and(personalAccountsOf(userId), eq(connectedAccounts.connectorType, connectorType));
  const [target] = await tx
    .select({ id: connectedAccounts.id })
    .from(connectedAccounts)
    .where(and(ofService, eq(connectedAccounts.id, accountId)))
    .limit(1);
  if (!target) return;
  await tx
    .update(connectedAccounts)
    .set({ isDefault: false })
    .where(and(ofService, eq(connectedAccounts.isDefault, true), ne(connectedAccounts.id, accountId)));
  await tx
    .update(connectedAccounts)
    .set({ isDefault: true })
    .where(and(ofService, eq(connectedAccounts.id, accountId), eq(connectedAccounts.isDefault, false)));
}

/** Whether exactly the row `id` carries the flag among `accounts`. */
function onlyDefaultIs(accounts: ReadonlyArray<{ id: string; isDefault: boolean }>, id: string): boolean {
  return accounts.every((a) => a.isDefault === (a.id === id));
}

/**
 * Upsert a service account after OAuth callback.
 * Re-auth: updates existing tokens. New account: inserts both rows.
 *
 * The existing row is matched on (user, connector, email, external id) with
 * IS NOT DISTINCT FROM on the external id, the same NULLS NOT DISTINCT the
 * unique key uses: a null matches a null, so Google and Atlassian find their
 * row exactly as before, and a second Notion workspace under the same email
 * is a new row rather than an overwrite of the first one's tokens.
 *
 * One transaction under `lockDefaultOf`, taken before the first read: two
 * connects at once for one login and service run one after the other, so
 * two first connects end with one default, and the same account connected
 * twice at once is one insert and one update, never a second insert.
 */
export async function upsertServiceAccount(
  db: Database,
  userId: string,
  connectorType: string,
  accountEmail: string,
  tokens: {
    access_token: string;
    refresh_token?: string;
    scope?: string;
  },
  defaultScopes: string | null,
  expiresAt: Date | null,
  identity: AccountIdentity = {}
): Promise<void> {
  await db.transaction(async (tx) => {
    await lockDefaultOf(tx, userId, connectorType);
    await upsertLocked(tx, userId, connectorType, accountEmail, tokens, defaultScopes, expiresAt, identity);
  });
}

/** `upsertServiceAccount`'s reads and writes, inside its transaction. */
async function upsertLocked(
  tx: Tx,
  userId: string,
  connectorType: string,
  accountEmail: string,
  tokens: Parameters<typeof upsertServiceAccount>[4],
  defaultScopes: string | null,
  expiresAt: Date | null,
  identity: AccountIdentity
): Promise<void> {
  const externalAccountId = identity.externalAccountId ?? null;
  const [existing] = await tx
    .select({
      id: connectedAccounts.id,
      serviceConnectionId: connectedAccounts.serviceConnectionId,
    })
    .from(connectedAccounts)
    .where(
      and(
        personalAccountsOf(userId),
        eq(connectedAccounts.connectorType, connectorType),
        eq(connectedAccounts.accountEmail, accountEmail),
        sql`${connectedAccounts.externalAccountId} IS NOT DISTINCT FROM ${externalAccountId}`
      )
    )
    .limit(1);

  if (existing) {
    // A workspace can be renamed between connects; its label follows, so the
    // name `account` accepts is the current one. Nothing else about the row
    // moves, and no other row is touched.
    if (identity.label !== undefined) {
      await tx
        .update(connectedAccounts)
        .set({ label: identity.label })
        .where(eq(connectedAccounts.id, existing.id));
    }
    // An answer with no refresh token leaves the stored one (undefined is
    // not written), unless the provider has refused it: a dead token kept
    // here would be the one a disconnect asks the provider to revoke.
    const [held] = await tx
      .select({ refusals: serviceConnections.refreshPermanentFailures })
      .from(serviceConnections)
      .where(eq(serviceConnections.id, existing.serviceConnectionId));
    const kept = held?.refusals ? null : undefined;
    const plain = { accessToken: tokens.access_token, refreshToken: tokens.refresh_token ?? kept };
    await tx
      .update(serviceConnections)
      .set({
        // Sealed, bound to this row (SCRUM-442). The tokens are stored
        // sealed only: the plain columns are never written (SCRUM-505).
        ...sealedColumns("service_connections", { userId, rowId: existing.serviceConnectionId }, plain),
        scopes: tokens.scope ?? defaultScopes,
        tokenExpiresAt: expiresAt,
        updatedAt: new Date(),
        // New tokens are a new grant: whatever the old one's refreshes said
        // no longer applies (SCRUM-190).
        ...refreshClearedFields(),
      })
      .where(eq(serviceConnections.id, existing.serviceConnectionId));
  } else {
    // The id is made here, not by the database, because the seal is bound
    // to it (SCRUM-442).
    const newConn = { id: randomUUID() };
    const plain = { accessToken: tokens.access_token, refreshToken: tokens.refresh_token ?? null };
    await tx.insert(serviceConnections).values({
      id: newConn.id,
      userId,
      service: connectorType,
      ...sealedColumns("service_connections", { userId, rowId: newConn.id }, plain),
      scopes: tokens.scope ?? defaultScopes,
      tokenExpiresAt: expiresAt,
    });

    const [hasExisting] = await tx
      .select({ id: connectedAccounts.id })
      .from(connectedAccounts)
      .where(
        and(
          personalAccountsOf(userId),
          eq(connectedAccounts.connectorType, connectorType)
        )
      )
      .limit(1);

    await tx.insert(connectedAccounts).values({
      userId,
      connectorType,
      accountEmail,
      externalAccountId,
      label: identity.label ?? null,
      serviceConnectionId: newConn.id,
      isDefault: !hasExisting,
    });
  }

  // SCRUM-145: a connect or re-grant must never leave the default pointing at
  // a grant that can serve nothing while a usable one exists. Runs on both
  // branches because a re-grant of an existing row changes scores too.
  await settleDefault(tx, userId, connectorType);
}

/**
 * The SCRUM-145 rule, in one place: a default account whose grant covers at
 * least ONE service is somebody's possible choice and is never touched; a
 * default whose grant covers NOTHING (identity-only consent) is not a choice
 * anyone made — it is the first-connect accident — and it yields to the
 * account with the widest grant the moment one exists.
 *
 * Why this and not "newest wins": a user with a genuine multi-account setup
 * may have deliberately made a narrow account their default, and clobbering
 * that on every connect is its own bug. Why move the flag rather than make
 * the resolver scope-aware per call: the account a call runs as must be
 * predictable, and a resolver that switches accounts depending on which scope
 * a tool needs would silently WRITE from an account the user never picked —
 * the SCRUM-120 hazard, worse than the refusal it avoids.
 *
 * Tie-breaks by most recent grant activity: when several accounts could serve,
 * the one the user just acted on is the one they mean. Fail-open by
 * construction — legacy null-scope rows and non-Google connectors score as
 * fully usable (see `grantedServiceCount`), so this can never demote a
 * connection it cannot read.
 */
export async function ensureUsableDefault(
  db: Database,
  userId: string,
  connectorType: string
): Promise<void> {
  await db.transaction(async (tx) => {
    await lockDefaultOf(tx, userId, connectorType);
    await settleDefault(tx, userId, connectorType);
  });
}

/**
 * `ensureUsableDefault`, for a caller that holds `lockDefaultOf`. It also
 * ends with one default whatever it found: of several rows marked default
 * the one a call runs as is kept (the first in connect order, the order
 * `defaultConnection` in service-token.ts takes it by) and the flag is
 * cleared on the rest.
 */
async function settleDefault(tx: Tx, userId: string, connectorType: string): Promise<void> {
  const accounts = await tx
    .select({
      id: connectedAccounts.id,
      isDefault: connectedAccounts.isDefault,
      scopes: serviceConnections.scopes,
      grantChangedAt: serviceConnections.updatedAt,
    })
    .from(connectedAccounts)
    .innerJoin(
      serviceConnections,
      eq(connectedAccounts.serviceConnectionId, serviceConnections.id)
    )
    .where(
      and(
        personalAccountsOf(userId),
        eq(connectedAccounts.connectorType, connectorType)
      )
    )
    .orderBy(...accountsInConnectOrder);
  if (accounts.length === 0) return;

  const score = (scopes: string | null) =>
    grantedServiceCount(connectorType, scopes);

  const current = accounts.find((a) => a.isDefault);

  // Widest grant, then the most recent grant activity, then the lower id, so
  // two equal candidates are never told apart by the order they were read in.
  const best = [...accounts].sort(
    (a, b) =>
      score(b.scopes) - score(a.scopes) ||
      b.grantChangedAt.getTime() - a.grantChangedAt.getTime() ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  )[0];

  // A usable default stays. An unusable default only moves when moving gains
  // something; two identity-only accounts stay as they are. A MISSING default
  // (defensive: should not happen) is repaired with the best candidate
  // either way.
  const keep =
    current && (score(current.scopes) > 0 || best.id === current.id || score(best.scopes) === 0);
  const target = keep ? current : best;
  if (onlyDefaultIs(accounts, target.id)) return;

  await markOnlyDefault(tx, userId, connectorType, target.id);
}

/**
 * Emails of this user's connected accounts whose stored grant covers `scope`,
 * excluding the one a failed call just ran as. This is what turns a scope
 * refusal from a dead end into a next step (SCRUM-145): the error can name
 * the account that CAN serve the call. Legacy rows with no stored scopes are
 * left out — fail-open never blocks on them, but advertising an account as
 * holding a scope needs positive knowledge.
 */
export async function accountsGrantingScope(
  db: Database,
  userId: string,
  connectorType: string,
  scope: string,
  excludeEmail?: string | null
): Promise<string[]> {
  const rows = await db
    .select({
      accountEmail: connectedAccounts.accountEmail,
      scopes: serviceConnections.scopes,
    })
    .from(connectedAccounts)
    .innerJoin(
      serviceConnections,
      eq(connectedAccounts.serviceConnectionId, serviceConnections.id)
    )
    .where(
      and(
        personalAccountsOf(userId),
        eq(connectedAccounts.connectorType, connectorType)
      )
    );
  return rows
    .filter((r) => r.accountEmail !== excludeEmail && r.scopes != null)
    .filter(
      (r) =>
        !scopeDelta(connectorType, r.scopes).missing.some(
          (m) => m.scope === scope
        )
    )
    .map((r) => r.accountEmail)
    .sort();
}

/**
 * When a default account is deleted, promote the best remaining account for
 * the same (user_id, connector_type): the most usable grant first, and among
 * equally usable ones the oldest (the original behavior), then the lower id.
 * Plain oldest-first would hand the default to an identity-only account
 * while a fully-granted one sits beside it, recreating the SCRUM-145 state
 * on the disconnect path.
 */
export async function promoteNextDefault(
  db: Database,
  userId: string,
  connectorType: string
): Promise<void> {
  await db.transaction(async (tx) => {
    await lockDefaultOf(tx, userId, connectorType);
    await promoteLocked(tx, userId, connectorType);
  });
}

/** `promoteNextDefault`, for a caller that holds `lockDefaultOf`. An account
 * already marked default stands (a set-default that got the lock first), so
 * a promotion never adds a second one. */
async function promoteLocked(tx: Tx, userId: string, connectorType: string): Promise<void> {
  const candidates = await tx
    .select({
      id: connectedAccounts.id,
      isDefault: connectedAccounts.isDefault,
      scopes: serviceConnections.scopes,
    })
    .from(connectedAccounts)
    .innerJoin(
      serviceConnections,
      eq(connectedAccounts.serviceConnectionId, serviceConnections.id)
    )
    .where(
      and(
        personalAccountsOf(userId),
        eq(connectedAccounts.connectorType, connectorType)
      )
    )
    .orderBy(...accountsInConnectOrder);
  if (candidates.length === 0) return;

  // Read in connect order and sorted by grant alone: the sort is stable, so
  // equally usable accounts stay oldest first, then lower id.
  const next =
    candidates.find((c) => c.isDefault) ??
    [...candidates].sort(
      (a, b) =>
        grantedServiceCount(connectorType, b.scopes) -
        grantedServiceCount(connectorType, a.scopes)
    )[0];
  if (onlyDefaultIs(candidates, next.id)) return;

  await markOnlyDefault(tx, userId, connectorType, next.id);
}

/**
 * Set a specific account as the default for its connector type, under
 * `lockDefaultOf`: the previous default is unset first, then this one set
 * (`markOnlyDefault`). Two requests at once run one after the other and the
 * later one wins. An account that is no longer there changes nothing.
 */
export async function setDefaultAccount(
  db: Database,
  userId: string,
  connectorType: string,
  accountId: string
): Promise<void> {
  await db.transaction(async (tx) => {
    await lockDefaultOf(tx, userId, connectorType);
    await markOnlyDefault(tx, userId, connectorType, accountId);
  });
}

/**
 * Disconnect a specific account: delete connected_accounts row
 * and its associated service_connections row.
 * If the deleted account was the default, promotes the next one.
 * Runs in a transaction.
 *
 * The provider is told about the connection as it was read, before the
 * rows go, and again once they are gone if the row that was removed held a
 * different token pair and nobody holds the account by then
 * (`settleDisconnect`).
 */
export async function disconnectAccount(
  db: Database,
  userId: string,
  accountId: string,
  trigger: DisconnectTrigger
): Promise<{ note?: string }> {
  const [account] = await db
    .select({
      id: connectedAccounts.id,
      serviceConnectionId: connectedAccounts.serviceConnectionId,
      connectorType: connectedAccounts.connectorType,
      accountEmail: connectedAccounts.accountEmail,
      externalAccountId: connectedAccounts.externalAccountId,
      createdAt: connectedAccounts.createdAt,
    })
    .from(connectedAccounts)
    .where(
      and(
        eq(connectedAccounts.id, accountId),
        personalAccountsOf(userId)
      )
    )
    .limit(1);

  if (!account) return {};
  const service = account.connectorType;

  // A download link reads with this user's connection when it is used; one
  // made before a disconnect does not outlive it (SCRUM-420).
  dropLinksForUser(userId);

  // Sealed, and handed on unopened: only revokeUpstream opens them (and,
  // for Atlassian, the revoke attempt beside it in service-token.ts).
  const [stored] = await db
    .select({
      accessTokenSealed: serviceConnections.accessTokenSealed,
      refreshTokenSealed: serviceConnections.refreshTokenSealed,
      scopes: serviceConnections.scopes,
    })
    .from(serviceConnections)
    .where(eq(serviceConnections.id, account.serviceConnectionId))
    .limit(1);
  const conn: RemovedConnection = {
    id: account.serviceConnectionId,
    sealed: stored ?? null,
    scopes: stored?.scopes ?? null,
    connectedAt: account.createdAt,
    accountEmail: account.accountEmail,
    externalAccountId: account.externalAccountId,
  };
  // Tell the provider before forgetting locally: deleting only our rows
  // leaves the grant live upstream, where a previously leaked refresh token
  // would keep working. A provider that is slow or refuses never blocks the
  // disconnect. Revoking the refresh token (when present) kills the whole
  // grant including derived access tokens. Not when another user holds the
  // same account (SCRUM-180): only our rows go.
  const told = [await tellProvider(db, userId, service, trigger, conn)];

  const removed = await db.transaction(async (tx) => {
    await lockDefaultOf(tx, userId, service);

    // Delete connected_accounts row
    const [gone] = await tx
      .delete(connectedAccounts)
      .where(eq(connectedAccounts.id, account.id))
      .returning({ isDefault: connectedAccounts.isDefault });

    // Delete the orphaned service_connections row. It returns the sealed
    // pair it held as it went, which a refresh this waited behind may have
    // replaced since the read above.
    const connections = await tx
      .delete(serviceConnections)
      .where(eq(serviceConnections.id, account.serviceConnectionId))
      .returning({
        accessTokenSealed: serviceConnections.accessTokenSealed,
        refreshTokenSealed: serviceConnections.refreshTokenSealed,
      });

    // Promote the next default with the removal, under the one lock, so no
    // other writer sees the service between the two. The flag is read as
    // the row went: a set-default that landed after this function first
    // read the account is seen.
    if (gone?.isDefault) await promoteLocked(tx, userId, service);
    return connections.map((sealed): RemovedConnection => ({ ...conn, sealed }));
  });
  const keptForOthers = await settleDisconnect(db, userId, service, trigger, told, removed);
  return keptForOthers ? { note: keptForOthersNote(service) } : {};
}

/**
 * Disconnect every account for one service.
 *
 * Extracted so the settings route and the agent's own disconnect tool run the
 * SAME code. Two copies of "revoke upstream, then delete both tables" would
 * each get their own passing test and drift invisibly between them, which is
 * tests concealing duplication rather than catching it.
 *
 * SCOPED BY THE SESSION USER, and the service is the only thing the caller
 * chooses. Deliberately not an account id: an id is a global handle that could
 * name somebody else's row, and this is reachable by a model.
 *
 * EVERY ACCOUNT THE SERVICE HAS WHEN THE ROWS ARE REMOVED. The removal is
 * one transaction under `lockDefaultOf`, like every other writer of the
 * default, so it never interleaves with a connect. A connect that committed
 * just before it is removed with the rest, and the service ends with no
 * account; a connect that comes just after finds none and is the service's
 * first account, the default. Without the lock, a connect that had read the
 * old accounts, and so written its own as not the default, could commit
 * after the old ones were removed: one account, and no default.
 *
 * The provider is told, and the events are sent, outside that transaction:
 * the lock is never held across a call to a provider. It is told first
 * about the connections read at the start. The rows removed can differ from
 * those: a connect can commit after the read, and a refresh the removal
 * waited behind can have written a new token pair. So the removal returns
 * what it removed, and once it has committed the provider is told about
 * every connection the first pass did not cover, unless someone holds its
 * account by then (`settleDisconnect`).
 */
export async function disconnectService(
  db: Database,
  userId: string,
  service: string,
  trigger: DisconnectTrigger
): Promise<{ disconnected: number; note?: string }> {
  // Sealed, and handed on unopened: only revokeUpstream opens them. The
  // account's identity rides along for the other-holder check; a legacy row
  // with no account has none, and is revoked as before.
  const rows = await db
    .select({
      id: serviceConnections.id,
      accessTokenSealed: serviceConnections.accessTokenSealed,
      refreshTokenSealed: serviceConnections.refreshTokenSealed,
      scopes: serviceConnections.scopes,
      connectedAt: serviceConnections.connectedAt,
      accountEmail: connectedAccounts.accountEmail,
      externalAccountId: connectedAccounts.externalAccountId,
      accountCreatedAt: connectedAccounts.createdAt,
    })
    .from(serviceConnections)
    .leftJoin(connectedAccounts, eq(connectedAccounts.serviceConnectionId, serviceConnections.id))
    .where(
      and(personalConnectionsOf(userId), eq(serviceConnections.service, service))
    );
  dropLinksForUser(userId);
  // Tell the provider before forgetting locally, unless another user holds
  // the same account (SCRUM-180). Never blocks the delete: a provider that is
  // down must not leave the user unable to disconnect.
  const told = await Promise.all(
    rows.map((row) =>
      tellProvider(db, userId, service, trigger, {
        id: row.id,
        sealed: row,
        scopes: row.scopes,
        connectedAt: row.accountCreatedAt ?? row.connectedAt,
        accountEmail: row.accountEmail,
        externalAccountId: row.externalAccountId,
      })
    )
  );

  const removed = await db.transaction(async (tx) => {
    await lockDefaultOf(tx, userId, service);
    // Each removal returns what it removed: the account's identity with its
    // connection id, and the connection with the sealed pair it held as it
    // went, never a plain token.
    const accounts = await tx
      .delete(connectedAccounts)
      .where(
        and(
          personalAccountsOf(userId),
          eq(connectedAccounts.connectorType, service)
        )
      )
      .returning({
        serviceConnectionId: connectedAccounts.serviceConnectionId,
        accountEmail: connectedAccounts.accountEmail,
        externalAccountId: connectedAccounts.externalAccountId,
        createdAt: connectedAccounts.createdAt,
      });
    const connections = await tx
      .delete(serviceConnections)
      .where(
        and(personalConnectionsOf(userId), eq(serviceConnections.service, service))
      )
      .returning({
        id: serviceConnections.id,
        accessTokenSealed: serviceConnections.accessTokenSealed,
        refreshTokenSealed: serviceConnections.refreshTokenSealed,
        scopes: serviceConnections.scopes,
        connectedAt: serviceConnections.connectedAt,
      });
    return { accounts, connections };
  });
  const accountOf = new Map(removed.accounts.map((a) => [a.serviceConnectionId, a]));
  const keptForOthers = await settleDisconnect(
    db,
    userId,
    service,
    trigger,
    told,
    removed.connections.map((c): RemovedConnection => {
      // A legacy connection has no account row, as in the read above.
      const account = accountOf.get(c.id);
      return {
        id: c.id,
        sealed: c,
        scopes: c.scopes,
        connectedAt: account?.createdAt ?? c.connectedAt,
        accountEmail: account?.accountEmail ?? null,
        externalAccountId: account?.externalAccountId ?? null,
      };
    })
  );
  return { disconnected: removed.accounts.length, ...(keptForOthers ? { note: keptForOthersNote(service) } : {}) };
}

/** The sealed token pair of a connection, as `revokeUpstream` takes it. */
type SealedPair = Parameters<typeof revokeUpstream>[1];

/** One connection a disconnect removes, as its revoke and its event need
 * it: read before the removal, or returned by it. */
type RemovedConnection = {
  /** The service_connections id. */
  id: string;
  /** Sealed, never opened here. Null when there was no row to read. */
  sealed: SealedPair | null;
  scopes: string | null;
  /** When the account was connected, or the connection for a legacy row. */
  connectedAt: Date | null;
  /** Null for a legacy connection with no connected_accounts row. */
  accountEmail: string | null;
  externalAccountId: string | null;
};

/** What the provider was asked about one connection. */
type ProviderTold = Pick<DisconnectedConnection, "revokeSkippedShared" | "atlassianRevokeOutcome">;

/** Who holds a connection's provider account, the rows a disconnect is
 * removing aside: a row outside the disconnecting user's personal space
 * (`heldByAnotherUser`), that user's own personal space again (a connect
 * that committed after the removal), or no row at all. */
type Holder = "another_user" | "caller" | "nobody";

/** One connection, who held its account when the provider was last to be
 * asked, what the provider was asked about it, and its event, started and
 * not yet sent. */
type ToldConnection = {
  conn: RemovedConnection;
  holder: Holder;
  revoked: ProviderTold;
  report: (revoked: ProviderTold) => Promise<void>;
};

/**
 * Who holds one connection's provider account, the one place a disconnect
 * asks. A legacy connection has no account to ask about: nobody.
 *
 * Before the removal the disconnecting user's own personal rows are the
 * ones about to go, so only another holder counts (`heldByAnotherUser`).
 *
 * After the removal every row counts, that user's included: a row of
 * theirs is a new connection of the same account, and a revoke could end
 * the grant it uses. The same user's connect is a writer of the default,
 * and waits behind the removal for the writers' lock. So the question is
 * asked under that lock, in a transaction of its own that ends before any
 * provider is called: a connect that was waiting when the removal
 * committed has committed by the time this reads.
 */
async function holderOf(
  db: Database,
  userId: string,
  service: string,
  conn: RemovedConnection,
  when: "before_removal" | "after_removal"
): Promise<Holder> {
  const { accountEmail, externalAccountId } = conn;
  if (typeof accountEmail !== "string") return "nobody";
  if (when === "before_removal") {
    return (await heldByAnotherUser(db, userId, service, accountEmail, externalAccountId)) ? "another_user" : "nobody";
  }
  return db.transaction(async (tx): Promise<Holder> => {
    await lockDefaultOf(tx, userId, service);
    if (await providerAccountHeld(tx, service, accountEmail, externalAccountId, userId)) return "another_user";
    return (await providerAccountHeld(tx, service, accountEmail, externalAccountId)) ? "caller" : "nobody";
  });
}

/**
 * Tells the provider to drop one connection's grant: the one place a
 * disconnect does it, for a connection read before the removal and for one
 * the removal returned.
 *
 * Not when another user holds the same account (`shared`, from `holderOf`).
 * The sealed pair is handed on unopened. Throws only if `revokeUpstream`
 * does, which it is written never to do.
 */
async function revokeRemovedConnection(
  userId: string,
  service: string,
  conn: RemovedConnection,
  shared: boolean
): Promise<ProviderTold> {
  const row = { userId, rowId: conn.id };
  if (conn.sealed && !shared) await revokeUpstream(service, conn.sealed, row);
  const atlassianRevokeOutcome = await atlassianRevokeAttempt(service, shared, conn.sealed, row);
  return { revokeSkippedShared: shared, atlassianRevokeOutcome };
}

/** The first pass of a disconnect, before the rows go: start one
 * connection's event and tell the provider about it. The event's usage
 * read starts beside the request, so the response waits on the slower of
 * the two and not on both; it is sent once the rows are gone. */
async function tellProvider(
  db: Database,
  userId: string,
  service: string,
  trigger: DisconnectTrigger,
  conn: RemovedConnection
): Promise<ToldConnection> {
  const report = startDisconnectReport(db, userId, trigger, service, conn);
  const holder = await holderOf(db, userId, service, conn, "before_removal");
  return { conn, holder, report, revoked: await revokeRemovedConnection(userId, service, conn, holder === "another_user") };
}

/** Whether the removed row held the pair that was read. Compared as sealed
 * text, unopened: a row nobody wrote keeps its text, and every write of a
 * token seals it again, which changes the text. */
function samePair(read: SealedPair | null, removed: SealedPair | null): boolean {
  if (!read || !removed) return read === removed;
  return (
    (read.accessTokenSealed ?? null) === (removed.accessTokenSealed ?? null) &&
    (read.refreshTokenSealed ?? null) === (removed.refreshTokenSealed ?? null)
  );
}

/**
 * The second pass of a disconnect, after its removal has committed and
 * never while the writers' lock is held: tells the provider about every
 * removed connection the first pass did not cover, then sends the events.
 *
 * Not covered: a connection the first read never saw (a connect committed
 * after it), and one whose removed row held a different pair than the one
 * read (a refresh rotated it, or a reconnect replaced it, while the removal
 * waited). Either would leave a live credential at the provider with no row
 * of ours to show for it.
 *
 * Not while anyone holds the account, asked again now (`holderOf`). Another
 * user, as in the first pass. And the disconnecting user themselves, who
 * can have connected the same account again since the removal: nothing is
 * sent, because a revoke could end the grant their new connection uses.
 *
 * One event for each removed connection, as before. A connection the first
 * read never saw gets its own, built from the rows as they were removed. A
 * connection asked about twice keeps the one event started for it, and that
 * event says what became of the second request, the one for the pair the
 * row held when it was removed; a second event would count one disconnect
 * twice. When the second request was not made because the same user holds
 * the account again, the event keeps what the first pass found, or for a
 * connection the first read never saw says only that no revoke was skipped
 * for another user: that property means another user, and none does.
 *
 * Returns whether the last word on any removed connection was that another
 * user holds its account, which is what the caller's note says. A skip of
 * the first pass that the second pass overtook does not count, and neither
 * does the same user's own new connection.
 *
 * Never throws for a provider or a read that fails here: the rows are
 * gone, and the disconnect is done.
 */
async function settleDisconnect(
  db: Database,
  userId: string,
  service: string,
  trigger: DisconnectTrigger,
  told: ReadonlyArray<ToldConnection>,
  removed: ReadonlyArray<RemovedConnection>
): Promise<boolean> {
  const first = new Map(told.map((t) => [t.conn.id, t]));
  const second = await Promise.all(
    removed
      .filter((conn) => !samePair(first.get(conn.id)?.conn.sealed ?? null, conn.sealed))
      .map(async (conn): Promise<ToldConnection> => {
        const before = first.get(conn.id);
        const report = before?.report ?? startDisconnectReport(db, userId, trigger, service, conn);
        // What stands when nothing is asked now: the first pass's answer,
        // or for a connection it never saw, that nothing was skipped.
        const unasked = { holder: before?.holder ?? "nobody", revoked: before?.revoked ?? { revokeSkippedShared: false } } as const;
        try {
          const holder = await holderOf(db, userId, service, conn, "after_removal");
          if (holder === "caller") {
            console.log("[disconnect] revoke after removal skipped: the account is connected again");
            return { conn, report, holder, revoked: unasked.revoked };
          }
          return { conn, report, holder, revoked: await revokeRemovedConnection(userId, service, conn, holder === "another_user") };
        } catch (err) {
          // The name only: a message can carry a request's values.
          console.warn(`[disconnect] revoke after removal failed: ${err instanceof Error ? err.name : "unknown error"}`);
          return { conn, report, ...unasked };
        }
      })
  );
  const askedAgain = new Set(second.map((t) => t.conn.id));
  const last = [...told.filter((t) => !askedAgain.has(t.conn.id)), ...second];
  await Promise.all(last.map((t) => t.report(t.revoked)));
  return last.some((t) => t.holder === "another_user");
}

/**
 * The one revoke request an Atlassian disconnect sends, and its outcome;
 * undefined for every other provider, which this does not touch.
 *
 * Atlassian documents no revoke, so this is an attempt and not a revoke:
 * the registry keeps `revokes: false` for it, and nothing here decides
 * anything. The outcome (a status code or a fixed word, never a token, a
 * secret, or anything Atlassian answered) is written to one log line of a
 * fixed shape and handed to the disconnect event, so what the address does
 * can be read after a deploy. Skipped when another user holds the account,
 * as every revoke is. Never throws, and takes at most the
 * request's timeout: the caller deletes the rows whatever this returns.
 */
async function atlassianRevokeAttempt(
  service: string,
  shared: boolean,
  sealed: Parameters<typeof attemptAtlassianRevokeUpstream>[0] | null,
  row: Parameters<typeof attemptAtlassianRevokeUpstream>[1]
): Promise<AtlassianRevokeOutcome | undefined> {
  if (service !== "atlassian") return undefined;
  let outcome: AtlassianRevokeOutcome;
  try {
    outcome = shared ? "skipped_shared" : sealed ? await attemptAtlassianRevokeUpstream(sealed, row) : "no_token";
  } catch {
    outcome = "network_error";
  }
  console.log(`[disconnect] atlassian revoke outcome=${outcome}`);
  return outcome;
}

/**
 * SCRUM-500: the `account_disconnected` event for one removed connection,
 * sent after its rows are gone. Whether a tool call ever used the connection
 * is read from `usage_events`: a row for this user, this connector, and this
 * account address since the account was connected. Three limits, all
 * because a usage row records the account's address and nothing narrower:
 * two connections with the same address (one Notion login in two
 * workspaces) read as one, so a call on either counts for both; only metered
 * calls write a row, so a connection whose every call failed on our side or
 * the provider's reads as unused; and raw events are kept 90 days, so an
 * older connection whose calls all fell out of that window reads as unused.
 * Telling connections apart would need the connection on the usage row.
 *
 * The usage read starts when this is called, before the revoke, and the
 * returned function sends the event once the caller has deleted the rows.
 * For a connection the removal returned and the first read never saw, it
 * is called after the rows are gone, which changes nothing it reads: the
 * usage rows stay.
 * Never throws, and a failure here never undoes or blocks the disconnect.
 */
function startDisconnectReport(
  db: Database,
  userId: string,
  trigger: DisconnectTrigger,
  service: string,
  removed: RemovedConnection
): (revoked: ProviderTold) => Promise<void> {
  const conn = {
    provider: service,
    accountEmail: removed.accountEmail,
    scopes: removed.scopes,
    connectedAt: removed.connectedAt,
  };
  // With analytics off nothing is sent, so nothing is read either. Reading
  // the policy reads the config, which cannot stand between a user and their
  // disconnect either.
  let analyticsOn = false;
  try {
    analyticsOn = getPosthog() !== null;
  } catch {
    analyticsOn = false;
  }
  if (!analyticsOn) return async () => {};
  const used = connectionWasUsed(db, userId, conn.provider, conn.accountEmail, conn.connectedAt).catch((err: unknown) => {
    // The message only: a failed query's error can carry its values, an
    // account address among them.
    console.warn(`[disconnect] account_disconnected not sent for user=${userId}: ${err instanceof Error ? err.message : "unknown error"}`);
    return undefined;
  });
  // `revoked` is what only the revoke knows, which finishes after this starts.
  return async (revoked) => {
    const toolCallsMade = await used;
    if (toolCallsMade !== undefined) await trackAccountDisconnected(db, userId, trigger, { ...conn, ...revoked, toolCallsMade });
  };
}

async function connectionWasUsed(
  db: Database,
  userId: string,
  connector: string,
  accountEmail: string | null,
  since: Date | null
): Promise<boolean> {
  if (accountEmail === null) return false;
  const [hit] = await db
    .select({ id: usageEvents.id })
    .from(usageEvents)
    .where(
      and(
        eq(usageEvents.userId, userId),
        eq(usageEvents.connector, connector),
        eq(usageEvents.accountEmail, accountEmail),
        ...(since ? [gte(usageEvents.createdAt, since)] : [])
      )
    )
    .limit(1);
  return hit !== undefined;
}
