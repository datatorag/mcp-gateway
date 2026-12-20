/**
 * The rules of the code before the access view, kept as they stood so that
 * today's answers can be compared with them. They decide nothing in the
 * product. Two readers compare against them:
 *
 * - `access-parity.test.ts`, whose oracle they are, against a real Postgres;
 * - the zero-diff command (`zero-diff.ts`), against every user in the
 *   database.
 *
 * Each rule is the deciding code as it was before the access view and the
 * personal-space filter, with these changes only: exported where a reader
 * needs it; the vendor listing handed in (`vendorRows`), and optionally the
 * active registry already read and a plain login email read (`BeforeReads`);
 * the registry read through `readActiveRegistry` (`user-tools.ts`, the same
 * query the listing always made); and the gws_run allowlist matched by
 * `gwsRunAllowedFor`
 * (`gws-run-access.ts`, which the access view did not change) rather than a
 * copy of it. The registries are today's entries carrying the `audience` key
 * they had then (`before-access-view-shapes.ts`).
 *
 * Do not edit these rules to follow a change in the product: a difference
 * between them and today's code is what both readers exist to find.
 */

import { eq } from "drizzle-orm";
import { connectedAccounts, serviceConnections, type Database } from "@datatorag-mcp/db";
import { isAdmin } from "../admin";
import { gwsRunAllowedFor, GWS_RUN_REFUSAL } from "../gws-run-access";
import { launchedServiceIds } from "../service-launch";
import { PLUGIN_SERVICE_MAP } from "../service-token";
import { supersededPlugin, vendorConnectors } from "../upstream-tools";
import { resolveUserEmail } from "../user-email";
import { timed, type PhaseTimings } from "../mcp-timings";
import { readActiveRegistry, type RegistryToolRow, type UserToolRow, type VendorRows } from "../user-tools";
import { GWS_RUN_TOOL } from "./restricted-tools";
import { BUILT_IN_TOOLS, CONNECTABLE_SERVICES } from "./before-access-view-shapes";

export type BeforeBuiltins = typeof BUILT_IN_TOOLS;

/** What a caller may hand the rules instead of what they read themselves:
 * the oracle hands in nothing; the zero-diff command hands in one registry
 * read for its whole run and a plain email read that throws on failure. */
export type BeforeReads = {
  registry?: readonly RegistryToolRow[];
  email?: (db: Database, userId: string) => Promise<string | null>;
};

/** The built-ins a signed-in `/mcp` session is built with: those for its
 * surface, and those available in this process. */
export function sessionEntries<T extends { surfaces?: readonly string[]; available?: () => boolean }>(entries: readonly T[]): T[] {
  return entries.filter((t) => (!t.surfaces || t.surfaces.includes("mcp")) && (!t.available || t.available()));
}

export async function listConnectedServiceIds(db: Database, userId: string): Promise<Set<string>> {
  const accountRows = await db
    .selectDistinct({ connectorType: connectedAccounts.connectorType })
    .from(connectedAccounts)
    .where(eq(connectedAccounts.userId, userId));
  const connected = new Set<string>();
  for (const row of accountRows) connected.add(row.connectorType);
  if (connected.size === 0) {
    const legacyRows = await db
      .selectDistinct({ service: serviceConnections.service })
      .from(serviceConnections)
      .where(eq(serviceConnections.userId, userId));
    for (const row of legacyRows) connected.add(row.service);
  }
  return connected;
}

export async function listUserToolRows(
  db: Database,
  userId: string,
  vendorRows: VendorRows,
  reads: BeforeReads = {}
): Promise<UserToolRow[]> {
  const [connectedServices, registeredTools] = await Promise.all([
    listConnectedServiceIds(db, userId),
    reads.registry ?? readActiveRegistry(db),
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

async function gwsRunHiddenFrom(db: Database, userId: string, namespacedName: string, reads: BeforeReads = {}): Promise<boolean> {
  if (namespacedName !== GWS_RUN_TOOL) return false;
  return !gwsRunAllowedFor(await (reads.email ?? resolveUserEmail)(db, userId));
}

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
  reads: BeforeReads = {}
): Promise<string> {
  if (await findVisibleBuiltin(db, userId, name, entries)) return BUILTIN_RUNS;
  if (await gwsRunHiddenFrom(db, userId, name, reads)) return GWS_RUN_REFUSAL;
  return GATE_PASSED;
}
