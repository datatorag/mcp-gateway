import type { Database } from "@datatorag-mcp/db";
import { isAdmin } from "../admin";
import { gwsRunAllowedFor, onEnvAllowlist } from "../gws-run-access";
import { timed, type PhaseTimings } from "../mcp-timings";
import { launchedServiceIds } from "../service-launch";
import { getConnectableService } from "@/app/dashboard/connections/service-registry";
import { listConnectedServiceIds } from "../connected-services";
import { pluginToolVisibility, restrictedConnectorBySlug } from "./restricted-tools";
import { isRestricted, type Entitlement, type VisibilityDecl } from "./visibility";

/**
 * The one answer to "what may this user see and call" at plain `/mcp`.
 *
 * Every place that decides access asks the view: the tool listing
 * (`listUserToolRows`), the built-ins listed and callable
 * (`visibleBuiltins`, `findVisibleBuiltin`), the gate before a plugin tool's
 * allowance in the CallTool dispatch (which the tool tester's call goes
 * through), the tool tester's listing, the suggestions' direct read
 * (`executeUserTool`), the connect surfaces (`offeredServiceIdsFor`,
 * `serviceOfferedTo`, the connect routes and the agent's
 * `request_connection`, which read those two), the skills' connected set
 * (`usableServices`: `skills_search`, `skills_get`, `prompts/get`, and
 * `createSchedule`), and the source of a file reference
 * (`sourceResolversFor`, which asks for the source's read tool).
 *
 * Every item declares its visibility in code (`visibility.ts`): a connector
 * in the connector registry, a built-in in its own entry, a plugin tool in
 * the restricted plugin tool table (`restricted-tools.ts`). A public item is
 * allowed or offered. A restricted item is allowed or offered only when one
 * of its `entitledTo` entries matches this user, and to nobody when it names
 * none. No entitlement is read from the database's entitlement rows.
 *
 * A restricted connector's tools are the connector's: `service(id)` and
 * `server(slug)` (its plugin's slug, or the vendor's slug where the vendor's
 * own server serves the tools) are off for every user who is not entitled to
 * it, whether or not they hold a connection, by the connector decision's own
 * entitlement resolution and with no launch read. Every tool named with an
 * off slug is off.
 *
 * It reads three facts: the `staff` entitlement is `users.role` through
 * `isAdmin`, the `env_allowlist` entitlement is the login email against the
 * environment through `gws-run-access.ts`, and a connector's launch is its
 * `mcp_servers` row. Each read happens only when an answer needs it, at most
 * once per view, and a view lives for one request: nothing is cached across
 * requests, because a cached role is a revocation that does not take effect.
 * A request that decides more than one thing hands one view to each, so the
 * role is read once per request (tools/list shares one between the built-ins
 * and the tool rows).
 */

export type ToolDecision = { state: "allowed" } | { state: "off" };

export type ConnectorDecision = { offered: boolean };

/** What the view needs to know of a built-in: its name and who it is for.
 * The session's own list is passed in, so the listing, the call lookup and
 * the view read one list. */
export type BuiltinAccess = { definition: { name: string } } & VisibilityDecl;

export interface AccessView {
  /** Whether a connectable service is offered to this user. */
  connector(id: string): Promise<ConnectorDecision>;
  /** Whether a connector's tools are this user's: off for a restricted
   * connector this user is not entitled to, allowed for every other id.
   * Reads no launch row. */
  service(id: string): Promise<ToolDecision>;
  /** `service` for the connector whose tools are named with this server
   * slug, matched exactly; allowed for a slug that is no restricted
   * connector's. */
  server(slug: string): Promise<ToolDecision>;
  /** A plugin tool by its namespaced name, or a built-in named in `builtins`. */
  tool(namespacedName: string): Promise<ToolDecision>;
}

export type AccessOptions = {
  /** The built-ins of this session. A name not in it is decided as a plugin
   * tool. */
  builtins?: readonly BuiltinAccess[];
  /** Receives how long the role read and the launch read took, when they
   * happen (the /mcp initialize and tools/list). The answers are the same
   * with or without it. */
  timing?: Pick<PhaseTimings, "adminMs" | "launchMs">;
  /** How the login email is read for the `env_allowlist` entitlement: the
   * identity lookup by default. The zero-diff command hands in a plain read
   * that throws on failure, so a failed read stops its run instead of being
   * logged. */
  email?: () => Promise<string | null>;
};

const ALLOWED: ToolDecision = { state: "allowed" };
const OFF: ToolDecision = { state: "off" };
const OFFERED: ConnectorDecision = { offered: true };
const NOT_OFFERED: ConnectorDecision = { offered: false };

/** A read made at most once, on first use, and timed into `record` when
 * given one. */
function once<T>(read: () => Promise<T>, record?: (ms: number) => void): () => Promise<T> {
  let pending: Promise<T> | undefined;
  return () => (pending ??= record ? timed(read, record) : read());
}

export function accessFor(db: Database, userId: string, opts: AccessOptions = {}): AccessView {
  const { builtins = [], timing, email } = opts;
  const staff = once(
    () => isAdmin(db, userId),
    timing &&
      ((ms) => {
        timing.adminMs = ms;
      })
  );
  const launched = once(
    () => launchedServiceIds(db),
    timing &&
      ((ms) => {
        timing.launchMs = ms;
      })
  );
  const allowlisted = once(async () => (email ? gwsRunAllowedFor(await email()) : onEnvAllowlist(db, userId)));
  const holds: Record<Entitlement, () => Promise<boolean>> = { staff, env_allowlist: allowlisted };

  /** Whether this user may have the item: public, or one of its
   * entitlements matches. Checked in declared order, stopping at the first
   * match, so an entitlement after a match is never read. */
  async function entitled(item: VisibilityDecl): Promise<boolean> {
    if (!isRestricted(item)) return true;
    for (const e of item.entitledTo ?? []) if (await holds[e]()) return true;
    return false;
  }

  async function service(id: string): Promise<ToolDecision> {
    const entry = getConnectableService(id);
    // A failed read fails the decision.
    return !entry || (await entitled(entry)) ? ALLOWED : OFF;
  }

  async function server(slug: string): Promise<ToolDecision> {
    const connector = restrictedConnectorBySlug(slug);
    return connector ? service(connector.id) : ALLOWED;
  }

  return {
    service,
    server,

    async connector(id) {
      const entry = getConnectableService(id);
      if (!entry) return NOT_OFFERED;
      // A service with no launch row is always launched and costs no query.
      if (entry.launchPluginSlug && !(await launched()).has(id)) return NOT_OFFERED;
      // Fails closed: an entitlement that cannot be read does not match.
      return (await entitled(entry).catch(() => false)) ? OFFERED : NOT_OFFERED;
    },

    async tool(namespacedName) {
      // A failed read fails the decision, as the listing always has.
      const builtin = builtins.find((t) => t.definition.name === namespacedName);
      if (builtin) return (await entitled(builtin)) ? ALLOWED : OFF;
      // A plugin tool is off when its server slug, the text before the first
      // `__`, is off.
      const at = namespacedName.indexOf("__");
      if (at !== -1 && (await server(namespacedName.slice(0, at))).state === "off") return OFF;
      return (await entitled(pluginToolVisibility(namespacedName))) ? ALLOWED : OFF;
    },
  };
}

/** The services in `connected` whose tools are this user's: a restricted
 * one only for a user entitled to it. For what RUNS or SCHEDULES (a skill
 * run's accounts, a schedule, a skill's run text): an entitlement that
 * cannot be read fails the operation, as every access decision does. */
export async function usableServices(connected: ReadonlySet<string>, view: Pick<AccessView, "service">): Promise<Set<string>> {
  const usable = new Set<string>();
  for (const id of connected) if ((await view.service(id)).state !== "off") usable.add(id);
  return usable;
}

/** `usableServices` for what is only SHOWN (the connections view,
 * `list_connected_accounts`, the skills page, the Agent page's first
 * render): it fails closed, so an entitlement that cannot be read hides that
 * service and the rest still render. Nothing that runs reads this. */
export async function displayableServices(connected: ReadonlySet<string>, view: Pick<AccessView, "service">): Promise<Set<string>> {
  const shown = new Set<string>();
  for (const id of connected) if ((await view.service(id).catch(() => OFF)).state !== "off") shown.add(id);
  return shown;
}

/**
 * The services this user has connected whose tools are theirs: what every
 * surface that says "connected" outside the tool list answers with (the
 * skills, the skills page, a schedule), so a user who is not entitled to a
 * restricted service is never told it is connected, or that a skill needing
 * it is runnable, when the run would not be handed its tools. Pass the
 * request's view when it decides anything else, so the role is read once.
 */
export async function listUsableServiceIds(
  db: Database,
  userId: string,
  view: Pick<AccessView, "service"> = accessFor(db, userId)
): Promise<Set<string>> {
  return usableServices(await listConnectedServiceIds(db, userId), view);
}

/** The accounts in `accounts` whose service's tools are this user's, for the
 * same reason: a run's account list and a skill's preface never name an
 * account of a restricted service to a user who is not entitled to it. */
export async function usableAccounts<T extends { connectorType: string }>(
  accounts: readonly T[],
  view: Pick<AccessView, "service">
): Promise<T[]> {
  const usable = await usableServices(new Set(accounts.map((a) => a.connectorType)), view);
  return accounts.filter((a) => usable.has(a.connectorType));
}

/** `usableAccounts` for what is only SHOWN, failing closed as
 * `displayableServices` does. */
export async function displayableAccounts<T extends { connectorType: string }>(
  accounts: readonly T[],
  view: Pick<AccessView, "service">
): Promise<T[]> {
  const shown = await displayableServices(new Set(accounts.map((a) => a.connectorType)), view);
  return accounts.filter((a) => shown.has(a.connectorType));
}
