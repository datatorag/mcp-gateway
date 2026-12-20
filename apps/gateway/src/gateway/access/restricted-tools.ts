import type { VisibilityDecl } from "./visibility";

/**
 * The plugin tools that are restricted, by namespaced name. Every plugin
 * tool not named here is public. A plugin tool has no declaration of its own
 * in this repository (its row comes from the registry), so its visibility is
 * declared here, and the access view and the public surfaces read it from
 * this table rather than from a tool name written into their code.
 *
 * gws_run is the raw Google API fallback, for the accounts on the
 * environment allowlist only (SCRUM-419; see `gws-run-access.ts`).
 */

export const GWS_RUN_TOOL = "gws-mcp__gws_run";

/** A Map, so a tool named like an Object property is never found. */
export const RESTRICTED_PLUGIN_TOOLS: ReadonlyMap<string, VisibilityDecl> = new Map<string, VisibilityDecl>([
  [GWS_RUN_TOOL, { visibility: "restricted", entitledTo: ["env_allowlist"] }],
]);

const PUBLIC: VisibilityDecl = {};

/** The declaration of a plugin tool: its row in the table, else public. */
export function pluginToolVisibility(namespacedName: string): VisibilityDecl {
  return RESTRICTED_PLUGIN_TOOLS.get(namespacedName) ?? PUBLIC;
}
