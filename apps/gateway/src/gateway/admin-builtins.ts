/**
 * The restricted built-in tools: the test runner's own (SCRUM-303), and the
 * scrape tools (SCRUM-510), all restricted to staff. `BUILT_IN_TOOLS` in
 * `mcp-server.ts` declares them `visibility: "restricted"`, and
 * `visibleBuiltins` hides them from everyone not entitled.
 *
 * The names are repeated here, in a module with no imports, so a public page
 * can leave them out without importing the MCP server (SCRUM-431).
 * `admin-builtins.test.ts` holds this list equal to the restricted entries,
 * so the two cannot drift.
 */
export const ADMIN_ONLY_BUILTINS: readonly string[] = ["tests_run", "tests_status", "tests_results", "scrape_fetch", "scrape_result"];
