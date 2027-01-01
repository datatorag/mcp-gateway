/** A person's plan is written in one place. */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";

const SRC = path.join(process.cwd(), "src");
const WRITES_PLAN = /\.set\(\{[^}]*\bplan\b/;

it("users.plan is written by own-plan.ts alone", () => {
  const writers = readdirSync(SRC, { recursive: true, encoding: "utf8" })
    .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
    .filter((file) => WRITES_PLAN.test(readFileSync(path.join(SRC, file), "utf8")));
  expect(writers).toEqual([path.join("gateway", "billing", "own-plan.ts")]);
});
