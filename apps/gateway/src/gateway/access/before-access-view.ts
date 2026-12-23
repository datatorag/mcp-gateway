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
 * between them and today's code is what both readers exist to find. One
 * exception is made here, and documented where it is made: the connected set
 * is read in the personal space only (`listConnectedServiceIds`).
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
import { GWS_RUN_TOOL } from "./restricted-tools";
import { BUILT_IN_TOOLS, CONNECTABLE_SERVICES } from "./before-access-view-shapes";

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

/** The access gate of a call, in the dispatch's order then: a built-in the
 * user may call runs, gws_run is refused to an account not on its list, and
 * every other name passes on to the allowance. */
export async function gateOutcome(
  db: Database,
  userId: string,
  name: string,
  entries: BeforeBuiltins,
  reads: BeforeReads
): Promise<string> {
  if (await findVisibleBuiltin(db, userId, name, entries)) return BUILTIN_RUNS;
  if (await gwsRunHiddenFrom(db, userId, name, reads)) return GWS_RUN_REFUSAL;
  return GATE_PASSED;
}
