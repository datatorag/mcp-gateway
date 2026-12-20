import type { Database } from "@datatorag-mcp/db";
import { isAdmin } from "../admin";
import { gwsRunHiddenFrom } from "../gws-run-access";
import { timed, type PhaseTimings } from "../mcp-timings";
import { launchedServiceIds } from "../service-launch";
import { getConnectableService } from "@/app/dashboard/connections/service-registry";

/**
 * The one answer to "what may this user see and call, in this space".
 *
 * Every place that decides access asks the view: the tool listing
 * (`listUserToolRows`), the built-ins listed and callable
 * (`visibleBuiltins`, `findVisibleBuiltin`), the gate before a plugin tool's
 * allowance in the CallTool dispatch, and the connect surfaces
 * (`offeredServiceIdsFor`, `serviceOfferedTo`, the connect routes and the
 * agent's `request_connection`, which read those two).
 *
 * The personal space (`orgId` null, plain `/mcp`) reads exactly the facts
 * those places read before the view existed, and nothing else: staff is
 * `users.role` through `isAdmin`, the gws_run allowlist is the environment
 * through `gws-run-access.ts`, and a connector's audience and launch come from
 * the connector registry and its `mcp_servers` row. Each read happens only
 * when an answer needs it, at most once per view, and a view lives for one
 * request: nothing is cached across requests, because a cached role is a
 * revocation that does not take effect.
 *
 * Any other space is refused: no code path builds one.
 */

/** A rule that allowed a tool. No rule exists in the personal space. */
export type RuleRef = { ruleId: string };

/** Another space of the caller's where a refused tool is allowed. */
export type OrgRef = { orgId: string; name: string };

export type ToolDecision =
  | { state: "allowed" | "ask"; via: RuleRef | "default" }
  | { state: "off"; hidden: boolean; reason: "not_entitled" | "ceiling" | "member_block" | "not_granted" };

export type ConnectorDecision = { offered: boolean; hidden: boolean };

/** What the view needs to know of a built-in: its name and whether it is
 * for staff only. The session's own list is passed in, so the listing, the
 * call lookup and the view read one list. */
export type BuiltinAccess = { definition: { name: string }; audience?: "admin" };

export interface AccessView {
  /** Null: the personal space. */
  orgId: string | null;
  /** Whether a connectable service is offered to this user here. */
  connector(id: string): Promise<ConnectorDecision>;
  /** A plugin tool by its namespaced name, or a built-in named in `builtins`. */
  tool(namespacedName: string): Promise<ToolDecision>;
  /** The caller's other spaces where the tool is allowed. Always none. */
  elsewhere(namespacedName: string): OrgRef[];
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

const ALLOWED: ToolDecision = { state: "allowed", via: "default" };
const NOT_ENTITLED: ToolDecision = { state: "off", hidden: true, reason: "not_entitled" };
const OFFERED: ConnectorDecision = { offered: true, hidden: false };
const NOT_OFFERED: ConnectorDecision = { offered: false, hidden: true };

export function accessFor(db: Database, userId: string, orgId: string | null, opts: AccessOptions = {}): AccessView {
  if (orgId !== null) throw new Error("accessFor: an organization space is not supported");
  const { builtins = [], timing } = opts;

  let staffRead: Promise<boolean> | undefined;
  const staff = () =>
    (staffRead ??= timing
      ? timed(
          () => isAdmin(db, userId),
          (ms) => {
            timing.adminMs = ms;
          }
        )
      : isAdmin(db, userId));

  let launchRead: Promise<Set<string>> | undefined;
  const launched = () =>
    (launchRead ??= timing
      ? timed(
          () => launchedServiceIds(db),
          (ms) => {
            timing.launchMs = ms;
          }
        )
      : launchedServiceIds(db));

  return {
    orgId,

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
        return (await staff()) ? ALLOWED : NOT_ENTITLED;
      }
      return (await gwsRunHiddenFrom(db, userId, namespacedName)) ? NOT_ENTITLED : ALLOWED;
    },

    elsewhere() {
      return [];
    },
  };
}
