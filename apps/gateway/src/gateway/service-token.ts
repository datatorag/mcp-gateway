import { eq, and, desc, sql } from "drizzle-orm";
import type { Database } from "@datatorag-mcp/db";
import { serviceConnections, connectedAccounts } from "@datatorag-mcp/db";
import { accountsInConnectOrder, personalAccountsOf, personalConnectionsOf } from "./access/space";
import { CONNECTOR_TOKENS } from "./connectors/token-calls";
import type { AtlassianRevokeOutcome } from "./connectors/atlassian/tokens";
import { posthogHost } from "./connectors/posthog/oauth";
import { accountMatches, choiceFor, type AmbiguousAccount, type AccountRow } from "./account-choice";
import { CONNECTOR_REGISTRY, isConnectorId, type ConnectorId, type ContextConnectorId, type RevokingConnectorId } from "./connectors/registry";
import { openToken, sealedColumns, TokenOpenError, type TokenRow } from "./token-crypto";
import {
  classifyRefreshFailure,
  providerAnswer,
  recordRefreshFailure,
  refusesGrant,
  refreshSucceededFields,
  type RefreshFailure,
} from "./refresh-failure";
import {
  MAX_REFRESH_FLIGHTS,
  MAX_REFRESH_FLIGHTS_PER_PROVIDER,
  REFRESH_LOCK_TIMEOUT_MS,
  REFRESH_SLOT_WAIT_MS,
} from "./refresh-limits";

/** The row a refresh writes, and the user it belongs to: what each sealed
 * value it writes is bound to (SCRUM-442). */
export type ConnectionRef = { id: string; userId: string };

/** The sealed columns for a service_connections write, beside the plain
 * ones while releases 1 and 2 write both. */
export function sealedFor(conn: ConnectionRef, tokens: { accessToken?: string | null; refreshToken?: string | null }) {
  return sealedColumns("service_connections", { userId: conn.userId, rowId: conn.id }, tokens);
}

/** A service_connections row's tokens as stored. */
type SealedPair = { accessTokenSealed?: string | null; refreshTokenSealed?: string | null };

/** Open a row's sealed pair. Throws `TokenOpenError` on a value that does
 * not open; a null stays null. */
function openPair(row: TokenRow, sealed: SealedPair): { accessToken: string | null; refreshToken: string | null } {
  const open = (value: string | null | undefined, column: "access_token" | "refresh_token") =>
    value ? openToken(value, { table: "service_connections", column, ...row }) : null;
  return {
    accessToken: open(sealed.accessTokenSealed, "access_token"),
    refreshToken: open(sealed.refreshTokenSealed, "refresh_token"),
  };
}

/** What a refresh comes back with (SCRUM-190): the new access token, or the
 * provider's refusal classified. Null only when the deployment has no client
 * credentials for the provider, which is a fault of ours and says nothing
 * about the user's grant, so it records nothing on the row. */
export type RefreshOutcome = { token: string } | { failure: RefreshFailure } | null;

/** A refused refresh's classification, from the answer's status and its
 * OAuth `error` field alone unless the provider has a rule of its own, with
 * the answer's shape beside it for the analytics event. */
export async function refusedRefresh(
  res: Response,
  classify: (status: number, body: unknown) => RefreshFailure = classifyRefreshFailure
): Promise<{ failure: RefreshFailure }> {
  const body = (await res.json().catch(() => null)) as unknown;
  return { failure: { ...classify(res.status, body), answer: providerAnswer(res.status, body) } };
}

/** A refresh the provider never answered: `thrown` is what fetch threw. */
export function unansweredRefresh(thrown: unknown): { failure: RefreshFailure } {
  return { failure: { ...classifyRefreshFailure(null, thrown), answer: providerAnswer(null, thrown) } };
}

/** A success that could not be read or written: transient, so the count is
 * left alone and the next call tries again. */
export const UNEXPECTED: { failure: RefreshFailure } = { failure: { kind: "transient", reason: "unexpected" } };

/** A 2xx answer with no access token in it: `UNEXPECTED`, with the answer's
 * shape, since a provider can refuse this way (Slack does). */
export function unusableRefresh(status: number, body: unknown): { failure: RefreshFailure } {
  return { failure: { ...UNEXPECTED.failure, answer: providerAnswer(status, body) } };
}

/** Mapping from plugin slug to the service connection it needs, from the
 * connector registry. */
export const PLUGIN_SERVICE_MAP: Record<string, string> = Object.fromEntries(
  CONNECTOR_REGISTRY.map((c) => [c.pluginSlug, c.id])
);

/** The account a context header describes: the row the token came from. */
type ContextAccount = { externalAccountId?: string; accountEmail?: string | null };

/** What the call was, for a context that depends on it (GWS step 1). The
 * count is asked for only when the context needs it. */
export type ContextCall = {
  /** Whether the caller passed `account`. */
  accountNamed: boolean;
  /** How many accounts of this service the user has connected. */
  connectedAccounts: () => Promise<number>;
};

/** What a plugin is handed beside its token (SCRUM-471), per service. Most
 * need nothing. A PostHog call needs the regional host and the one project
 * the connection was granted, which is the account's external id. A Google
 * call (GWS step 1) is told the address of the account it runs as, so the
 * plugin can name it, and, when the call named no account, how many other
 * Google accounts are connected, so it can say the default was chosen over
 * them. Every value comes from the resolved account row or the database,
 * never from the call's arguments. The token header is set after these, so a
 * context header can never replace it. */
const PLUGIN_CONTEXT: Record<
  ContextConnectorId,
  (account: ContextAccount, call?: ContextCall) => Record<string, string> | Promise<Record<string, string>>
> = {
  "google-workspace": async (account, call) => {
    // A legacy connection with no account row has no address to name.
    if (!account.accountEmail) return {};
    // Percent-encoded: an address may hold characters a header cannot carry.
    const headers: Record<string, string> = { "X-DataToRAG-Account": encodeURIComponent(account.accountEmail) };
    if (call && !call.accountNamed) {
      const others = await call.connectedAccounts().then(
        (n) => n - 1,
        (e: unknown) => {
          // The address still goes; only the "others" sentence is lost.
          console.warn(`[service-token] could not count connected accounts: ${e instanceof Error ? e.message : String(e)}`);
          return 0;
        }
      );
      if (others > 0) headers["X-DataToRAG-Other-Accounts"] = String(others);
    }
    return headers;
  },
  posthog: (account) => ({
    "X-PostHog-Host": posthogHost(),
    ...(account.externalAccountId ? { "X-PostHog-Project": account.externalAccountId } : {}),
  }),
};

/** The context headers for a call to `service`'s plugin, as the resolved
 * account gives them. Empty for a service that declares none. */
export async function pluginContextHeaders(
  service: string,
  account: ContextAccount | null,
  call?: ContextCall
): Promise<Record<string, string>> {
  const context = Object.hasOwn(PLUGIN_CONTEXT, service) ? PLUGIN_CONTEXT[service as ContextConnectorId] : undefined;
  return context ? context(account ?? {}, call) : {};
}

/** How many accounts of `service` the user has connected. */
export async function countServiceAccounts(db: Database, userId: string, service: string): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(connectedAccounts)
    .where(and(personalAccountsOf(userId), eq(connectedAccounts.connectorType, service)));
  return Number(row?.n ?? 0);
}

/** Reverse mapping: service name to plugin slug. */
export const SERVICE_PLUGIN_MAP: Record<string, string> = Object.fromEntries(
  Object.entries(PLUGIN_SERVICE_MAP).map(([slug, service]) => [service, slug])
);

/** How long a provider token call may take before it is given up on. For a
 * locked refresh, that is how long the provider can hold the row lock. */
export const LOCKED_TOKEN_TIMEOUT_MS = 10_000;

/** How long before its expiry a stored token is replaced. A token used up to
 * its last moment can expire between here and the provider, which then
 * refuses a call that was fine. */
const EXPIRY_MARGIN_MS = 60_000;

/** How long a call whose token is still live waits for that early refresh.
 * Past it the call goes out with the token it has, and the refresh goes on
 * for the next one: a slow provider must not hold up a call that can run. */
export const EARLY_REFRESH_WAIT_MS = 2_000;

/** How long a refresh in progress is joined. Longer than its own bounds add
 * up to (the wait for a place, twice the wait for the row, the provider), so
 * only one that is stuck reaches it, on a database connection that never
 * answers for example; a later caller then starts one of its own. */
export const REFRESH_JOIN_MAX_MS = 60_000;

/**
 * Refresh a token pair that the provider ROTATES, under a row lock
 * (SCRUM-366 for Notion; SCRUM-468 moved it here for Brevo too; SCRUM-454
 * Slack, whose refresh token works only once).
 *
 * Notion rotates BOTH tokens on every refresh, and stage 0 observed the rule
 * that makes an unlocked refresh dangerous: the old pair stays valid until the
 * new access token is first used, and until then presenting the old refresh
 * token again SUCCEEDS and invalidates the newer, unused pair. Two calls
 * refreshing at once with the same refresh token therefore both succeed, and
 * one caller walks away with a token the provider has already killed. Brevo
 * may also return a new refresh token, so it takes the same lock. Atlassian
 * takes it too: it rotates on every refresh, and without the lock its second
 * caller is either refused, a strike against a live grant, or handed a pair
 * of its own, with the row keeping whichever pair was written last. So:
 *
 * - The row is read `FOR UPDATE` inside a transaction, and the stored refresh
 *   token is compared with the one this caller presented. If another caller
 *   already rotated it, the stored access token is the answer and the provider
 *   is not asked again.
 * - The provider is called while the lock is held, and the new pair is written
 *   in the same transaction, so it is persisted before anyone is handed the
 *   new access token.
 * - On `invalid_grant` (or a provider's own dead-grant code, through
 *   `refusalIn`) the row is read again (locked, so a writer queued behind
 *   this one, such as a reconnect, lands first) before the grant is called
 *   dead: if its refresh token has moved, the stored access token is used.
 *
 * The provider is called inside the transaction, so a refresh holds a
 * database connection for as long as the provider takes, out of the pool
 * that serves every request. Three bounds keep that from reaching other
 * users (`refresh-limits.ts`):
 *
 * - A connection has ONE refresh in progress in this process. A caller that
 *   arrives meanwhile is handed that refresh's outcome, whatever it is, and
 *   holds no connection of its own: the outcome is the row's current truth,
 *   also for a caller that read a different refresh token. So a refusal or
 *   a timeout is the provider's answer to one request, not to one per
 *   caller, and `resolveServiceToken` records it once.
 * - At most `MAX_REFRESH_FLIGHTS` refreshes are in progress across all
 *   connections, and at most `MAX_REFRESH_FLIGHTS_PER_PROVIDER` of them for
 *   one provider, so a provider that hangs leaves a place for the others.
 *   The rest wait in memory, holding no connection, for at most
 *   `REFRESH_SLOT_WAIT_MS`; a place given back goes to the first in line
 *   whose provider may take it.
 * - The wait for the row lock is at most `REFRESH_LOCK_TIMEOUT_MS`.
 *
 * A refresh that gave up waiting for a place or for its row never asked the
 * provider: it is the transient `timeout` outcome, and it is not recorded on
 * the connection, whose provider did nothing wrong.
 */
export function refreshRotatingToken(
  db: Database,
  conn: ConnectionRef,
  presentedRefreshToken: string,
  provider: RotatingProvider
): Promise<RefreshOutcome> {
  return shareRefresh(conn, () => refreshInTurn(db, conn, presentedRefreshToken, provider));
}

/**
 * Run a refresh of `conn`, or join the one already in progress in this
 * process: every caller meanwhile is handed that refresh's outcome, and a
 * failure is recorded once for all of them (`recordFailureOnce`). On its own
 * it takes no row lock and no place, which is all a provider that does not
 * rotate its refresh token (Google) needs.
 */
export function shareRefresh(conn: ConnectionRef, refresh: () => Promise<RefreshOutcome>): Promise<RefreshOutcome> {
  // By the row and the user it is sealed to, not the row alone: a caller
  // that joins is handed a token without opening the sealed row, so it must
  // present the binding the refresh in progress was started with.
  const key = `${conn.id}\n${conn.userId}`;
  const inProgress = flights.byConnection.get(key);
  if (inProgress) return inProgress;
  const leave = () => {
    if (flights.byConnection.get(key) === flight) flights.byConnection.delete(key);
  };
  const overdue = setTimeout(leave, REFRESH_JOIN_MAX_MS);
  overdue.unref?.();
  const flight = refresh()
    .then(asOneFailure)
    .finally(() => {
      clearTimeout(overdue);
      leave();
    });
  flights.byConnection.set(key, flight);
  return flight;
}

/** An outcome as it is handed to every caller of one refresh: its failure is
 * an object of its own, so it is recorded once for all that hold it. */
function asOneFailure(outcome: RefreshOutcome): RefreshOutcome {
  if (!outcome || "token" in outcome || flights.records.has(outcome.failure)) return outcome;
  // A copy: `UNEXPECTED` is one object for every connection.
  const failure = { ...outcome.failure };
  flights.records.set(failure, { recorded: null });
  return { failure };
}

/** What `refreshRotatingToken` is told about a provider. */
type RotatingProvider = {
  label: string;
  /** The provider's refresh call for this refresh token. */
  call: (refreshToken: string, signal: AbortSignal) => Promise<Response>;
  /** When the new access token expires, from the provider's answer. */
  expiresAt: (data: Record<string, unknown>) => Date | null;
  /** For a provider that refuses with HTTP 200 and its own error field
   * (Slack's `ok: false`, SCRUM-454): the refusal a 2xx body carries,
   * classified, or null when the body is a success. A permanent one is
   * checked against the row again like `invalid_grant`. */
  refusalIn?: (data: Record<string, unknown>) => RefreshFailure | null;
  /** For a provider whose refusal body is not only the OAuth one (Notion's
   * `code`), or whose dead-grant answer the generic rule misreads
   * (Atlassian's): how an answer that is not a 2xx is classified. Without
   * it, `classifyRefreshFailure`. */
  classify?: (status: number, body: unknown) => RefreshFailure;
};

/** The refreshes of this process: the one in progress per connection, how
 * many locked ones are in progress, in all and for each provider, who waits
 * for a place, and what became of each failure one handed out. Kept on
 * `globalThis` because the server bundle and the app bundle each load this
 * module, each with a pool of its own, and the bounds are on the process. */
type RefreshFlights = {
  byConnection: Map<string, Promise<RefreshOutcome>>;
  inProgress: number;
  /** How many of the places in progress each provider holds, by its label.
   * A provider that holds none has no entry. */
  placesByProvider: Map<string, number>;
  /** The callers in line, in arrival order: each one's provider, and what
   * tells it that it now holds a place. */
  waiting: Array<{ label: string; granted: () => void }>;
  /** A failure a refresh handed out, and the one record made of it. Every
   * caller of that refresh holds the same failure, so the first to ask
   * records it and the rest are given the same answer. */
  records: WeakMap<RefreshFailure, { recorded: Promise<boolean> | null }>;
};
const FLIGHTS = Symbol.for("datatorag.service-token.refresh-flights");
const flights: RefreshFlights = ((globalThis as Record<symbol, unknown>)[FLIGHTS] as RefreshFlights | undefined) ??
  ((globalThis as Record<symbol, unknown>)[FLIGHTS] = {
    byConnection: new Map(),
    inProgress: 0,
    placesByProvider: new Map(),
    waiting: [],
    records: new WeakMap(),
  } satisfies RefreshFlights);

/** Whether a provider may take a place now: one is free, and the provider
 * holds fewer than it may. */
function placeFreeFor(label: string): boolean {
  return (
    flights.inProgress < MAX_REFRESH_FLIGHTS &&
    (flights.placesByProvider.get(label) ?? 0) < MAX_REFRESH_FLIGHTS_PER_PROVIDER
  );
}

/** Count one place more (`by` 1) or one fewer (`by` -1) as held, in all and
 * for its provider. */
function countPlace(label: string, by: 1 | -1): void {
  flights.inProgress += by;
  const held = (flights.placesByProvider.get(label) ?? 0) + by;
  if (held > 0) flights.placesByProvider.set(label, held);
  else flights.placesByProvider.delete(label);
}

/** Take one of the places a locked refresh runs in. False when none came
 * free for this provider within `REFRESH_SLOT_WAIT_MS`; the wait holds no
 * database connection, and a caller that gave up never held a place. */
function takeRefreshPlace(label: string): Promise<boolean> {
  // Nobody in line could take this place: whenever one is given back, the
  // first who may take it does.
  if (placeFreeFor(label)) {
    countPlace(label, 1);
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    const waiter = {
      label,
      granted: () => {
        clearTimeout(gaveUp);
        resolve(true);
      },
    };
    const gaveUp = setTimeout(() => {
      const at = flights.waiting.indexOf(waiter);
      if (at !== -1) flights.waiting.splice(at, 1);
      resolve(false);
    }, REFRESH_SLOT_WAIT_MS);
    // A wait must not keep a stopping process alive.
    gaveUp.unref?.();
    flights.waiting.push(waiter);
  });
}

/** Give a place back, and hand it to the first caller in line whose provider
 * may take it, or to nobody. A caller whose provider holds all it may keeps
 * its position in line. One place came back, so at most one caller takes
 * one: once it has, either the counts are as they were before, or every
 * place is held again. */
function giveRefreshPlaceBack(label: string): void {
  countPlace(label, -1);
  const at = flights.waiting.findIndex((waiter) => placeFreeFor(waiter.label));
  if (at === -1) return;
  const [next] = flights.waiting.splice(at, 1);
  countPlace(next.label, 1);
  next.granted();
}

/** A refresh that gave up waiting, for a place or for its row, before the
 * provider was asked: the transient `timeout` outcome, marked as already
 * settled so nothing is written to the row and no event is sent. The
 * connection's provider was not asked, so its answer is not what failed. */
function gaveUpWaiting(): { failure: RefreshFailure } {
  const failure: RefreshFailure = { kind: "transient", reason: "timeout" };
  flights.records.set(failure, { recorded: Promise.resolve(false) });
  return { failure };
}

/** Postgres's code for a lock not taken within `lock_timeout`, on the error
 * itself or on the cause the query layer wraps it in. */
function lockTimedOut(err: unknown): boolean {
  const code = (e: unknown) => (e as { code?: unknown } | null)?.code;
  return code(err) === "55P03" || code((err as { cause?: unknown } | null)?.cause) === "55P03";
}

/** One refresh, in one of the places: wait for a place, refresh under the
 * row lock, give the place back. */
async function refreshInTurn(
  db: Database,
  conn: ConnectionRef,
  presentedRefreshToken: string,
  provider: RotatingProvider
): Promise<RefreshOutcome> {
  if (!(await takeRefreshPlace(provider.label))) {
    console.warn(
      `[service-token] ${provider.label} refresh waited ${REFRESH_SLOT_WAIT_MS} ms for one of ${MAX_REFRESH_FLIGHTS} places and was not sent`
    );
    return gaveUpWaiting();
  }
  try {
    return await refreshUnderLock(db, conn, presentedRefreshToken, provider);
  } finally {
    giveRefreshPlaceBack(provider.label);
  }
}

/** Log an error a refresh answers as `UNEXPECTED`, which would otherwise
 * leave no trace of what broke: its name, and the message only of a
 * `TokenOpenError`, whose words are fixed. Any other message may carry a
 * host or a value. */
export function logRefreshError(label: string, err: unknown): void {
  const name = err instanceof Error ? err.name : typeof err;
  const detail = err instanceof TokenOpenError ? `: ${err.message}` : "";
  console.warn(`[service-token] ${label} refresh failed: ${name}${detail}`);
}

/** Record a failed refresh on its row (`recordRefreshFailure`), once per
 * failure a shared refresh handed out: its callers all hold the same
 * failure, so one UPDATE is made and one event sent, and every caller is
 * given the same answer to whether the connection is now dead. A failure
 * from anywhere else is recorded as it always was. */
function recordFailureOnce(db: Database, conn: ConnectionRef, service: string, failure: RefreshFailure): Promise<boolean> {
  const shared = flights.records.get(failure);
  if (!shared) return recordRefreshFailure(db, conn, service, failure);
  return (shared.recorded ??= recordRefreshFailure(db, conn, service, failure));
}

/** The refresh itself, under the row lock. */
async function refreshUnderLock(
  db: Database,
  conn: ConnectionRef,
  presentedRefreshToken: string,
  provider: RotatingProvider
): Promise<{ token: string } | { failure: RefreshFailure }> {
  const connectionId = conn.id;
  /** A wait for the row that passed its bound: not asked, not recorded. */
  const rowBusy = () => {
    console.warn(
      `[service-token] ${provider.label} refresh waited ${REFRESH_LOCK_TIMEOUT_MS} ms for its row and gave up`
    );
    return gaveUpWaiting();
  };
  const broke = (err: unknown) => {
    if (lockTimedOut(err)) return rowBusy();
    logRefreshError(provider.label, err);
    return UNEXPECTED;
  };
  // Set inside each transaction: SET LOCAL holds through a transaction
  // pooling endpoint, and ends with the transaction.
  const boundLockWait = sql.raw(`SET LOCAL lock_timeout = '${Number(REFRESH_LOCK_TIMEOUT_MS)}ms'`);
  type Outcome = { token: string } | { rejected: RefreshFailure } | { failure: RefreshFailure };
  let outcome: Outcome;
  /** The access token the row held when the provider was asked. */
  let accessTokenBefore: string | null = null;
  try {
    outcome = await db.transaction(async (tx): Promise<Outcome> => {
      await tx.execute(boundLockWait);
      const [locked] = await tx
        .select({
          accessTokenSealed: serviceConnections.accessTokenSealed,
          refreshTokenSealed: serviceConnections.refreshTokenSealed,
        })
        .from(serviceConnections)
        .where(eq(serviceConnections.id, connectionId))
        .for("update");
      if (!locked) return UNEXPECTED;
      // Compared opened: a fresh nonce on every seal means two seals of one
      // token never match as text (SCRUM-442).
      const row = openPair({ userId: conn.userId, rowId: conn.id }, locked);
      if (!row.accessToken) return UNEXPECTED;
      // Someone else rotated while this caller waited: theirs is current.
      if (row.refreshToken !== presentedRefreshToken) {
        return { token: row.accessToken };
      }
      accessTokenBefore = row.accessToken;

      let res: Response;
      try {
        res = await provider.call(presentedRefreshToken, AbortSignal.timeout(LOCKED_TOKEN_TIMEOUT_MS));
      } catch (err) {
        return unansweredRefresh(err);
      }
      if (!res.ok) {
        const refused = await refusedRefresh(res, provider.classify);
        // invalid_grant is looked at again below, after the lock is let go.
        return refused.failure.reason === "invalid_grant" ? { rejected: refused.failure } : refused;
      }
      const data = (await res.json()) as Record<string, unknown>;
      const refusal = provider.refusalIn?.(data) ?? null;
      if (refusal) {
        const failure = { ...refusal, answer: providerAnswer(res.status, data) };
        return refusal.kind === "permanent" ? { rejected: failure } : { failure };
      }
      if (typeof data.access_token !== "string") return unusableRefresh(res.status, data);

      const rotated = {
        accessToken: data.access_token,
        refreshToken:
          typeof data.refresh_token === "string" ? data.refresh_token : presentedRefreshToken,
      };
      await tx
        .update(serviceConnections)
        .set({
          ...sealedFor(conn, rotated),
          tokenExpiresAt: provider.expiresAt(data),
          updatedAt: new Date(),
          ...refreshSucceededFields(),
        })
        .where(eq(serviceConnections.id, connectionId));
      return { token: data.access_token };
    });
  } catch (err) {
    return broke(err);
  }

  if ("token" in outcome) return outcome;
  if ("failure" in outcome) return outcome;

  // A dead-grant refusal. Before calling the grant dead, look again: a writer that
  // does not take this lock (a reconnect) may have been queued behind it.
  try {
    const [locked] = await db.transaction(async (tx) => {
      await tx.execute(boundLockWait);
      return tx
        .select({
          accessTokenSealed: serviceConnections.accessTokenSealed,
          refreshTokenSealed: serviceConnections.refreshTokenSealed,
        })
        .from(serviceConnections)
        .where(eq(serviceConnections.id, connectionId))
        .for("update");
    });
    const row = locked && openPair({ userId: conn.userId, rowId: conn.id }, locked);
    // Either token moved: a reconnect whose answer had no refresh token
    // keeps the one that was presented.
    if (row?.accessToken && (row.refreshToken !== presentedRefreshToken || row.accessToken !== accessTokenBefore)) {
      return { token: row.accessToken };
    }
  } catch (err) {
    // The row could not be looked at again, so the grant is not called dead.
    return broke(err);
  }
  console.warn(`[service-token] ${provider.label} refresh refused (${outcome.rejected.reason}); the account needs reconnecting`);
  return { failure: { ...outcome.rejected, kind: "permanent" } };
}

/** Service-specific refresh function lookup: one per connector, so a
 * connector added to the registry without one fails to compile. A connector
 * that has moved to its own folder is read through CONNECTOR_TOKENS when
 * called, not when this module loads: its token calls import this module for
 * the lock, so at load time either side may not have finished. */
const REFRESH_FN: Record<
  ConnectorId,
  (db: Database, conn: ConnectionRef, rt: string) => Promise<RefreshOutcome>
> = {
  "google-workspace": (db, conn, rt) => CONNECTOR_TOKENS["google-workspace"].refresh(db, conn, rt),
  atlassian: (db, conn, rt) => CONNECTOR_TOKENS.atlassian.refresh(db, conn, rt),
  notion: (db, conn, rt) => CONNECTOR_TOKENS.notion.refresh(db, conn, rt),
  brevo: (db, conn, rt) => CONNECTOR_TOKENS.brevo.refresh(db, conn, rt),
  slack: (db, conn, rt) => CONNECTOR_TOKENS.slack.refresh(db, conn, rt),
  posthog: (db, conn, rt) => CONNECTOR_TOKENS.posthog.refresh(db, conn, rt),
};

/** Service-specific upstream revocation, beside REFRESH_FN because this is
 * the same dispatch: per-provider OAuth mechanics keyed by service. A
 * provider with no entry simply has no upstream revocation yet — adding one
 * is a row here, not another branch at the call sites.
 *
 * Atlassian is absent deliberately: its revocation story is its own piece of
 * work and guessing at it would be worse than the honest gap. */
export type RevokeTokens = { accessToken?: string | null; refreshToken?: string | null };

/** One per connector the registry marks `revokes`, so the two cannot
 * disagree without a compile error. */
const REVOKE_BY_CONNECTOR: Record<RevokingConnectorId, (tokens: RevokeTokens) => Promise<boolean>> = {
  "google-workspace": (tokens) => CONNECTOR_TOKENS["google-workspace"].revoke(tokens),
  notion: (tokens) => CONNECTOR_TOKENS.notion.revoke(tokens),
  brevo: (tokens) => CONNECTOR_TOKENS.brevo.revoke(tokens),
  slack: (tokens) => CONNECTOR_TOKENS.slack.revoke(tokens),
  posthog: (tokens) => CONNECTOR_TOKENS.posthog.revoke(tokens),
};
const REVOKE_FN = new Map<string, (tokens: RevokeTokens) => Promise<boolean>>(Object.entries(REVOKE_BY_CONNECTOR));

/** Tell the provider to drop a connection's grant before we forget it
 * locally.
 *
 * Deleting only our rows leaves the grant live upstream, where a previously
 * leaked refresh token keeps working. Which token(s) each provider is sent
 * is the provider entry's own decision (see REVOKE_FN).
 *
 * Strictly best effort, and deliberately never throws: a user who clicked
 * disconnect must never stay connected because a provider was slow or down.
 * The caller deletes regardless of what this returns. */
export async function revokeUpstream(
  service: string,
  sealed: SealedPair,
  row: TokenRow
): Promise<boolean> {
  // A Map, not an object literal: `service` reaches here from a query
  // parameter, and a plain object would resolve "__proto__" or "constructor"
  // to something that is not a revoke function.
  const revoke = REVOKE_FN.get(service);
  if (!revoke) return false;
  // Opened here and nowhere on the way (SCRUM-442). A value that does not
  // open is not sent; the disconnect goes ahead regardless.
  let tokens: RevokeTokens;
  try {
    tokens = openPair(row, sealed);
  } catch (e) {
    if (!(e instanceof TokenOpenError)) throw e;
    console.warn(`[service-token] ${e.message}; not revoked upstream`);
    return false;
  }
  return revoke(tokens);
}

/** Send Atlassian the one revoke request a disconnect makes, and return
 * its outcome (see `attemptAtlassianRevoke`). Apart from `revokeUpstream`
 * because the registry does not say Atlassian revokes: nothing documents
 * that the request ends the grant. The sealed pair is opened here and
 * nowhere on the way, as there; a value that does not open is not sent.
 * Never throws. */
export async function attemptAtlassianRevokeUpstream(sealed: SealedPair, row: TokenRow): Promise<AtlassianRevokeOutcome> {
  let tokens: RevokeTokens;
  try {
    tokens = openPair(row, sealed);
  } catch (e) {
    console.warn(`[service-token] ${e instanceof TokenOpenError ? e.message : "a stored token could not be opened"}; not revoked upstream`);
    return "no_token";
  }
  return CONNECTOR_TOKENS.atlassian.attemptRevoke(tokens);
}

/** A token together with the ACCOUNT it belongs to.
 *
 * The account half exists for usage attribution (SCRUM-78): when
 * the caller names no account, the gateway still resolves one — the default —
 * and discarding that identity left every agent-surface usage row with a null
 * `account_email`, which is exactly the field metered billing would bill on.
 * Whoever resolves the token is the only party that knows which account it
 * came from, so it says so here. `accountEmail` is null only on the legacy
 * un-migrated path, where the row genuinely has no account attached. */
export type ResolvedServiceToken = {
  token: string;
  accountEmail: string | null;
  /** The granted-scopes string of the resolved connection row (SCRUM-136).
   * Travels with the token because the scope check must judge the account
   * the call will actually run as, not "the" connection. Null on legacy rows
   * that never stored one. */
  scopes: string | null;
  /** The account's provider-side id, present only when it has one: a Notion
   * workspace, a PostHog project (SCRUM-471). */
  externalAccountId?: string;
};

/** A connected account whose token could not be refreshed (SCRUM-190). The
 * provider's answer is recorded on the row before this is returned, so the
 * caller only has to say it truthfully. */
export type RefreshFailed = {
  refreshFailed: true;
  service: string;
  accountEmail: string | null;
  /** True when `connectionDead` holds after this failure. */
  reconnectNeeded: boolean;
  /** True when the provider refused the user's grant itself (`refusesGrant`),
   * so a refusal that is not yet dead is not said as silence. False for a
   * refusal of our own client and for no answer. */
  grantRefused: boolean;
  /** Never present, so a caller that reads a token off it fails closed. */
  token?: never;
  scopes?: never;
};

export { ambiguousAccountMessage, type AccountChoice, type AmbiguousAccount } from "./account-choice";

/** A stored connection as a call reads it: its sealed tokens and the
 * account it belongs to. */
type ConnRow = {
  id: string;
  accessTokenSealed: string | null;
  refreshTokenSealed: string | null;
  tokenExpiresAt: Date | null;
  scopes: string | null;
  /** Null only for a connection with no connected_accounts row, where there
   * is genuinely no account identity to report. */
  accountEmail: string | null;
  externalAccountId: string | null;
};

const connColumns = {
  id: serviceConnections.id,
  accessTokenSealed: serviceConnections.accessTokenSealed,
  refreshTokenSealed: serviceConnections.refreshTokenSealed,
  tokenExpiresAt: serviceConnections.tokenExpiresAt,
  scopes: serviceConnections.scopes,
  accountEmail: connectedAccounts.accountEmail,
  externalAccountId: connectedAccounts.externalAccountId,
};

/**
 * The connection a call that names no account runs as. The one pick: the
 * dispatch, a file crossing's source, and anything that says beforehand
 * which account a call will use (`defaultAccountOf`) all go through here.
 *
 * It is the account marked default. No writer leaves two rows marked
 * default for one login and service (connected-accounts.ts), but the table
 * does not forbid it, so among several the earliest connected is taken,
 * then the lowest id: never whichever row the plan returns first, which
 * would let the same call run as a different account from one day to the
 * next.
 *
 * With no row marked default, the connection is read directly: the widest
 * grant, then the most recent, then id. That covers a connection with no
 * account row, and it names no account.
 */
async function defaultConnection(db: Database, userId: string, service: string): Promise<ConnRow | undefined> {
  const [marked] = await db
    .select(connColumns)
    .from(connectedAccounts)
    .innerJoin(serviceConnections, eq(connectedAccounts.serviceConnectionId, serviceConnections.id))
    .where(and(personalAccountsOf(userId), eq(connectedAccounts.connectorType, service), eq(connectedAccounts.isDefault, true)))
    .orderBy(...accountsInConnectOrder)
    .limit(1);
  if (marked) return marked;

  const [direct] = await db
    .select({
      id: serviceConnections.id,
      accessTokenSealed: serviceConnections.accessTokenSealed,
      refreshTokenSealed: serviceConnections.refreshTokenSealed,
      tokenExpiresAt: serviceConnections.tokenExpiresAt,
      scopes: serviceConnections.scopes,
    })
    .from(serviceConnections)
    .where(and(personalConnectionsOf(userId), eq(serviceConnections.service, service)))
    // A token lookup must never depend on heap order (SCRUM-145): widest
    // grant first, then most recent, then id so the pick can never flap
    // between two calls for the same user.
    .orderBy(
      sql`length(${serviceConnections.scopes}) DESC NULLS LAST`,
      desc(serviceConnections.connectedAt),
      serviceConnections.id
    )
    .limit(1);
  return direct ? { ...direct, accountEmail: null, externalAccountId: null } : undefined;
}

/**
 * The account a call to `service` that names no account will run as, for a
 * surface that says so before the call is made. It is the dispatch's own
 * pick (`defaultConnection`), so the two cannot disagree. `accountEmail` is
 * null when the call would name no account; the answer is null when the
 * service is not connected.
 */
export async function defaultAccountOf(
  db: Database,
  userId: string,
  service: string
): Promise<{ accountEmail: string | null } | null> {
  const conn = await defaultConnection(db, userId, service);
  return conn ? { accountEmail: conn.accountEmail } : null;
}

/**
 * Get a valid access token for a user's service connection, together with the
 * account it was resolved for.
 * Routes through connected_accounts when available, with fallback to direct lookup.
 * Refreshes if expired, or about to (`EXPIRY_MARGIN_MS`), and a refresh token
 * is available. A token that is only about to expire still serves the call
 * when the refresh brings none.
 *
 * `account` is matched against the account email; for an account carrying an
 * external id (a Notion workspace) also against its label (the workspace
 * name) and the id itself. A value matching more than one account is
 * refused with the choices (`AmbiguousAccount`), never resolved.
 */
export async function resolveServiceToken(
  db: Database,
  userId: string,
  service: string,
  accountEmail?: string,
  /** Refresh even when the stored token has not expired: the provider has
   * just refused it (SCRUM-180), and only a refresh can tell a stale token
   * from a revoked grant. A refused refresh is recorded like any other. */
  opts?: { forceRefresh?: boolean }
): Promise<ResolvedServiceToken | AmbiguousAccount | RefreshFailed | null> {
  let conn: ConnRow | undefined;
  if (accountEmail) {
    // Every account the user holds for this service, so a value can be
    // judged ambiguous and each choice offered by a value that is not. A
    // user's accounts for one service are a handful of rows. In connect
    // order, which is the order a refusal lists the choices in.
    const rows = await db
      .select({
        ...connColumns,
        label: connectedAccounts.label,
      })
      .from(connectedAccounts)
      .innerJoin(
        serviceConnections,
        eq(connectedAccounts.serviceConnectionId, serviceConnections.id)
      )
      .where(and(personalAccountsOf(userId), eq(connectedAccounts.connectorType, service)))
      .orderBy(...accountsInConnectOrder);
    const asAccount = (r: (typeof rows)[number]): AccountRow => ({
      email: r.accountEmail,
      label: r.label,
      externalAccountId: r.externalAccountId,
    });
    const all = rows.map(asAccount);
    const matches = rows.filter((r) => accountMatches(asAccount(r), accountEmail));
    if (matches.length > 1) {
      return {
        ambiguous: true,
        choices: matches.map((m) => choiceFor(asAccount(m), all)),
      };
    }
    conn = matches[0];
  } else {
    conn = await defaultConnection(db, userId, service);
  }

  if (!conn) return null;
  const resolvedEmail = conn.accountEmail;

  // Read sealed, never plain (SCRUM-442). A row with no sealed token would
  // be a defect, since the backfill gate keeps any from reaching this
  // release; it is refused rather than served from the plain column, which
  // would hide it.
  let tokens: { accessToken: string | null; refreshToken: string | null };
  try {
    tokens = openPair({ userId, rowId: conn.id }, conn);
  } catch (e) {
    if (!(e instanceof TokenOpenError)) throw e;
    console.warn(`[service-token] ${e.message}`);
    return null;
  }
  const accessToken = tokens.accessToken;
  if (!accessToken) {
    console.warn(`[service-token] ${service} connection has no sealed token`);
    return null;
  }

  const stored: ResolvedServiceToken = {
    token: accessToken,
    accountEmail: resolvedEmail,
    scopes: conn.scopes,
    ...(conn.externalAccountId ? { externalAccountId: conn.externalAccountId } : {}),
  };
  const { tokenExpiresAt } = conn;
  /** Whether the stored token may be used and has at least `ms` to live. */
  const storedLivesFor = (ms: number) =>
    !opts?.forceRefresh && (!tokenExpiresAt || tokenExpiresAt.getTime() >= Date.now() + ms);

  if (storedLivesFor(EXPIRY_MARGIN_MS)) return stored;

  const refreshing = refreshStored(db, { id: conn.id, userId }, service, tokens.refreshToken, stored);
  if (!storedLivesFor(0)) return refreshing;
  const early = await Promise.race([refreshing, new Promise<null>((r) => setTimeout(r, EARLY_REFRESH_WAIT_MS, null))]);
  if (early && !("refreshFailed" in early)) return early;
  // Asked again, since the wait took time the token may not have had.
  return storedLivesFor(0) ? stored : refreshing;
}

/** Refresh a connection's token and say what came of it: the stored answer
 * with the new token, the failure once it is recorded, or null when there is
 * nothing to refresh with. Does not throw, so a caller may stop waiting. */
async function refreshStored(
  db: Database,
  conn: ConnectionRef,
  service: string,
  refreshToken: string | null,
  stored: ResolvedServiceToken
): Promise<ResolvedServiceToken | RefreshFailed | null> {
  const refreshFn = isConnectorId(service) ? REFRESH_FN[service] : undefined;
  if (!refreshToken || !refreshFn) return null;
  const outcome = await refreshFn(db, conn, refreshToken);
  if (!outcome) return null;
  // A refresh never widens the grant, so the stored scopes still hold.
  if ("token" in outcome) return { ...stored, token: outcome.token };
  return {
    refreshFailed: true,
    service,
    accountEmail: stored.accountEmail,
    reconnectNeeded: await recordFailureOnce(db, conn, service, outcome.failure),
    grantRefused: refusesGrant(outcome.failure),
  };
}

/** The token alone, for call sites that do not report usage. */
export async function getServiceToken(
  db: Database,
  userId: string,
  service: string,
  accountEmail?: string
): Promise<string | null> {
  const resolved = await resolveServiceToken(db, userId, service, accountEmail);
  if (!resolved || "ambiguous" in resolved || "refreshFailed" in resolved) return null;
  return resolved.token;
}
