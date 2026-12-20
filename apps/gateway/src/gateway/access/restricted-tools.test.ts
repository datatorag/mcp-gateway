import { describe, expect, it } from "vitest";
import { BUILT_IN_TOOLS } from "../mcp-server";
import { RESTRICTED_BUILTINS } from "./restricted-tools";
import { isRestricted } from "./visibility";

describe("the restricted built-ins by name (SCRUM-431)", () => {
  it("are exactly the built-ins that are restricted", () => {
    const declared = BUILT_IN_TOOLS.filter((t) => isRestricted(t))
      .map((t) => t.definition.name)
      .sort();
    expect([...RESTRICTED_BUILTINS].sort()).toEqual(declared);
    expect(declared.length).toBeGreaterThan(0);
  });
});
