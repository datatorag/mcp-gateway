/**
 * The rules of the code before the access view, kept as they stood so that
 * today's answers can be compared with them. They decide nothing in the
 * product. Two readers compare against them:
 *
 * - `access-parity.test.ts`, whose oracle they are, against a real Postgres;
 * - the zero-diff command (`zero-diff.ts`), against every user in the
 *   database.
 *
 * Each rule is a copy of the deciding code as it was before the access view
 * and the personal-space filter, with these changes only: exported where a
 * reader needs it; the vendor listing handed in (`vendorRows`); and the
 * inputs a caller hands in (`BeforeReads`): the gws_run allowlist as a
 * string, which the old code read from the environment itself (the caller
 * reads it once, through `gwsRunAllowlistValue`), and optionally the active
 * registry already read by `readBeforeRegistry` and a plain login email
 * read. The registries are today's entries carrying the `audience` key they
 * had then (`before-access-view-shapes.ts`).
 *
 * The helpers these copies share with today's code (`isAdmin`,
 * `launchedServiceIds`, `PLUGIN_SERVICE_MAP`, `supersededPlugin` and
 * `vendorConnectors`, `resolveUserEmail`, `GWS_RUN_TOOL`, `GWS_RUN_REFUSAL`,
 * and the built-in and connectable-service entries) are each pinned by the
 * answers captured from the code before the access view
 * (`fixtures/parity-captured.json`, compared by `parity-captured.test.ts`):
 * a change to any of them changes a captured answer and fails that test.
 *
 * Do not edit these rules to follow a change in the product: a difference
 * between them and today's code is what both readers exist to find. Two
 * exceptions are made here, each documented where it is made: the connected
 * set is read in the personal space only (`listConnectedServiceIds`), and a
 * plugin tool added since and named in `staff-plugin-tools-added-later.ts`
 * is read as staff only (`laterStaffToolHiddenFrom`).
 *
 * This module does not load, and so the zero-diff command does not run, when
 * a name on that list is a tool the captured answers hold, or is not
 * restricted to staff alone in today's restricted plugin tool table.
 */

import { and, eq, isNull } from "drizzle-orm";
import { connectedAccounts, mcpServers, serviceConnections, tools, type Database } from "@datatorag-mcp/db";
import { isAdmin } from "../admin";
import { GWS_RUN_REFUSAL } from "../gws-run-access";
import { launchedServiceIds } from "../service-launch";
import { PLUGIN_SERVICE_MAP } from "../service-token";
import { supersededPlugin, vendorConnectors } from "../upstream-tools";
import { resolveUserEmail } from "../user-email";
import { timed, type PhaseTimings } from "../mcp-timings";
import type { UserToolRow, VendorRows } from "../user-tools";
import { GWS_RUN_TOOL, RESTRICTED_PLUGIN_TOOLS } from "./restricted-tools";
import { BUILT_IN_TOOLS, CONNECTABLE_SERVICES } from "./before-access-view-shapes";
import { capturedSnapshot } from "./parity-capture-later-tools";
import { STAFF_PLUGIN_TOOLS_ADDED_LATER, declaredStaffOnly } from "./staff-plugin-tools-added-later";

export type BeforeBuiltins = typeof BUILT_IN_TOOLS;

/** What a caller hands the rules. The allowlist always: the old code read
 * GWS_RUN_ALLOWED_ACCOUNTS itself, and here the caller reads it, in one
 * place (`gwsRunAllowlistValue`). The zero-diff command also hands in one
 * registry read for its whole run and a plain email read that throws on
 * failure; the oracle reads those itself. */
export type BeforeReads = {
  allowlist: string;
  registry?: readonly BeforeRegistryRow[];
  email?: (db: Database, userId: string) => Promise<string | null>;
};

export type BeforeRegistryRow = {
  namespacedName: string;
  description: string | null;
  inputSchemaJson: unknown;
  readOnlyHint: boolean | null;
  destructiveHint: boolean | null;
  serverSlug: string;
};

/** The old listing's registry query: every enabled tool on an active server. */
export function readBeforeRegistry(db: Database): Promise<BeforeRegistryRow[]> {
  return db
    .select({
      namespacedName: tools.namespacedName,
      description: tools.description,
      inputSchemaJson: tools.inputSchemaJson,
      readOnlyHint: tools.readOnlyHint,
      destructiveHint: tools.destructiveHint,
      serverSlug: mcpServers.slug,
    })
    .from(tools)
    .innerJoin(mcpServers, eq(tools.mcpServerId, mcpServers.id))
    .where(and(eq(mcpServers.status, "active"), eq(tools.enabled, true)));
}

function allowedAccounts(list: string): Set<string> {
  return new Set(
    list
      .split(",")
      .map((e) => e.trim().toLowerCase())
      .filter((e) => e.length > 0)
  );
}

function gwsRunAllowedFor(email: string | null | undefined, list: string): boolean {
  if (!email) return false;
  return allowedAccounts(list).has(email.trim().toLowerCase());
}

/** The built-ins a signed-in `/mcp` session is built with: those for its
 * surface, and those available in this process. */
export function sessionEntries<T extends { surfaces?: readonly string[]; available?: () => boolean }>(entries: readonly T[]): T[] {
  return entries.filter((t) => (!t.surfaces || t.surfaces.includes("mcp")) && (!t.available || t.available()));
}

/**
 * The connected set, read in the personal space only: both reads carry
 * `organization_id IS NULL`, which the code these rules copy did not have.
 * This is the one exception in this file to "do not edit these rules".
 *
 * Why: when that code was written every connection row was personal, so a
 * user's rows and a user's personal rows were the same rows, and these rules
 * stand for what plain `/mcp` answered then. A row with an organization is no
 * part of that. Read by user alone, a service held only in an organization
 * is listed before and not now, and the zero-diff command fails on a user
 * for whom nothing at plain `/mcp` changed.
 *
 * The condition is written out, not taken from `space.ts`. That module is
 * the code under comparison: a condition shared with it would move both
 * sides together, and a filter that stopped excluding organization rows
 * would compare equal. Written out, a row with an organization that today's
 * code reads is listed now and not before, and today's code dropping a
 * personal row is listed before and not now
 * (`zero-diff.org-rows.db.test.ts` plants both). The comparison is of tool
 * names, as it always was: a row read wrongly beside a personal connection
 * to the same service lists the same names and is not seen here.
 *
 * What these rules no longer report: a row that should be personal and
 * carries an organization. Its user is listed less at plain `/mcp` than the
 * copied code listed them, and both sides agree. The zero-diff command
 * checks for that itself, apart from the comparison
 * (`before-access-view-space-check.ts`): a row outside the personal space
 * whose user is no member of its organization, or that is older than the
 * organization or than that membership, fails the run. That module lists
 * what a PASS still does not show; first on it is a member's own personal
 * row, made after they joined, wrongly given their organization.
 */
export async function listConnectedServiceIds(db: Database, userId: string): Promise<Set<string>> {
  const accountRows = await db
    .selectDistinct({ connectorType: connectedAccounts.connectorType })
    .from(connectedAccounts)
    .where(and(eq(connectedAccounts.userId, userId), isNull(connectedAccounts.organizationId)));
  const connected = new Set<string>();
  for (const row of accountRows) connected.add(row.connectorType);
  if (connected.size === 0) {
    const legacyRows = await db
      .selectDistinct({ service: serviceConnections.service })
      .from(serviceConnections)
      .where(and(eq(serviceConnections.userId, userId), isNull(serviceConnections.organizationId)));
    for (const row of legacyRows) connected.add(row.service);
  }
  return connected;
}

export async function listUserToolRows(
  db: Database,
  userId: string,
  vendorRows: VendorRows,
  reads: BeforeReads
): Promise<UserToolRow[]> {
  const [connectedServices, registeredTools] = await Promise.all([
    listConnectedServiceIds(db, userId),
    reads.registry ?? readBeforeRegistry(db),
  ]);

  const result: UserToolRow[] = [];
  for (const t of registeredTools) {
    if (supersededPlugin(t.serverSlug)) continue;
    const requiredService = PLUGIN_SERVICE_MAP[t.serverSlug];
    if (requiredService && !connectedServices.has(requiredService)) continue;
    if (await gwsRunHiddenFrom(db, userId, t.namespacedName, reads)) continue;
    if (await laterStaffToolHiddenFrom(db, userId, t.namespacedName)) continue;
    result.push({
      namespacedName: t.namespacedName,
      description: t.description ?? "",
      schema: (t.inputSchemaJson as Record<string, unknown>) ?? {
        type: "object" as const,
        properties: {},
      },
      requiredService,
      readOnlyHint: t.readOnlyHint,
      destructiveHint: t.destructiveHint,
    });
  }

  const rows = await Promise.all(
    vendorConnectors()
      .filter((c) => connectedServices.has(c.id))
      .map((c) => vendorRows(db, userId, c))
  );
  result.push(...rows.flat());
  return result;
}

export async function visibleBuiltins(
  db: Database,
  userId: string,
  entries: BeforeBuiltins = BUILT_IN_TOOLS,
  timing?: Pick<PhaseTimings, "adminMs">
): Promise<BeforeBuiltins> {
  if (!entries.some((t) => t.audience)) return entries;
  const admin = timing
    ? await timed(
        () => isAdmin(db, userId),
        (ms) => {
          timing.adminMs = ms;
        }
      )
    : await isAdmin(db, userId);
  return entries.filter((t) => !t.audience || admin);
}

async function findVisibleBuiltin(
  db: Database,
  userId: string,
  name: string,
  entries: BeforeBuiltins = BUILT_IN_TOOLS
): Promise<BeforeBuiltins[number] | undefined> {
  const entry = entries.find((t) => t.definition.name === name);
  if (!entry) return undefined;
  if (!entry.audience) return entry;
  return (await isAdmin(db, userId)) ? entry : undefined;
}

export async function offeredServiceIdsFor(
  db: Database,
  userId: string,
  timing?: Pick<PhaseTimings, "launchMs" | "adminMs">
): Promise<Set<string>> {
  const launched = timing
    ? await timed(
        () => launchedServiceIds(db),
        (ms) => {
          timing.launchMs = ms;
        }
      )
    : await launchedServiceIds(db);
  const gated = CONNECTABLE_SERVICES.filter((s) => s.audience === "admin" && launched.has(s.id));
  if (gated.length === 0) return launched;
  let admin = false;
  try {
    admin = timing
      ? await timed(
          () => isAdmin(db, userId),
          (ms) => {
            timing.adminMs = ms;
          }
        )
      : await isAdmin(db, userId);
  } catch {
    admin = false;
  }
  if (!admin) for (const s of gated) launched.delete(s.id);
  return launched;
}

async function gwsRunHiddenFrom(db: Database, userId: string, namespacedName: string, reads: BeforeReads): Promise<boolean> {
  if (namespacedName !== GWS_RUN_TOOL) return false;
  return !gwsRunAllowedFor(await (reads.email ?? resolveUserEmail)(db, userId), reads.allowlist);
}

/** A name on `STAFF_PLUGIN_TOOLS_ADDED_LATER` is a tool the captured answers
 * hold: one users had before the access view. The class name is all the
 * zero-diff command prints of it. */
export class LaterStaffPluginToolCaptured extends Error {
  override name = "LaterStaffPluginToolCaptured";
}

// These rules read a name on the list as staff only, and today's table can
// be made to say the same. For a tool users had, the two sides would then
// agree on a tool taken from every user who is not staff, and the zero-diff
// command would pass it. So the module does not load, whatever the table
// says, and the command gives no verdict.
//
// The captured file is not in what ships, so the names are read from the
// world it was captured from (`capturedSnapshot`): the registry snapshot
// without the tools added since, which `parity-capture-later-tools.test.ts`
// holds to exactly the snapshot tools the file holds. The file's other
// names are built-ins and names with no tool, none of them a registry tool.
const capturedTools = new Set(capturedSnapshot().map(([name]) => name));
const captured = STAFF_PLUGIN_TOOLS_ADDED_LATER.filter((name) => capturedTools.has(name));
if (captured.length > 0) {
  throw new LaterStaffPluginToolCaptured(
    `${captured.join(", ")}: on STAFF_PLUGIN_TOOLS_ADDED_LATER and a tool the captured answers hold (fixtures/parity-captured.json). ` +
      "A tool users had before the access view is never read as staff only: take its name off the list."
  );
}

/** A name on `STAFF_PLUGIN_TOOLS_ADDED_LATER` is not restricted to staff
 * alone in today's restricted plugin tool table. The class name is all the
 * zero-diff command prints of it. */
export class LaterStaffPluginToolNotRestricted extends Error {
  override name = "LaterStaffPluginToolNotRestricted";
}

// These rules read a name on the list as staff only. A name left there for
// a tool today's table does not restrict to staff alone would show as a
// difference only once the tool has a registry row, and only for a user it
// is listed to. So the module does not load, whatever the database holds,
// and the zero-diff command gives no verdict.
const notStaffOnly = STAFF_PLUGIN_TOOLS_ADDED_LATER.filter((name) => !declaredStaffOnly(RESTRICTED_PLUGIN_TOOLS.get(name)));
if (notStaffOnly.length > 0) {
  throw new LaterStaffPluginToolNotRestricted(
    `${notStaffOnly.join(", ")}: on STAFF_PLUGIN_TOOLS_ADDED_LATER and not restricted to staff alone in RESTRICTED_PLUGIN_TOOLS. ` +
      "A tool is released by taking its line out of the table and its name out of the list in one change."
  );
}

/**
 * The second exception in this file to "do not edit these rules": a plugin
 * tool added since and served to staff only
 * (`staff-plugin-tools-added-later.ts`, which says why and what a name there
 * lets pass). The code these rules copy restricted no plugin tool to staff,
 * so the rule is written here: a tool named there is unknown to a user who
 * is not staff, in the listing and at the gate. The role is read by these
 * rules themselves, not taken from the view under comparison, and a failed
 * read fails the decision.
 */
async function laterStaffToolHiddenFrom(db: Database, userId: string, namespacedName: string): Promise<boolean> {
  if (!STAFF_PLUGIN_TOOLS_ADDED_LATER.includes(namespacedName)) return false;
  return !(await isAdmin(db, userId));
}

/**
 * The one approved change, fixed: the server slugs whose tools became
 * unknown to every user who is not staff when the access view shipped. The
 * Brevo, Slack, and PostHog plugins, and PostHog's own vendor server. Written
 * out by name, not derived from today's connector declarations: a connector
 * restricted later must show as an unexpected difference, never as approved.
 */
export const APPROVED_HIDDEN_SLUGS: ReadonlySet<string> = new Set(["brevo-mcp", "slack-mcp", "posthog-mcp", "posthog"]);

/** What a call's gate gave when it stopped at neither the built-in lookup
 * nor a refusal: it went on to the allowance. */
export const GATE_PASSED = "passed the access gate";
export const BUILTIN_RUNS = "built-in runs";
/** What the gate gave for a tool hidden from this caller: a staff plugin
 * tool added later, for a user who is not staff. Each reader puts it in the
 * words today's dispatch answers a hidden tool with. */
export const GATE_HIDDEN = "hidden from this caller";

/** The access gate of a call, in the dispatch's order then: a built-in the
 * user may call runs, gws_run is refused to an account not on its list, and
 * every other name passes on to the allowance. A staff plugin tool added
 * later is hidden from a user who is not staff (`laterStaffToolHiddenFrom`). */
export async function gateOutcome(
  db: Database,
  userId: string,
  name: string,
  entries: BeforeBuiltins,
  reads: BeforeReads
): Promise<string> {
  if (await findVisibleBuiltin(db, userId, name, entries)) return BUILTIN_RUNS;
  if (await gwsRunHiddenFrom(db, userId, name, reads)) return GWS_RUN_REFUSAL;
  if (await laterStaffToolHiddenFrom(db, userId, name)) return GATE_HIDDEN;
  return GATE_PASSED;
}
