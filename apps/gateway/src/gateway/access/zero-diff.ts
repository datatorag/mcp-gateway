import { asc, eq, sql } from "drizzle-orm";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { tools, users, type Database } from "@datatorag-mcp/db";
import { accessGate, BUILT_IN_TOOLS, findVisibleBuiltin, unknownServerResult, visibleBuiltins } from "../mcp-server";
import { NAMESPACE_SEPARATOR } from "../plugin-manager";
import { offeredServiceIdsFor } from "../service-launch";
import { supersededPlugin, vendorConnectors, type VendorConnector } from "../upstream-tools";
import { listUserToolRows, readActiveRegistry, type RegistryToolRow, type VendorRows } from "../user-tools";
import { isAdmin } from "../admin";
import { gwsRunAllowlistValue } from "../gws-run-access";
import { accessFor, type AccessView } from "./access";
import * as before from "./before-access-view";
import { connectionRowsBySpace, type ConnectionRowsBySpace } from "./before-access-view-space-check";
import { errorClass } from "./error-class";
import { BUILT_IN_TOOLS as BEFORE_BUILT_IN_TOOLS } from "./before-access-view-shapes";
import { GWS_RUN_TOOL, restrictedConnectorBySlug } from "./restricted-tools";

/**
 * The production zero-diff: for every user in the database, today's access
 * decisions against the rules of the code before the access view
 * (`before-access-view.ts`). Run by `node dist/access-zero-diff.js`.
 *
 * What is compared, per user, as plain `/mcp` decides it:
 * - the listed tool names: the registry tools of the connected services
 *   after the gws_run allowlist, the built-ins by role, and one name per
 *   vendor connector whose vendor the listing would ask
 *   (`<vendor slug>__*`), since no vendor is asked here;
 * - the offered services, in order;
 * - the access gate's outcome for every tool name in the registry, every
 *   built-in, and every vendor connector's name.
 *
 * Both sides read a user's connections in the personal space only. A row
 * with an organization is read by neither, so a service held only in an
 * organization is no difference, and today's code reading such a row is one.
 *
 * The comparison therefore cannot see a personal row that was wrongly given
 * an organization: its user is listed less and both sides agree. So the run
 * checks every row outside the personal space itself
 * (`before-access-view-space-check.ts`): its user must be a member of that
 * organization, and the row must be older neither than the organization nor
 * than that membership. A row that fails any of these is unexplained, and
 * one unexplained row fails the run, whatever the comparison found. The run
 * also counts, on every run, the users who hold a connection outside the
 * personal space and how many of those hold no personal one, which is the
 * size of what the personal filter leaves out. That module lists what a
 * PASS does not show.
 *
 * One difference is approved and counted apart: the tools of the slugs the
 * before rules fix (`APPROVED_HIDDEN_SLUGS`: Brevo, Slack, and PostHog, plugin
 * and vendor) are unknown to every user who is not staff, holder or not:
 * listed before and not now, or a call that passed the gate before and now
 * gets the unknown-server answer. Staff have no approved difference.
 * Every other difference is unexpected and fails the run.
 *
 * A plugin tool added since and served to staff only is no difference when
 * the before rules name it (`staff-plugin-tools-added-later.ts`): both sides
 * then keep it from every user who is not staff. It is not counted as
 * approved, because nothing differs. Restricted and not named, or named and
 * served to anyone who is not staff, it is unexpected like any other.
 *
 * Read only: the registry, the gate's names and the user ids are read once,
 * then each user inside one REPEATABLE READ, READ ONLY transaction (its before
 * and after decisions both, from one snapshot); no token is resolved or
 * refreshed, and no vendor or plugin is called. The login email is read by a
 * plain select that throws on failure, never by the identity lookup, which
 * logs a failure with the user's id. The summary is counts only; no user id,
 * email, or token is ever printed, and a failed run prints one line naming
 * only the error's class.
 */

export const DIFFERENCE_KINDS = ["listed_before_only", "listed_now_only", "offered_services", "gate_outcome"] as const;
export type DifferenceKind = (typeof DIFFERENCE_KINDS)[number];

export type ZeroDiffSummary = {
  usersChecked: number;
  /** Users in the database when the run ended that it did not check (one
   * added while it ran). Read in a READ ONLY transaction after the last
   * user's comparison. */
  usersNotChecked: number;
  /** The rows of the active tools registry both listings were given. */
  registryToolsChecked: number;
  /** Tool names in the registry, active or not, of a restricted connector. */
  restrictedNamesFound: number;
  /** Whether the registry holds a gws_run row, active or not. */
  gwsRunFound: boolean;
  usersDiffering: number;
  differences: Record<DifferenceKind, number>;
  /** The approved difference: the users it touched and the items (listed
   * names and gate outcomes) it changed. */
  approved: { users: number; items: number };
  /** The users holding a connection row outside the personal space, and
   * those of them holding no personal one. Neither side reads those rows. */
  outsidePersonalSpace: { users: number; withoutPersonal: number };
  /** The rows outside the personal space that are not explained (their user
   * is no member of the organization, or the row is older than the
   * organization or than the membership), and the users holding them. One
   * is enough to fail the run. */
  unexplained: { rows: number; users: number };
};

type Decisions = { listed: Set<string>; offered: string[]; gates: Map<string, string> };

/** What the run reads once and hands every user's comparison. */
type RunReads = {
  gateNames: readonly string[];
  registry: readonly RegistryToolRow[];
  beforeRegistry: readonly before.BeforeRegistryRow[];
  allowlist: string;
};

/** The name standing for a vendor connector's tools: the listing would ask
 * that vendor for them, and this run asks nobody. */
const vendorName = (c: VendorConnector) => `${c.upstream.slug}${NAMESPACE_SEPARATOR}*`;

const vendorNamed: VendorRows = async (_db, _userId, c) => [
  { namespacedName: vendorName(c), description: "", schema: {}, requiredService: c.id, readOnlyHint: false, destructiveHint: true },
];

/** The user's login email by a plain read, once. Not the identity lookup,
 * which logs a failure with the user's id and carries on: here a failed
 * read throws, and the run stops with its own line. */
function emailReader(db: Database, userId: string): () => Promise<string | null> {
  let pending: Promise<string | null> | undefined;
  return () =>
    (pending ??= db
      .select({ email: users.email })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1)
      .then(([row]) => row?.email ?? null));
}

const textOf = (r: CallToolResult) => (r.content[0]?.type === "text" ? r.content[0].text : "refused");

const slugOf = (name: string) => {
  const at = name.indexOf(NAMESPACE_SEPARATOR);
  return at === -1 ? undefined : name.slice(0, at);
};

/**
 * The access gate's outcome for a name today, as the dispatch decides it:
 * gws_run's refusal, or, for a tool hidden from this caller, the
 * unknown-server answer the dispatch gives it at the server lookup. A hidden
 * superseded plugin's tool answers as it does for everyone (the dispatch's
 * superseded check comes first), so it passes the gate here as it did before.
 */
async function gateNow(db: Database, userId: string, name: string, view: AccessView): Promise<string> {
  const gate = await accessGate(db, userId, name, view);
  if ("refusal" in gate) return textOf(gate.refusal);
  return gate.hidden ? hiddenOutcome(name) : before.GATE_PASSED;
}

/** The outcome for a tool hidden from the caller, in the dispatch's words:
 * the unknown-server answer, or, for a superseded plugin's tool, the gate
 * passed. One function for both sides, so a tool the before rules hide
 * (`before.GATE_HIDDEN`) and one today's gate hides read the same. */
function hiddenOutcome(name: string): string {
  const slug = slugOf(name);
  return slug !== undefined && !supersededPlugin(slug) ? textOf(unknownServerResult(slug)) : before.GATE_PASSED;
}

async function decisionsNow(db: Database, userId: string, run: RunReads, email: () => Promise<string | null>): Promise<Decisions> {
  const entries = before.sessionEntries(BUILT_IN_TOOLS);
  // Two views, as the product builds them: the listing, the gate and the
  // offer decide with no built-ins; the built-in listing and lookup with
  // the session's own.
  const view = accessFor(db, userId, { email });
  const builtinView = accessFor(db, userId, { builtins: entries, email });
  const rows = await listUserToolRows(db, userId, { vendorRows: vendorNamed, registry: run.registry, view });
  const builtins = await visibleBuiltins(db, userId, entries, undefined, builtinView);
  const gates = new Map<string, string>();
  for (const name of run.gateNames) {
    if (await findVisibleBuiltin(db, userId, name, entries, builtinView)) gates.set(name, before.BUILTIN_RUNS);
    else gates.set(name, await gateNow(db, userId, name, view));
  }
  return {
    listed: new Set([...rows.map((r) => r.namespacedName), ...builtins.map((t) => t.definition.name)]),
    offered: [...(await offeredServiceIdsFor(db, userId, undefined, view))],
    gates,
  };
}

async function decisionsBefore(db: Database, userId: string, run: RunReads, email: () => Promise<string | null>): Promise<Decisions> {
  const entries = before.sessionEntries(BEFORE_BUILT_IN_TOOLS);
  const reads: before.BeforeReads = { allowlist: run.allowlist, registry: run.beforeRegistry, email };
  const rows = await before.listUserToolRows(db, userId, vendorNamed, reads);
  const builtins = await before.visibleBuiltins(db, userId, entries);
  const gates = new Map<string, string>();
  for (const name of run.gateNames) {
    const outcome = await before.gateOutcome(db, userId, name, entries, reads);
    gates.set(name, outcome === before.GATE_HIDDEN ? hiddenOutcome(name) : outcome);
  }
  return {
    listed: new Set([...rows.map((r) => r.namespacedName), ...builtins.map((t) => t.definition.name)]),
    offered: [...(await before.offeredServiceIdsFor(db, userId))],
    gates,
  };
}

/** The differences for one user: unexpected ones by kind, and the count of
 * approved items. */
async function compareUser(
  db: Database,
  userId: string,
  run: RunReads
): Promise<{ unexpected: Record<DifferenceKind, number>; approved: number; rows: ConnectionRowsBySpace }> {
  const email = emailReader(db, userId);
  const was = await decisionsBefore(db, userId, run, email);
  const now = await decisionsNow(db, userId, run, email);

  // The approved change, as the before rules fix it: the tools of the slugs
  // in APPROVED_HIDDEN_SLUGS are unknown to a user who is not staff, holder
  // or not. The staff fact is read here, not taken from the view under
  // comparison, so a staff user never has an approved difference, and the
  // slugs are a fixed list, so a connector restricted later shows as
  // unexpected.
  let staff: boolean | undefined;
  const approvedHidden = async (name: string) => {
    const slug = slugOf(name);
    if (slug === undefined || !before.APPROVED_HIDDEN_SLUGS.has(slug)) return false;
    staff ??= await isAdmin(db, userId);
    return !staff;
  };

  const unexpected = Object.fromEntries(DIFFERENCE_KINDS.map((k) => [k, 0])) as Record<DifferenceKind, number>;
  let approved = 0;
  for (const name of was.listed) {
    if (now.listed.has(name)) continue;
    if (await approvedHidden(name)) approved += 1;
    else unexpected.listed_before_only += 1;
  }
  for (const name of now.listed) if (!was.listed.has(name)) unexpected.listed_now_only += 1;
  if (JSON.stringify(was.offered) !== JSON.stringify(now.offered)) unexpected.offered_services += 1;
  for (const name of run.gateNames) {
    const a = was.gates.get(name);
    const b = now.gates.get(name);
    if (a === b) continue;
    const slug = slugOf(name);
    const unknownServer = slug === undefined ? undefined : textOf(unknownServerResult(slug));
    if (a === before.GATE_PASSED && b === unknownServer && (await approvedHidden(name))) approved += 1;
    else unexpected.gate_outcome += 1;
  }
  // The user's rows by space, from the snapshot the comparison read.
  return { unexpected, approved, rows: await connectionRowsBySpace(db, userId) };
}

/** Every tool name in the registry, active or not. */
async function registryNamesIn(db: Database): Promise<string[]> {
  const rows = await db.selectDistinct({ name: tools.namespacedName }).from(tools).orderBy(asc(tools.namespacedName));
  return rows.map((r) => r.name);
}

/** Every tool name the gate is asked about: each registry row, each
 * built-in, and each vendor connector's name. */
function gateNamesFrom(registryNames: readonly string[]): string[] {
  return [
    ...new Set([...registryNames, ...BUILT_IN_TOOLS.map((t) => t.definition.name), ...vendorConnectors().map(vendorName)]),
  ];
}

/** The run's limits, set by the command itself inside each transaction:
 * the driver ignores PGOPTIONS, and SET LOCAL holds through a
 * transaction-pooling endpoint, where a startup parameter may not. A
 * statement or lock wait past its limit raises an error, which stops the
 * run with its one failed line. */
export const STATEMENT_TIMEOUT = "30s";
export const LOCK_TIMEOUT = "5s";

/** How every transaction of the run is opened. REPEATABLE READ: one user's
 * before and after decisions are read in one transaction, so both sides see
 * the same snapshot, and a change committed while the user is compared
 * cannot show up on one side only as a false FAIL. */
export const RUN_TRANSACTION = { isolationLevel: "repeatable read", accessMode: "read only" } as const;

/** One REPEATABLE READ, READ ONLY transaction carrying the run's statement
 * and lock limits. */
export function readOnlyTransaction<T>(db: Database, fn: (tx: Database) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(sql.raw(`SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT}'`));
    await tx.execute(sql.raw(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`));
    return fn(tx as unknown as Database);
  }, RUN_TRANSACTION);
}

/** What the run reads once: the registry's names, the active registry by
 * each side's own query (each listing takes its side's read rather than
 * reading it per user), and the gws_run allowlist, which both sides judge
 * gws_run by and which the deploy hands the command when the gateway has
 * one. */
async function readRun(t: Database): Promise<{ run: RunReads; registryNames: string[] }> {
  const names = await registryNamesIn(t);
  return {
    registryNames: names,
    run: {
      gateNames: gateNamesFrom(names),
      registry: await readActiveRegistry(t),
      beforeRegistry: await before.readBeforeRegistry(t),
      allowlist: gwsRunAllowlistValue(),
    },
  };
}

/** Both sides' listed tool names for one user, read as the run reads them.
 * For the tests: the summary is counts only. */
export async function listedForUser(db: Database, userId: string): Promise<{ before: string[]; now: string[] }> {
  return readOnlyTransaction(db, async (t) => {
    const { run } = await readRun(t);
    const email = emailReader(t, userId);
    const was = await decisionsBefore(t, userId, run, email);
    const now = await decisionsNow(t, userId, run, email);
    return { before: [...was.listed].sort(), now: [...now.listed].sort() };
  });
}

export async function runZeroDiff(db: Database): Promise<ZeroDiffSummary> {
  // Read once for the whole run, and the users.
  const { run, registryNames, ids } = await readOnlyTransaction(db, async (t) => ({
    ...(await readRun(t)),
    ids: await t.select({ id: users.id }).from(users).orderBy(asc(users.id)),
  }));
  const summary: ZeroDiffSummary = {
    usersChecked: 0,
    usersNotChecked: 0,
    registryToolsChecked: run.registry.length,
    restrictedNamesFound: registryNames.filter((n) => {
      const slug = slugOf(n);
      return slug !== undefined && restrictedConnectorBySlug(slug) !== undefined;
    }).length,
    gwsRunFound: registryNames.includes(GWS_RUN_TOOL),
    usersDiffering: 0,
    differences: Object.fromEntries(DIFFERENCE_KINDS.map((k) => [k, 0])) as Record<DifferenceKind, number>,
    approved: { users: 0, items: 0 },
    outsidePersonalSpace: { users: 0, withoutPersonal: 0 },
    unexplained: { rows: 0, users: 0 },
  };
  const checked = new Set<string>();
  for (const { id } of ids) {
    const result = await readOnlyTransaction(db, (t) => compareUser(t, id, run));
    summary.usersChecked += 1;
    checked.add(id);
    let differing = false;
    for (const k of DIFFERENCE_KINDS) {
      summary.differences[k] += result.unexpected[k];
      if (result.unexpected[k] > 0) differing = true;
    }
    if (differing) summary.usersDiffering += 1;
    if (result.approved > 0) {
      summary.approved.users += 1;
      summary.approved.items += result.approved;
    }
    if (result.rows.outside > 0) {
      summary.outsidePersonalSpace.users += 1;
      if (result.rows.personal === 0) summary.outsidePersonalSpace.withoutPersonal += 1;
    }
    if (result.rows.unexplained > 0) {
      summary.unexplained.users += 1;
      summary.unexplained.rows += result.rows.unexplained;
    }
  }
  // Every user there now must have been checked: the count is the command's
  // own, read after the last comparison, so no caller has to say how many
  // users to expect.
  const now = await readOnlyTransaction(db, (t) => t.select({ id: users.id }).from(users));
  summary.usersNotChecked = now.filter(({ id }) => !checked.has(id)).length;
  return summary;
}

/** Why a run's PASS or FAIL cannot be trusted, or null when it can: no user
 * to check, a user it did not check, or a registry with nothing restricted
 * to compare. The reasons hold no digits: the host relays this line to a
 * public log. */
export function incompleteReason(s: ZeroDiffSummary): string | null {
  if (s.usersChecked === 0) return "no user to check";
  if (s.usersNotChecked > 0) return "not every user was checked";
  if (s.restrictedNamesFound === 0) return "no restricted tool in the registry";
  if (!s.gwsRunFound) return "no gws_run row in the registry";
  return null;
}

/** What fails a run that can be trusted: a user who differs unexpectedly,
 * or a row outside the personal space that is not explained. */
const failed = (s: ZeroDiffSummary) => s.usersDiffering > 0 || s.unexplained.rows > 0;

/** The summary as printed: counts only, then PASS, FAIL, or INCOMPLETE. The
 * two lines on rows outside the personal space come after every line that
 * was there before them, so no line moved, and the verdict stays last. */
export function formatSummary(s: ZeroDiffSummary): string[] {
  const reason = incompleteReason(s);
  return [
    `access zero-diff: users checked ${s.usersChecked}`,
    `access zero-diff: registry tools checked ${s.registryToolsChecked}`,
    `access zero-diff: restricted names found ${s.restrictedNamesFound}`,
    `access zero-diff: users differing ${s.usersDiffering}`,
    ...DIFFERENCE_KINDS.map((k) => `access zero-diff: unexpected ${k} ${s.differences[k]}`),
    `access zero-diff: approved restricted_connector_hidden users ${s.approved.users} items ${s.approved.items}`,
    `access zero-diff: outside personal space users ${s.outsidePersonalSpace.users} without personal connection ${s.outsidePersonalSpace.withoutPersonal}`,
    `access zero-diff: unexplained organization rows ${s.unexplained.rows} users ${s.unexplained.users}`,
    `access zero-diff: ${reason ? `INCOMPLETE (${reason})` : failed(s) ? "FAIL" : "PASS"}`,
  ];
}

/** 2 when the run cannot be trusted, else 1 when a user differs
 * unexpectedly or a row outside the personal space is not explained, and 0
 * when neither. */
export const exitCodeOf = (s: ZeroDiffSummary) => (incompleteReason(s) ? 2 : failed(s) ? 1 : 0);

/** The command takes no arguments: what counts as complete is its own
 * decision (`incompleteReason`), so nobody has to pass a user count. */
export const argumentsAccepted = (args: readonly string[]) => args.length === 0;

/** Where the command writes: the summary to `log`, a failed run's one line
 * to `error`. */
export type CommandOutput = { log: (line: string) => void; error: (line: string) => void };

/**
 * The command: run, print the summary, and answer the exit code; 2 when the
 * arguments are not understood, when the run itself fails (one line naming
 * only the error's class; a driver message can quote a statement), or when
 * its result cannot be trusted (`incompleteReason`).
 */
export async function zeroDiffCommand(
  db: Database,
  args: readonly string[] = [],
  out: CommandOutput = { log: (l) => console.log(l), error: (l) => console.error(l) }
): Promise<number> {
  if (!argumentsAccepted(args)) {
    out.error("access zero-diff: bad arguments (it takes none)");
    return 2;
  }
  let summary: ZeroDiffSummary;
  try {
    summary = await runZeroDiff(db);
  } catch (e) {
    out.error(`access zero-diff: failed (${errorClass(e)})`);
    return 2;
  }
  for (const line of formatSummary(summary)) out.log(line);
  return exitCodeOf(summary);
}
