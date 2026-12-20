import type { Database } from "@datatorag-mcp/db";
import { isAdmin } from "../admin";
import { onEnvAllowlist } from "../gws-run-access";
import { timed, type PhaseTimings } from "../mcp-timings";
import { launchedServiceIds } from "../service-launch";
import { getConnectableService } from "@/app/dashboard/connections/service-registry";
import { pluginToolVisibility } from "./restricted-tools";
import { isRestricted, type Entitlement, type VisibilityDecl } from "./visibility";

/**
 * The one answer to "what may this user see and call" at plain `/mcp`.
 *
 * Every place that decides access asks the view: the tool listing
 * (`listUserToolRows`), the built-ins listed and callable
 * (`visibleBuiltins`, `findVisibleBuiltin`), the gate before a plugin tool's
 * allowance in the CallTool dispatch (which the tool tester's call goes
 * through), the tool tester's listing, the suggestions' direct read
 * (`executeUserTool`), and the connect surfaces (`offeredServiceIdsFor`, `serviceOfferedTo`, the
 * connect routes and the agent's `request_connection`, which read those two).
 *
 * Every item declares its visibility in code (`visibility.ts`): a connector
 * in the connector registry, a built-in in its own entry, a plugin tool in
 * the restricted plugin tool table (`restricted-tools.ts`). A public item is
 * allowed or offered. A restricted item is allowed or offered only when one
 * of its `entitledTo` entries matches this user, and to nobody when it names
 * none. No entitlement is read from the database's entitlement rows.
 *
 * It reads three facts: the `staff` entitlement is `users.role` through
 * `isAdmin`, the `env_allowlist` entitlement is the login email against the
 * environment through `gws-run-access.ts`, and a connector's launch is its
 * `mcp_servers` row. Each read happens only when an answer needs it, at most
 * once per view, and a view lives for one request: nothing is cached across
 * requests, because a cached role is a revocation that does not take effect.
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
  const { builtins = [], timing } = opts;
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
  const allowlisted = once(() => onEnvAllowlist(db, userId));
  const holds: Record<Entitlement, () => Promise<boolean>> = { staff, env_allowlist: allowlisted };

  /** Whether this user may have the item: public, or one of its
   * entitlements matches. Checked in declared order, stopping at the first
   * match, so an entitlement after a match is never read. */
  async function entitled(item: VisibilityDecl): Promise<boolean> {
    if (!isRestricted(item)) return true;
    for (const e of item.entitledTo ?? []) if (await holds[e]()) return true;
    return false;
  }

  return {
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
      return (await entitled(builtin ?? pluginToolVisibility(namespacedName))) ? ALLOWED : OFF;
    },
  };
}
