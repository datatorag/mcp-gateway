/**
 * The check on rows outside the personal space, without a database.
 *
 * It takes nothing from the code it sits beside: it imports the query
 * builder and the tables, and no module of the gateway. A condition taken
 * from today's code would move with it, and a wrong change there would
 * explain its own rows.
 *
 * And it fails closed on what a driver hands back: a row is personal only
 * when its organization is exactly null, and explained only when the answer
 * is exactly `true`. A driver that answered a boolean as text would
 * otherwise make every row read as explained, since any non-empty text is
 * truthy.
 *
 * What the check decides from real rows is tested against a real Postgres in
 * `zero-diff.space-rows.db.test.ts`.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Database } from "@datatorag-mcp/db";
import { connectionRowsBySpace, countBySpace } from "./before-access-view-space-check";

const source = readFileSync(join(__dirname, "before-access-view-space-check.ts"), "utf8");

/** A database whose every read answers `rows`, whatever was asked. */
function answering(rows: readonly unknown[]): Database {
  const chain: Record<string, unknown> = {};
  for (const step of ["from", "leftJoin"]) chain[step] = () => chain;
  chain.where = async () => rows;
  return { select: () => chain } as unknown as Database;
}

describe("the check on rows outside the personal space", () => {
  it("imports the query builder and the tables only", () => {
    const from = [...source.matchAll(/\bfrom\s+"([^"]+)"/g)].map((m) => m[1]);
    expect(from).toEqual(["drizzle-orm", "@datatorag-mcp/db"]);
    // No other way in: no dynamic import, no require.
    expect(source).not.toMatch(/\bimport\s*\(/);
    expect(source).not.toMatch(/\brequire\s*\(/);
  });

  it("counts real booleans as they read", () => {
    expect(
      countBySpace([
        { organizationId: null, explained: false },
        { organizationId: "an-organization", explained: true },
        { organizationId: "an-organization", explained: false },
      ])
    ).toEqual({ personal: 1, outside: 2, unexplained: 1 });
  });

  it.each([
    ["the text t", "t"],
    ["the text true", "true"],
    ["the text f", "f"],
    ["the text false", "false"],
    ["the number 1", 1],
    ["null", null],
    ["nothing", undefined],
    ["an object", {}],
  ])("counts a row answered as %s as unexplained", (_label, explained) => {
    expect(countBySpace([{ organizationId: "an-organization", explained }])).toEqual({ personal: 0, outside: 1, unexplained: 1 });
  });

  it.each([
    ["nothing", undefined],
    ["empty text", ""],
    ["the text null", "null"],
    ["false", false],
    ["zero", 0],
  ])("counts a row whose organization reads as %s as outside and unexplained, not as personal", (_label, organizationId) => {
    expect(countBySpace([{ organizationId, explained: false }])).toEqual({ personal: 0, outside: 1, unexplained: 1 });
  });

  it("fails closed through the read itself when the driver answers booleans as text", async () => {
    // One row in each table, each in an organization, each answered "f":
    // not explained. Read loosely, the text would count as explained.
    const asText = await connectionRowsBySpace(answering([{ organizationId: "an-organization", explained: "f" }]), "a-user");
    expect(asText).toEqual({ personal: 0, outside: 2, unexplained: 2 });
    // And answered "t": still not exactly true.
    const yesAsText = await connectionRowsBySpace(answering([{ organizationId: "an-organization", explained: "t" }]), "a-user");
    expect(yesAsText).toEqual({ personal: 0, outside: 2, unexplained: 2 });
    // The driver's real answers read as they are.
    const real = await connectionRowsBySpace(answering([{ organizationId: "an-organization", explained: true }, { organizationId: null, explained: false }]), "a-user");
    expect(real).toEqual({ personal: 2, outside: 2, unexplained: 0 });
  });
});
