import type { Database } from "@datatorag-mcp/db";
import { isAdmin } from "../admin";
import { gwsRunHiddenFrom } from "../gws-run-access";
import { timed, type PhaseTimings } from "../mcp-timings";
import { launchedServiceIds } from "../service-launch";
import { getConnectableService } from "@/app/dashboard/connections/service-registry";

/**
 * The one answer to "what may this user see and call" at plain `/mcp`.
 *
 * Every place that decides access asks the view: the tool listing
 * (`listUserToolRows`), the built-ins listed and callable
 * (`visibleBuiltins`, `findVisibleBuiltin`), the gate before a plugin tool's
 * allowance in the CallTool dispatch, the tool tester's listing and call,
 * and the connect surfaces (`offeredServiceIdsFor`, `serviceOfferedTo`, the
 * connect routes and the agent's `request_connection`, which read those two).
 *
 * It reads three facts: staff is `users.role` through `isAdmin`, the
 * gws_run allowlist is the environment through `gws-run-access.ts`, and a
 * connector's audience and launch come from the connector registry and its
 * `mcp_servers` row. Each read happens only when an answer needs it, at most
 * once per view, and a view lives for one request: nothing is cached across
 * requests, because a cached role is a revocation that does not take effect.
 */

export type ToolDecision = { state: "allowed" } | { state: "off" };

export type ConnectorDecision = { offered: boolean };

/** What the view needs to know of a built-in: its name and whether it is
 * for staff only. The session's own list is passed in, so the listing, the
 * call lookup and the view read one list. */
export type BuiltinAccess = { definition: { name: string }; audience?: "admin" };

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

  return {
    async connector(id) {
      const entry = getConnectableService(id);
      if (!entry) return NOT_OFFERED;
      // A service with no launch row is always launched and costs no query.
      if (entry.launchPluginSlug && !(await launched()).has(id)) return NOT_OFFERED;
      if (entry.audience !== "admin") return OFFERED;
      // Fails closed: a role that cannot be read is not staff.
      const isStaff = await staff().catch(() => false);
      return isStaff ? OFFERED : NOT_OFFERED;
    },

    async tool(namespacedName) {
      const builtin = builtins.find((t) => t.definition.name === namespacedName);
      if (builtin) {
        if (!builtin.audience) return ALLOWED;
        return (await staff()) ? ALLOWED : OFF;
      }
      return (await gwsRunHiddenFrom(db, userId, namespacedName)) ? OFF : ALLOWED;
    },
  };
}
