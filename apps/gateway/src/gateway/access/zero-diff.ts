import { asc, eq, sql } from "drizzle-orm";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { tools, users, type Database } from "@datatorag-mcp/db";
import { accessGate, BUILT_IN_TOOLS, findVisibleBuiltin, unknownServerResult, visibleBuiltins } from "../mcp-server";
import { NAMESPACE_SEPARATOR } from "../plugin-manager";
import { offeredServiceIdsFor } from "../service-launch";
import { supersededPlugin, vendorConnectors, type VendorConnector } from "../upstream-tools";
import { listUserToolRows, readActiveRegistry, type RegistryToolRow, type VendorRows } from "../user-tools";
import { isAdmin } from "../admin";
import { gwsRunAllowedFor, gwsRunAllowlistValue } from "../gws-run-access";
import { accessFor, type AccessView } from "./access";
import type { Entitlement } from "./visibility";
import * as before from "./before-access-view";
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
 * One difference is approved and counted apart: a restricted connector's
 * tools (its plugin's and its vendor's stand-in) are unknown to every user
 * its entitlement does not admit (today, anyone not staff), holder or not:
 * listed before and not now, or a call that passed the gate before and now
 * gets the unknown-server answer. Staff have no approved difference.
 * Every other difference is unexpected and fails the run.
 *
 * Read only: the registry, the gate's names and the user ids are read once,
 * then each user inside a READ ONLY transaction; no token is resolved or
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
  const slug = slugOf(name);
  if (gate.hidden && slug !== undefined && !supersededPlugin(slug)) return textOf(unknownServerResult(slug));
  return before.GATE_PASSED;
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
  for (const name of run.gateNames) gates.set(name, await before.gateOutcome(db, userId, name, entries, reads));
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
): Promise<{ unexpected: Record<DifferenceKind, number>; approved: number }> {
  const email = emailReader(db, userId);
  const was = await decisionsBefore(db, userId, run, email);
  const now = await decisionsNow(db, userId, run, email);

  // The approved change: a restricted connector's tools are unknown to a
  // user none of the connector's own entitlements admits (today, anyone who
  // is not staff), holder or not. Judged from the connector's declaration
  // with the facts read here, not by the view under comparison, so a staff
  // user never has an approved difference.
  const facts: Record<Entitlement, () => Promise<boolean>> = {
    staff: () => isAdmin(db, userId),
    env_allowlist: async () => gwsRunAllowedFor(await email()),
  };
  const notEntitled = new Map<string, boolean>();
  const approvedHidden = async (name: string) => {
    const slug = slugOf(name);
    const connector = slug === undefined ? undefined : restrictedConnectorBySlug(slug);
    if (!connector) return false;
    if (!notEntitled.has(connector.id)) {
      let admitted = false;
      for (const e of connector.entitledTo ?? []) if (await facts[e]()) admitted = true;
      notEntitled.set(connector.id, !admitted);
    }
    return notEntitled.get(connector.id)!;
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
  return { unexpected, approved };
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

/** One READ ONLY transaction carrying the run's statement and lock limits. */
export function readOnlyTransaction<T>(db: Database, fn: (tx: Database) => Promise<T>): Promise<T> {
  return db.transaction(
    async (tx) => {
      await tx.execute(sql.raw(`SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT}'`));
      await tx.execute(sql.raw(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`));
      return fn(tx as unknown as Database);
    },
    { accessMode: "read only" }
  );
}

export async function runZeroDiff(db: Database): Promise<ZeroDiffSummary> {
  // Read once for the whole run: the registry's names, the active registry
  // by each side's own query (each listing takes its side's read rather than
  // reading it per user), the gws_run allowlist, and the users.
  const { run, registryNames, ids } = await readOnlyTransaction(db, async (t) => {
    const names = await registryNamesIn(t);
    return {
      registryNames: names,
      run: {
        gateNames: gateNamesFrom(names),
        registry: await readActiveRegistry(t),
        beforeRegistry: await before.readBeforeRegistry(t),
        allowlist: gwsRunAllowlistValue(),
      } satisfies RunReads,
      ids: await t.select({ id: users.id }).from(users).orderBy(asc(users.id)),
    };
  });
  const summary: ZeroDiffSummary = {
    usersChecked: 0,
    registryToolsChecked: run.registry.length,
    restrictedNamesFound: registryNames.filter((n) => {
      const slug = slugOf(n);
      return slug !== undefined && restrictedConnectorBySlug(slug) !== undefined;
    }).length,
    gwsRunFound: registryNames.includes(GWS_RUN_TOOL),
    usersDiffering: 0,
    differences: Object.fromEntries(DIFFERENCE_KINDS.map((k) => [k, 0])) as Record<DifferenceKind, number>,
    approved: { users: 0, items: 0 },
  };
  for (const { id } of ids) {
    const result = await readOnlyTransaction(db, (t) => compareUser(t, id, run));
    summary.usersChecked += 1;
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
  }
  return summary;
}

/** Why a run's PASS or FAIL cannot be trusted, or null when it can: fewer
 * users than the caller expected, or a registry with nothing restricted to
 * compare. */
export function incompleteReason(s: ZeroDiffSummary, minUsers: number): string | null {
  if (s.usersChecked < minUsers) return "fewer users than expected";
  if (s.restrictedNamesFound === 0) return "no restricted tool in the registry";
  if (!s.gwsRunFound) return "no gws_run row in the registry";
  return null;
}

/** The summary as printed: counts only, then PASS, FAIL, or INCOMPLETE. */
export function formatSummary(s: ZeroDiffSummary, minUsers: number): string[] {
  const reason = incompleteReason(s, minUsers);
  return [
    `access zero-diff: users checked ${s.usersChecked}`,
    `access zero-diff: registry tools checked ${s.registryToolsChecked}`,
    `access zero-diff: restricted names found ${s.restrictedNamesFound}`,
    `access zero-diff: users differing ${s.usersDiffering}`,
    ...DIFFERENCE_KINDS.map((k) => `access zero-diff: unexpected ${k} ${s.differences[k]}`),
    `access zero-diff: approved restricted_connector_hidden users ${s.approved.users} items ${s.approved.items}`,
    `access zero-diff: ${reason ? `INCOMPLETE (${reason})` : s.usersDiffering === 0 ? "PASS" : "FAIL"}`,
  ];
}

/** 2 when the run cannot be trusted, else 0 when no user differs
 * unexpectedly and 1 when one does. */
export const exitCodeOf = (s: ZeroDiffSummary, minUsers: number) =>
  incompleteReason(s, minUsers) ? 2 : s.usersDiffering === 0 ? 0 : 1;

/** The command's arguments: nothing, or `--expect-users-at-least N` with N
 * in digits. The least it accepts is 1: a run that read no user proves
 * nothing. Null for anything else. */
export function parseArgs(args: readonly string[]): { minUsers: number } | null {
  if (args.length === 0) return { minUsers: 1 };
  if (args.length === 2 && args[0] === "--expect-users-at-least" && /^\d{1,9}$/.test(args[1])) {
    return { minUsers: Math.max(1, Number(args[1])) };
  }
  return null;
}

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
  const parsed = parseArgs(args);
  if (!parsed) {
    out.error("access zero-diff: bad arguments (use --expect-users-at-least <digits>)");
    return 2;
  }
  let summary: ZeroDiffSummary;
  try {
    summary = await runZeroDiff(db);
  } catch (e) {
    out.error(`access zero-diff: failed (${errorClass(e)})`);
    return 2;
  }
  for (const line of formatSummary(summary, parsed.minUsers)) out.log(line);
  return exitCodeOf(summary, parsed.minUsers);
}
