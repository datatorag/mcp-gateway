/**
 * The registry tools the captured parity world leaves out, and what stops
 * that list from taking anything out of the comparison.
 *
 * `fixtures/parity-captured.json` holds the answers captured for a world
 * seeded from the registry snapshot as it was then. A tool added to the
 * snapshot since is not in that file, so the world is seeded without it
 * (`REGISTRY_TOOLS_ADDED_LATER`). Two rules keep the list honest:
 *
 * - every name on it is a tool in the registry snapshot, so a misspelled
 *   name, or one whose tool is gone, fails here;
 * - no name on it is a tool the captured file holds, so nothing that was
 *   captured can be left out of the comparison.
 *
 * And every snapshot tool is one or the other, in the file or on the list,
 * so a tool added to the snapshot fails here by name until it has its line.
 * None of this needs a database.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REGISTRY_CLASSIFICATION } from "../playground/registry-snapshot";
import { REGISTRY_TOOLS_ADDED_LATER, capturedSnapshot, laterToolProblems } from "./parity-capture-later-tools";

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

describe("the tools the captured parity world leaves out", () => {
  it("is a list of tool names, each once", () => {
    for (const name of REGISTRY_TOOLS_ADDED_LATER) {
      expect(typeof name, String(name)).toBe("string");
      expect(name, name).toMatch(/^[a-z]+(-[a-z]+)*__[a-z_]+$/);
    }
    expect(new Set(REGISTRY_TOOLS_ADDED_LATER).size).toBe(REGISTRY_TOOLS_ADDED_LATER.length);
  });

  it("names only tools the registry snapshot has: a misspelled or removed name fails", () => {
    expect(REGISTRY_TOOLS_ADDED_LATER.filter((name) => !SNAPSHOT.includes(name))).toEqual([]);
  });

  it("names no tool the captured file holds: nothing captured can be left out of the comparison", () => {
    const captured = capturedNames();
    expect(captured.size).toBeGreaterThan(100);
    expect(REGISTRY_TOOLS_ADDED_LATER.filter((name) => captured.has(name))).toEqual([]);
  });

  it("has no problem by its own rules, and the list is what the rules were asked about", () => {
    expect(laterToolProblems(REGISTRY_TOOLS_ADDED_LATER, SNAPSHOT, capturedNames())).toEqual([]);
  });

  it("every snapshot tool is in the captured file or on the list, so a new tool fails here until it has its line", () => {
    const captured = capturedNames();
    const neither = SNAPSHOT.filter((name) => !captured.has(name) && !REGISTRY_TOOLS_ADDED_LATER.includes(name));
    expect(neither).toEqual([]);
  });

  it("the world that is seeded is the snapshot without the list, in the snapshot's order", () => {
    const seeded = capturedSnapshot().map(([name]) => name);
    expect(seeded).toEqual(SNAPSHOT.filter((name) => !REGISTRY_TOOLS_ADDED_LATER.includes(name)));
    // Exactly the snapshot tools the captured file holds, no more and no fewer.
    const captured = capturedNames();
    expect(seeded.filter((name) => !captured.has(name))).toEqual([]);
    expect(SNAPSHOT.filter((name) => captured.has(name))).toEqual(seeded);
  });
});

describe("the rules can fail", () => {
  const snapshot = ["gws-mcp__docs_get", "gws-mcp__drive_trash_file", "gws-mcp__new_tool"];
  const captured = new Set(["gws-mcp__docs_get", "gws-mcp__drive_trash_file", "echo"]);

  it("accepts a tool that is in the snapshot and not in the captured file", () => {
    expect(laterToolProblems(["gws-mcp__new_tool"], snapshot, captured)).toEqual([]);
    expect(laterToolProblems([], snapshot, captured)).toEqual([]);
  });

  it("names a tool the snapshot does not have", () => {
    expect(laterToolProblems(["gws-mcp__new_tol"], snapshot, captured)).toEqual([
      "gws-mcp__new_tol is not a tool in the registry snapshot",
    ]);
  });

  it("names a tool the captured file holds", () => {
    expect(laterToolProblems(["gws-mcp__drive_trash_file"], snapshot, captured)).toEqual([
      "gws-mcp__drive_trash_file is in the captured file, so it cannot be left out of the captured world",
    ]);
    // A built-in the file holds is refused the same way, and is no snapshot tool either.
    expect(laterToolProblems(["echo"], snapshot, captured)).toEqual([
      "echo is not a tool in the registry snapshot",
      "echo is in the captured file, so it cannot be left out of the captured world",
    ]);
  });

  it("names a tool listed twice, and anything that is not a name", () => {
    expect(laterToolProblems(["gws-mcp__new_tool", "gws-mcp__new_tool"], snapshot, captured)).toEqual([
      "gws-mcp__new_tool is listed twice",
    ]);
    expect(laterToolProblems([["gws-mcp__new_tool", "write"] as unknown as string], snapshot, captured)).toEqual([
      "an entry is not a tool name",
    ]);
  });
});
