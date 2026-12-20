import { asc, eq } from "drizzle-orm";
import { mcpServers, tools, users, type Database } from "@datatorag-mcp/db";
import { isAdmin } from "../admin";
import { listHeldServiceIds } from "../connected-services";
import { accessGateRefusal, BUILT_IN_TOOLS, findVisibleBuiltin, visibleBuiltins } from "../mcp-server";
import { NAMESPACE_SEPARATOR } from "../plugin-manager";
import { offeredServiceIdsFor } from "../service-launch";
import { vendorConnectors, type VendorConnector } from "../upstream-tools";
import { listUserToolRows, type UserToolRow } from "../user-tools";
import * as before from "./before-access-view";
import { BUILT_IN_TOOLS as BEFORE_BUILT_IN_TOOLS } from "./access-parity.main-shapes";
import { RESTRICTED_CONNECTOR_IDS, restrictedConnectorBySlug } from "./restricted-tools";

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
 * tools are not listed to, and are refused to, a holder who is not staff.
 * Every other difference is unexpected and fails the run.
 *
 * Read only: each user is read inside a READ ONLY transaction, no token is
 * resolved or refreshed, and no vendor or plugin is called. The summary is
 * counts only; no user id, email, or token is ever printed.
 */

export const DIFFERENCE_KINDS = ["listed_before_only", "listed_now_only", "offered_services", "gate_outcome"] as const;
export type DifferenceKind = (typeof DIFFERENCE_KINDS)[number];

export type ZeroDiffSummary = {
  usersChecked: number;
  usersDiffering: number;
  differences: Record<DifferenceKind, number>;
  /** The approved difference: the users it touched and the items (listed
   * names and gate outcomes) it changed. */
  approved: { users: number; items: number };
};

type Decisions = { listed: Set<string>; offered: string[]; gates: Map<string, string> };

/** The name standing for a vendor connector's tools: the listing would ask
 * that vendor for them, and this run asks nobody. */
const vendorName = (c: VendorConnector) => `${c.upstream.slug}${NAMESPACE_SEPARATOR}*`;

async function vendorNamed(_db: Database, _userId: string, c: VendorConnector): Promise<UserToolRow[]> {
  return [
    { namespacedName: vendorName(c), description: "", schema: {}, requiredService: c.id, readOnlyHint: false, destructiveHint: true },
  ];
}

/** The built-ins a signed-in `/mcp` session is built with. */
function sessionEntries<T extends { surfaces?: readonly string[]; available?: () => boolean }>(entries: readonly T[]): T[] {
  return entries.filter((t) => (!t.surfaces || t.surfaces.includes("mcp")) && (!t.available || t.available()));
}

async function decisionsNow(db: Database, userId: string, gateNames: readonly string[]): Promise<Decisions> {
  const entries = sessionEntries(BUILT_IN_TOOLS);
  const rows = await listUserToolRows(db, userId, vendorNamed);
  const builtins = await visibleBuiltins(db, userId, entries);
  const gates = new Map<string, string>();
  for (const name of gateNames) {
    if (await findVisibleBuiltin(db, userId, name, entries)) gates.set(name, before.BUILTIN_RUNS);
    else {
      const refused = await accessGateRefusal(db, userId, name);
      const text = refused?.content[0]?.type === "text" ? refused.content[0].text : undefined;
      gates.set(name, refused ? (text ?? "refused") : before.GATE_PASSED);
    }
  }
  return {
    listed: new Set([...rows.map((r) => r.namespacedName), ...builtins.map((t) => t.definition.name)]),
    offered: [...(await offeredServiceIdsFor(db, userId))],
    gates,
  };
}

async function decisionsBefore(db: Database, userId: string, gateNames: readonly string[]): Promise<Decisions> {
  const entries = sessionEntries(BEFORE_BUILT_IN_TOOLS);
  const rows = await before.listUserToolRows(db, userId, vendorNamed);
  const builtins = await before.visibleBuiltins(db, userId, entries);
  const gates = new Map<string, string>();
  for (const name of gateNames) gates.set(name, await before.gateOutcome(db, userId, name, entries));
  return {
    listed: new Set([...rows.map((r) => r.namespacedName), ...builtins.map((t) => t.definition.name)]),
    offered: [...(await before.offeredServiceIdsFor(db, userId))],
    gates,
  };
}

/** The differences for one user: unexpected ones by kind, and the count of
 * approved items. */
export async function compareUser(
  db: Database,
  userId: string,
  gateNames: readonly string[]
): Promise<{ unexpected: Record<DifferenceKind, number>; approved: number }> {
  const was = await decisionsBefore(db, userId, gateNames);
  const now = await decisionsNow(db, userId, gateNames);

  // The approved change applies to a holder, as token resolution holds a
  // connector, who is not staff.
  const held = await listHeldServiceIds(db, userId, RESTRICTED_CONNECTOR_IDS);
  let staff: boolean | undefined;
  const approvedHidden = async (name: string) => {
    const at = name.indexOf(NAMESPACE_SEPARATOR);
    const connector = at === -1 ? undefined : restrictedConnectorBySlug(name.slice(0, at));
    if (!connector || !held.has(connector.id)) return false;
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
  for (const name of gateNames) {
    const a = was.gates.get(name);
    const b = now.gates.get(name);
    if (a === b) continue;
    if (a === before.GATE_PASSED && b?.startsWith("Unknown tool: ") && (await approvedHidden(name))) approved += 1;
    else unexpected.gate_outcome += 1;
  }
  return { unexpected, approved };
}

/** Every tool name the gate is asked about: each registry row, each
 * built-in, and each vendor connector's name. */
async function gateNamesIn(db: Database): Promise<string[]> {
  const rows = await db
    .selectDistinct({ name: tools.namespacedName })
    .from(tools)
    .innerJoin(mcpServers, eq(tools.mcpServerId, mcpServers.id))
    .orderBy(asc(tools.namespacedName));
  return [
    ...new Set([
      ...rows.map((r) => r.name),
      ...BUILT_IN_TOOLS.map((t) => t.definition.name),
      ...vendorConnectors().map(vendorName),
    ]),
  ];
}

export async function runZeroDiff(db: Database): Promise<ZeroDiffSummary> {
  const gateNames = await gateNamesIn(db);
  const ids = await db.select({ id: users.id }).from(users).orderBy(asc(users.id));
  const summary: ZeroDiffSummary = {
    usersChecked: 0,
    usersDiffering: 0,
    differences: Object.fromEntries(DIFFERENCE_KINDS.map((k) => [k, 0])) as Record<DifferenceKind, number>,
    approved: { users: 0, items: 0 },
  };
  for (const { id } of ids) {
    const result = await db.transaction((tx) => compareUser(tx as unknown as Database, id, gateNames), {
      accessMode: "read only",
    });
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

/** The summary as printed: counts only. */
export function formatSummary(s: ZeroDiffSummary): string[] {
  return [
    `access zero-diff: users checked ${s.usersChecked}`,
    `access zero-diff: users differing ${s.usersDiffering}`,
    ...DIFFERENCE_KINDS.map((k) => `access zero-diff: unexpected ${k} ${s.differences[k]}`),
    `access zero-diff: approved restricted_connector_hidden users ${s.approved.users} items ${s.approved.items}`,
    `access zero-diff: ${s.usersDiffering === 0 ? "PASS" : "FAIL"}`,
  ];
}

/** 0 when no user differs unexpectedly, 1 otherwise. */
export const exitCodeOf = (s: ZeroDiffSummary) => (s.usersDiffering === 0 ? 0 : 1);

/** The command: run, print the summary, and answer the exit code. */
export async function zeroDiffCommand(db: Database, log: (line: string) => void = console.log): Promise<number> {
  const summary = await runZeroDiff(db);
  for (const line of formatSummary(summary)) log(line);
  return exitCodeOf(summary);
}
