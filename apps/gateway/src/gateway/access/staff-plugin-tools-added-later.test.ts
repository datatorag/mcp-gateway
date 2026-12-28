/**
 * The plugin tools the rules before the access view read as staff only, and
 * what stops that list from covering anything but a new tool kept from the
 * users who are not staff.
 *
 * - It holds names only.
 * - Every name is a tool in the registry snapshot and is restricted to staff
 *   alone in the restricted plugin tool table. A name that is neither, or
 *   only one of the two, fails here.
 * - No name is a tool the answers captured from the code before the access
 *   view hold, so a tool users had then can never be named.
 *
 * None of this needs a database. What the zero-diff command makes of the
 * list is in `zero-diff.later-plugin-tools.db.test.ts`.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REGISTRY_CLASSIFICATION } from "../playground/registry-snapshot";
import { GWS_RUN_TOOL, RESTRICTED_PLUGIN_TOOLS } from "./restricted-tools";
import { REGISTRY_TOOLS_ADDED_LATER } from "./parity-capture-later-tools";
import { STAFF_PLUGIN_TOOLS_ADDED_LATER, declaredStaffOnly, staffPluginToolProblems } from "./staff-plugin-tools-added-later";

type Captured = { users: Record<string, { toolsList: { tools?: { name: string }[] } | null; gate: Record<string, string> }> };

/** Every tool name the captured file holds: each user's listing, and each
 * name whose gate outcome was captured. */
function capturedNames(): Set<string> {
  const file = JSON.parse(readFileSync(join(__dirname, "fixtures", "parity-captured.json"), "utf8")) as Captured;
  const names = new Set<string>();
  for (const user of Object.values(file.users)) {
    for (const tool of user.toolsList?.tools ?? []) names.add(tool.name);
    for (const name of Object.keys(user.gate)) names.add(name);
  }
  return names;
}

const SNAPSHOT = REGISTRY_CLASSIFICATION.map(([name]) => name);
const DELETE = "gws-mcp__drive_delete_trashed_file";

describe("the staff plugin tools added later", () => {
  it("is a list of tool names and nothing else, each once", () => {
    expect(Array.isArray(STAFF_PLUGIN_TOOLS_ADDED_LATER)).toBe(true);
    for (const name of STAFF_PLUGIN_TOOLS_ADDED_LATER) {
      expect(typeof name, String(name)).toBe("string");
      expect(name, name).toMatch(/^[a-z]+(-[a-z]+)*__[a-z_]+$/);
    }
    expect(new Set(STAFF_PLUGIN_TOOLS_ADDED_LATER).size).toBe(STAFF_PLUGIN_TOOLS_ADDED_LATER.length);
  });

  it("names only tools the registry snapshot has: a misspelled or removed name fails", () => {
    expect(STAFF_PLUGIN_TOOLS_ADDED_LATER.filter((name) => !SNAPSHOT.includes(name))).toEqual([]);
  });

  it("names only tools the restricted plugin tool table restricts to staff alone", () => {
    for (const name of STAFF_PLUGIN_TOOLS_ADDED_LATER) {
      expect(RESTRICTED_PLUGIN_TOOLS.get(name), name).toEqual({ visibility: "restricted", entitledTo: ["staff"] });
    }
  });

  it("names no tool the captured file holds: a tool users had can never be named staff only", () => {
    const captured = capturedNames();
    expect(captured.size).toBeGreaterThan(100);
    expect(STAFF_PLUGIN_TOOLS_ADDED_LATER.filter((name) => captured.has(name))).toEqual([]);
    // The captured file holds the raw call, so the raw call can never be put here.
    expect(captured.has(GWS_RUN_TOOL)).toBe(true);
    // And every name is one the captured world leaves out, by that list's own rule.
    expect(STAFF_PLUGIN_TOOLS_ADDED_LATER.filter((name) => !REGISTRY_TOOLS_ADDED_LATER.includes(name))).toEqual([]);
  });

  it("has no problem by its own rules, asked of the real table, snapshot, and captured file", () => {
    expect(staffPluginToolProblems(STAFF_PLUGIN_TOOLS_ADDED_LATER, (name) => RESTRICTED_PLUGIN_TOOLS.get(name), SNAPSHOT, capturedNames())).toEqual([]);
  });

  it("is empty: no plugin tool is served to staff only, and the raw call is not on it", () => {
    expect(STAFF_PLUGIN_TOOLS_ADDED_LATER).toEqual([]);
    expect(STAFF_PLUGIN_TOOLS_ADDED_LATER).not.toContain(GWS_RUN_TOOL);
  });

  it("every plugin tool the table restricts to staff alone is on the list: the two are changed together", () => {
    const staffOnly = [...RESTRICTED_PLUGIN_TOOLS].filter(([, declared]) => declaredStaffOnly(declared)).map(([name]) => name);
    expect(staffOnly.sort()).toEqual([...STAFF_PLUGIN_TOOLS_ADDED_LATER].sort());
  });
});

/* The list is empty, so the real list proves no rule. These ask the rules of
 * the real table, snapshot, and captured file with a name that is not on the
 * list. */
describe("the rules, asked of the real table, snapshot, and captured file", () => {
  const problems = (later: readonly string[]) =>
    staffPluginToolProblems(later, (name) => RESTRICTED_PLUGIN_TOOLS.get(name), SNAPSHOT, capturedNames());

  it("refuse the delete for good of a trashed Drive item: it is a tool in the snapshot that everyone is served", () => {
    expect(SNAPSHOT).toContain(DELETE);
    expect(RESTRICTED_PLUGIN_TOOLS.has(DELETE)).toBe(false);
    expect(problems([DELETE])).toEqual([`${DELETE} is not restricted to staff alone in the restricted plugin tool table`]);
  });

  it("refuse the raw call: it is restricted to its allowlist, and the captured file holds it", () => {
    expect(problems([GWS_RUN_TOOL])).toEqual([
      `${GWS_RUN_TOOL} is not restricted to staff alone in the restricted plugin tool table`,
      `${GWS_RUN_TOOL} is in the captured file, so it is a tool users had and cannot be named staff only here`,
    ]);
  });

  it("refuse a name the snapshot does not have", () => {
    expect(problems(["gws-mcp__no_such_tool"])).toEqual([
      "gws-mcp__no_such_tool is not a tool in the registry snapshot",
      "gws-mcp__no_such_tool is not restricted to staff alone in the restricted plugin tool table",
    ]);
  });
});

describe("the rules can fail", () => {
  const snapshot = ["gws-mcp__docs_get", "gws-mcp__drive_trash_file", "gws-mcp__new_tool", "gws-mcp__other_new_tool"];
  const captured = new Set(["gws-mcp__docs_get", "gws-mcp__drive_trash_file", "gws-mcp__gws_run", "echo"]);
  const STAFF = { visibility: "restricted", entitledTo: ["staff"] } as const;
  const table = new Map<string, { visibility?: string; entitledTo?: readonly string[] }>([
    ["gws-mcp__new_tool", STAFF],
    ["gws-mcp__gws_run", { visibility: "restricted", entitledTo: ["env_allowlist"] }],
    ["gws-mcp__drive_trash_file", STAFF],
    ["gws-mcp__not_in_snapshot", STAFF],
  ]);
  const problems = (later: readonly string[]) => staffPluginToolProblems(later, (name) => table.get(name), snapshot, captured);

  it("accepts a new tool that is in the snapshot, restricted to staff alone, and not in the captured file", () => {
    expect(problems(["gws-mcp__new_tool"])).toEqual([]);
    expect(problems([])).toEqual([]);
  });

  it("names a tool that is in the snapshot and not restricted in the table", () => {
    expect(problems(["gws-mcp__other_new_tool"])).toEqual([
      "gws-mcp__other_new_tool is not restricted to staff alone in the restricted plugin tool table",
    ]);
  });

  it("names a tool that is restricted in the table and not in the snapshot", () => {
    expect(problems(["gws-mcp__not_in_snapshot"])).toEqual(["gws-mcp__not_in_snapshot is not a tool in the registry snapshot"]);
  });

  it("names a tool that is neither", () => {
    expect(problems(["gws-mcp__new_tol"])).toEqual([
      "gws-mcp__new_tol is not a tool in the registry snapshot",
      "gws-mcp__new_tol is not restricted to staff alone in the restricted plugin tool table",
    ]);
  });

  it("names a tool the captured file holds, though the table restricts it to staff", () => {
    expect(problems(["gws-mcp__drive_trash_file"])).toEqual([
      "gws-mcp__drive_trash_file is in the captured file, so it is a tool users had and cannot be named staff only here",
    ]);
  });

  it("names a tool restricted to anyone but staff alone", () => {
    // The raw call is restricted to its allowlist, which is not staff.
    expect(problems(["gws-mcp__gws_run"])).toEqual([
      "gws-mcp__gws_run is not a tool in the registry snapshot",
      "gws-mcp__gws_run is not restricted to staff alone in the restricted plugin tool table",
      "gws-mcp__gws_run is in the captured file, so it is a tool users had and cannot be named staff only here",
    ]);
    for (const declared of [
      undefined,
      {},
      { visibility: "restricted" },
      { visibility: "restricted", entitledTo: [] },
      { visibility: "restricted", entitledTo: ["env_allowlist"] },
      { visibility: "restricted", entitledTo: ["staff", "env_allowlist"] },
      { entitledTo: ["staff"] },
    ]) {
      expect(declaredStaffOnly(declared), JSON.stringify(declared)).toBe(false);
    }
    expect(declaredStaffOnly(STAFF)).toBe(true);
  });

  it("names a tool listed twice, and anything that is not a name", () => {
    expect(problems(["gws-mcp__new_tool", "gws-mcp__new_tool"])).toEqual(["gws-mcp__new_tool is listed twice"]);
    expect(problems([["gws-mcp__new_tool", "staff"] as unknown as string])).toEqual(["an entry is not a tool name"]);
    expect(problems([{ name: "gws-mcp__new_tool" } as unknown as string])).toEqual(["an entry is not a tool name"]);
  });
});
