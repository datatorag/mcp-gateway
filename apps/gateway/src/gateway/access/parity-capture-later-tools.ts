import { REGISTRY_CLASSIFICATION } from "../playground/registry-snapshot";

/**
 * The registry tools that did not exist when the parity answers were
 * captured, by name.
 *
 * `fixtures/parity-captured.json` holds what the code before the access view
 * answered for a world seeded from the registry snapshot. The capture seeds
 * one row per snapshot tool, with fixture hints that follow each tool's
 * place in the list, so a tool added to the snapshot would change the
 * answers for every tool after it. The world is therefore seeded from the
 * snapshot WITHOUT the names here (`capturedSnapshot`), and stays the world
 * the file was captured from. A name is added in the change that adds its
 * tool to the snapshot.
 *
 * Names only, and two rules, held by `parity-capture-later-tools.test.ts`:
 *
 * - every name is a tool in the registry snapshot, so a misspelled name, or
 *   one whose tool is gone, fails;
 * - no name is a tool the captured file holds, so nothing that was captured
 *   can be taken out of the comparison by listing it here.
 *
 * What a name here gives up: that tool is in no captured answer. It is
 * still compared with the rules before the access view by
 * `access-parity.test.ts`, which seeds every snapshot tool.
 */
export const REGISTRY_TOOLS_ADDED_LATER: readonly string[] = ["gws-mcp__drive_delete_trashed_file"];

/** The registry snapshot as the captured world has it: every entry but the
 * tools added later, in the snapshot's own order. The rules before the
 * access view read it as the registry tools the captured file holds
 * (`before-access-view.ts`), since the file is not in what ships. */
export function capturedSnapshot(): ReadonlyArray<readonly [string, "read" | "write"]> {
  return REGISTRY_CLASSIFICATION.filter(([name]) => !REGISTRY_TOOLS_ADDED_LATER.includes(name));
}

/**
 * What is wrong with a list of tools added later, one line each, or nothing.
 * `snapshot` is the registry snapshot's names, and `captured` every tool
 * name the captured file holds.
 */
export function laterToolProblems(later: readonly string[], snapshot: readonly string[], captured: ReadonlySet<string>): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const name of later) {
    if (typeof name !== "string") {
      problems.push("an entry is not a tool name");
      continue;
    }
    if (seen.has(name)) {
      problems.push(`${name} is listed twice`);
      continue;
    }
    seen.add(name);
    if (!snapshot.includes(name)) problems.push(`${name} is not a tool in the registry snapshot`);
    if (captured.has(name)) problems.push(`${name} is in the captured file, so it cannot be left out of the captured world`);
  }
  return problems;
}
