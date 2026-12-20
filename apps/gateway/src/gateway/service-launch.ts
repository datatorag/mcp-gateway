import { and, eq, inArray } from "drizzle-orm";
import type { Database } from "@datatorag-mcp/db";
import { mcpServers } from "@datatorag-mcp/db";
import type { PhaseTimings } from "./mcp-timings";
import { accessFor } from "./access/access";
import {
  ALWAYS_OFFERED_SERVICE_IDS,
  CONNECTABLE_SERVICES,
  getConnectableService,
} from "@/app/dashboard/connections/service-registry";

/** The services whose launch waits on their plugin's registry row, in
 * registry order. */
const LAUNCH_GATED = CONNECTABLE_SERVICES.filter((s) => s.launchPluginSlug);

/**
 * Which connectable services may be offered right now (SCRUM-366).
 *
 * A service whose registry entry names a `launchPluginSlug` is launched when
 * that plugin's `mcp_servers` row exists with status active, which is the same
 * condition the tool listing already joins on: until then the user would
 * connect a service with no tools. Every other service is always launched and
 * costs no query.
 *
 * Read on every surface that offers a connect (the dashboard cards and the
 * agent's empty state through the connections view, the service detail page,
 * the agent's `request_connection`) and by the connect route itself, so a
 * service appears everywhere at once when its row is activated, with no
 * deploy.
 *
 * Fails CLOSED: if the registry cannot be read, the gated services are left
 * out and the others are still offered.
 */
export async function launchedServiceIds(db: Database): Promise<Set<string>> {
  const launched = new Set(ALWAYS_OFFERED_SERVICE_IDS);
  if (LAUNCH_GATED.length === 0) return launched;
  try {
    const rows = await db
      .select({ slug: mcpServers.slug })
      .from(mcpServers)
      .where(
        and(
          eq(mcpServers.status, "active"),
          inArray(
            mcpServers.slug,
            LAUNCH_GATED.map((s) => s.launchPluginSlug!)
          )
        )
      );
    const active = new Set(rows.map((r) => r.slug));
    for (const s of LAUNCH_GATED) {
      if (active.has(s.launchPluginSlug!)) launched.add(s.id);
    }
  } catch (err) {
    console.warn(
      "[service-launch] registry read failed, offering ungated services only:",
      err instanceof Error ? err.name : "unknown"
    );
  }
  return launched;
}

/** Whether one service may be offered and connected. False for an id that is
 * not a connectable service. */
export async function isServiceLaunched(
  db: Database,
  serviceId: string
): Promise<boolean> {
  const entry = getConnectableService(serviceId);
  if (!entry) return false;
  if (!entry.launchPluginSlug) return true;
  return (await launchedServiceIds(db)).has(serviceId);
}

/** Every connectable service, in the order `launchedServiceIds` adds them. */
const LAUNCH_ORDER: readonly string[] = [...ALWAYS_OFFERED_SERVICE_IDS, ...LAUNCH_GATED.map((s) => s.id)];

/**
 * The launched services this user may be offered (SCRUM-468): the launch gate
 * above, and each service's visibility and entitlements, as the access view
 * decides (access/access.ts). Every surface that offers a connect to a known
 * user reads this, and the connect routes read `serviceOfferedTo`, so the
 * listing and the route cannot disagree. Fails closed like the gate: an
 * entitlement that cannot be read does not match.
 *
 * In the launch set's order: the always-offered services, then the gated
 * ones in registry order.
 *
 * `timing` (the /mcp initialize only) receives how long the launch read
 * took and, when the role was read, how long that took; the answer is the
 * same with or without it.
 */
export async function offeredServiceIdsFor(
  db: Database,
  userId: string,
  timing?: Pick<PhaseTimings, "launchMs" | "adminMs">
): Promise<Set<string>> {
  const view = accessFor(db, userId, { timing });
  const offered = new Set<string>();
  for (const id of LAUNCH_ORDER) {
    if ((await view.connector(id)).offered) offered.add(id);
  }
  return offered;
}

/** Whether one service may be offered to, and connected by, this user. */
export async function serviceOfferedTo(db: Database, serviceId: string, userId: string): Promise<boolean> {
  return (await accessFor(db, userId).connector(serviceId)).offered;
}
