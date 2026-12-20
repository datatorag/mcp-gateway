import type { VisibilityDecl } from "./visibility";

/**
 * The restricted tools by name, in a module that imports no MCP server, so a
 * public page can leave them out with no import of the dispatch (SCRUM-431).
 *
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

/** The restricted plugin tools' names: the rows every public read of the
 * tools table leaves out, for everyone, entitled or not. */
export const RESTRICTED_PLUGIN_TOOL_NAMES: readonly string[] = [...RESTRICTED_PLUGIN_TOOLS.keys()];

/**
 * The restricted built-ins: the test runner's own (SCRUM-303) and the scrape
 * tools (SCRUM-510), all restricted to staff. Each declares it on its own
 * entry in `BUILT_IN_TOOLS` (`mcp-server.ts`); the names are repeated here
 * so a public page needs no import of the MCP server, and
 * `restricted-tools.test.ts` holds this list equal to the restricted entries.
 */
export const RESTRICTED_BUILTINS: readonly string[] = ["tests_run", "tests_status", "tests_results", "scrape_fetch", "scrape_result"];

const PUBLIC: VisibilityDecl = {};

/** The declaration of a plugin tool: its row in the table, else public. */
export function pluginToolVisibility(namespacedName: string): VisibilityDecl {
  return RESTRICTED_PLUGIN_TOOLS.get(namespacedName) ?? PUBLIC;
}
