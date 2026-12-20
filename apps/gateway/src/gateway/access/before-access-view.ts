/**
 * THE RULES OF THE CODE BEFORE THE ACCESS VIEW, kept as they stood so that
 * today's answers can be compared with them. Nothing in the product reads
 * this module: two readers do, and only to compare.
 *
 * - `access-parity.test.ts`, whose oracle these rules are, against a real
 *   Postgres;
 * - the production zero-diff command (`zero-diff.ts`), against every user in
 *   the database.
 *
 * Each function is the deciding code as it was before the access view and
 * the personal-space filter, with only these changes: `export` added, the
 * vendor's listing handed in by the caller (`vendorRows`), and the gws_run
 * allowlist read through `gwsRunAllowedFor` (`gws-run-access.ts`, which the
 * access view did not change) rather than a copy of it. The registries it
 * reads are today's entries carrying the `audience` key they had then
 * (`access-parity.main-shapes.ts`).
 *
 * Do not edit these rules to follow a change in the product: a difference
 * between them and today's code is what both readers exist to find.
 */

import { and, eq } from "drizzle-orm";
import { connectedAccounts, mcpServers, serviceConnections, tools, type Database } from "@datatorag-mcp/db";
import { isAdmin } from "../admin";
import { gwsRunAllowedFor, GWS_RUN_REFUSAL } from "../gws-run-access";
import { launchedServiceIds } from "../service-launch";
import { PLUGIN_SERVICE_MAP } from "../service-token";
import { supersededPlugin, vendorConnectors, type VendorConnector } from "../upstream-tools";
import { resolveUserEmail } from "../user-email";
import { timed, type PhaseTimings } from "../mcp-timings";
import type { UserToolRow } from "../user-tools";
import { GWS_RUN_TOOL } from "./restricted-tools";
import { BUILT_IN_TOOLS, CONNECTABLE_SERVICES } from "./access-parity.main-shapes";

export type BeforeBuiltins = typeof BUILT_IN_TOOLS;

/** One vendor connector's listed tools for this user. The caller decides
 * how they are found: the parity oracle asks a stubbed vendor, the zero-diff
 * command asks nobody. */
export type VendorRows = (db: Database, userId: string, connector: VendorConnector) => Promise<UserToolRow[]>;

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

export async function listUserToolRows(db: Database, userId: string, vendorRows: VendorRows): Promise<UserToolRow[]> {
  const [connectedServices, registeredTools] = await Promise.all([
    listConnectedServiceIds(db, userId),
    db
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
      .where(and(eq(mcpServers.status, "active"), eq(tools.enabled, true))),
  ]);

  const result: UserToolRow[] = [];
  for (const t of registeredTools) {
    if (supersededPlugin(t.serverSlug)) continue;
    const requiredService = PLUGIN_SERVICE_MAP[t.serverSlug];
    if (requiredService && !connectedServices.has(requiredService)) continue;
    if (await gwsRunHiddenFrom(db, userId, t.namespacedName)) continue;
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

export async function findVisibleBuiltin(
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

export async function gwsRunHiddenFrom(db: Database, userId: string, namespacedName: string): Promise<boolean> {
  if (namespacedName !== GWS_RUN_TOOL) return false;
  return !gwsRunAllowedFor(await resolveUserEmail(db, userId));
}

/** What a call's gate gave when it stopped at neither the built-in lookup
 * nor a refusal: it went on to the allowance. */
export const GATE_PASSED = "passed the access gate";
export const BUILTIN_RUNS = "built-in runs";

/** The access gate of a call, in the dispatch's order then: a built-in the
 * user may call runs, gws_run is refused to an account not on its list, and
 * every other name passes on to the allowance. */
export async function gateOutcome(db: Database, userId: string, name: string, entries: BeforeBuiltins): Promise<string> {
  if (await findVisibleBuiltin(db, userId, name, entries)) return BUILTIN_RUNS;
  if (await gwsRunHiddenFrom(db, userId, name)) return GWS_RUN_REFUSAL;
  return GATE_PASSED;
}
