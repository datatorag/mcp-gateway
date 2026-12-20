import { describe, expect, it } from "vitest";
import { BUILT_IN_TOOLS } from "./mcp-server";
import { ADMIN_ONLY_BUILTINS } from "./admin-builtins";
import { isRestricted } from "./access/visibility";

describe("the admin-only built-ins (SCRUM-431)", () => {
  it("are exactly the built-ins that are restricted", () => {
    const declared = BUILT_IN_TOOLS.filter((t) => isRestricted(t))
      .map((t) => t.definition.name)
      .sort();
    expect([...ADMIN_ONLY_BUILTINS].sort()).toEqual(declared);
    expect(declared.length).toBeGreaterThan(0);
  });
});
