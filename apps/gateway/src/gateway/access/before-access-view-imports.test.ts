/**
 * The before rules and the zero-diff command stay out of the gateway.
 *
 * The before registries throw when they are loaded with lists that
 * contradict each other or the registry, which is how the command stops with
 * no verdict. That is safe only while nothing the gateway serves from loads
 * them: imported by a product module, the same throw would stop the server.
 *
 * So, read from the source of every module under the gateway:
 *
 * - the four before modules are imported only by one another, by the
 *   command (`zero-diff.ts`), and by tests;
 * - the command is imported only by its entry (`zero-diff-cli.ts`), and
 *   there only by a dynamic import, inside the entry's guard, and by tests;
 * - the entry is imported only by tests.
 *
 * It reads import, export-from, dynamic import, and require with a written-
 * out path. A path put together at run time is not seen.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const GATEWAY = resolve(__dirname, "..", "..", "..");
const ACCESS = join(GATEWAY, "src", "gateway", "access");

const BEFORE = ["before-access-view", "before-access-view-shapes", "before-access-view-later-builtins", "before-access-view-space-check"].map((name) =>
  join(ACCESS, name)
);
const COMMAND = join(ACCESS, "zero-diff");
const ENTRY = join(ACCESS, "zero-diff-cli");

type Import = { path: string; dynamic: boolean };

/** Every module a source names, by written-out path. */
function importsIn(source: string): Import[] {
  const found: Import[] = [];
  const add = (pattern: RegExp, dynamic: boolean) => {
    for (const m of source.matchAll(pattern)) found.push({ path: m[1], dynamic });
  };
  add(/\b(?:import|export)\b[^"'`;()]*?\bfrom\s*["']([^"']+)["']/g, false);
  add(/\bimport\s*["']([^"']+)["']/g, false);
  add(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g, true);
  add(/\brequire\s*\(\s*["']([^"']+)["']\s*\)/g, false);
  return found;
}

/** A named path as a file path with no extension, or null for a package. */
function resolved(from: string, path: string): string | null {
  const target = path.startsWith(".") ? resolve(dirname(from), path) : path.startsWith("@/") ? join(GATEWAY, "src", path.slice(2)) : null;
  return target === null ? null : target.replace(/\.(?:[cm]?[jt]sx?)$/, "");
}

const SOURCE = /\.(?:[cm]?tsx?)$/;
const SKIPPED = new Set(["node_modules", ".next", "dist", ".turbo", "coverage"]);

function sourcesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (SKIPPED.has(name)) return [];
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourcesUnder(path);
    return SOURCE.test(name) ? [path] : [];
  });
}

const isTest = (file: string) => /\.test\.[cm]?tsx?$/.test(file);
const noExtension = (file: string) => file.replace(SOURCE, "");

/** Who imports any of `targets`, tests left out: the importing file, from
 * the gateway's root, and how each import is made. */
function importers(files: readonly { file: string; source: string }[], targets: readonly string[]) {
  const out: { file: string; dynamic: boolean }[] = [];
  for (const { file, source } of files) {
    if (isTest(file)) continue;
    for (const i of importsIn(source)) {
      const target = resolved(file, i.path);
      if (target !== null && targets.includes(target) && target !== noExtension(file)) out.push({ file: relative(GATEWAY, file), dynamic: i.dynamic });
    }
  }
  return out;
}

const read = () => sourcesUnder(GATEWAY).map((file) => ({ file, source: readFileSync(file, "utf8") }));
const fromGateway = (path: string) => relative(GATEWAY, `${path}.ts`);

describe("the before rules and the zero-diff command stay out of the gateway", () => {
  it("reads every way a module is named by a written-out path", () => {
    const source = [
      'import a from "./one";',
      'import { b } from "@/two";',
      'import type { C } from "../three";',
      'export * from "./four";',
      'export { d } from "./five";',
      'import "./six";',
      'const e = await import("./seven");',
      'type F = typeof import("./eight");',
      'const g = require("./nine");',
      'import {\n  h,\n  i,\n} from "./ten";',
    ].join("\n");
    expect(importsIn(source).map((i) => `${i.path}${i.dynamic ? " (dynamic)" : ""}`).sort()).toEqual(
      ["../three", "./eight (dynamic)", "./five", "./four", "./nine", "./one", "./seven (dynamic)", "./six", "./ten", "@/two"].sort()
    );
  });

  it("finds an importer among made-up files, by relative path and by alias, and passes over tests", () => {
    const files = [
      { file: join(GATEWAY, "src", "gateway", "product.ts"), source: 'import "./access/before-access-view-shapes";' },
      { file: join(GATEWAY, "src", "app", "page.tsx"), source: 'import { x } from "@/gateway/access/before-access-view";' },
      { file: join(GATEWAY, "server.ts"), source: 'const z = await import("./src/gateway/access/zero-diff");' },
      { file: join(ACCESS, "some.test.ts"), source: 'import "./before-access-view-shapes";' },
      { file: join(ACCESS, "other.ts"), source: 'import "./space";' },
    ];
    expect(importers(files, BEFORE).map((i) => i.file)).toEqual([join("src", "gateway", "product.ts"), join("src", "app", "page.tsx")]);
    expect(importers(files, [COMMAND])).toEqual([{ file: "server.ts", dynamic: true }]);
  });

  it("reads the gateway's sources, these modules among them", () => {
    const files = read().map((f) => noExtension(f.file));
    for (const module of [...BEFORE, COMMAND, ENTRY, join(GATEWAY, "server"), join(GATEWAY, "src", "gateway", "mcp-server")]) expect(files).toContain(module);
  });

  it("has the before modules imported only by one another and by the command", () => {
    const allowed = [...BEFORE, COMMAND].map(fromGateway);
    const others = importers(read(), BEFORE)
      .map((i) => i.file)
      .filter((file) => !allowed.includes(file));
    expect(
      others,
      `Imports a before module (before-access-view*.ts) from outside the zero-diff command: ${others.join(", ")}. ` +
        "Those modules throw when loaded with lists that contradict the registry, so a product module that imports one can stop the server. " +
        "Only the before modules themselves, zero-diff.ts, and tests may import them."
    ).toEqual([]);
  });

  it("has the command imported only by its entry, and there only inside the entry's guard", () => {
    const found = importers(read(), [COMMAND]);
    expect(
      found,
      "zero-diff.ts is imported somewhere other than by one dynamic import in zero-diff-cli.ts. " +
        "It loads the before modules, which throw at load: only the entry may import it, inside its guard, so a failed load prints the entry's one line and exits 2."
    ).toEqual([{ file: fromGateway(ENTRY), dynamic: true }]);
  });

  it("has the entry imported by nothing but tests", () => {
    expect(importers(read(), [ENTRY])).toEqual([]);
  });

  /* The list of staff plugin tools added later is read by the before rules
   * and by a module the gateway serves from (the status page's read model).
   * That is safe because it is names and a pure check: it imports nothing,
   * so it loads no before module, and it throws nothing at load. The throws
   * for a list that names a captured tool, or contradicts today's table, are
   * in `before-access-view.ts`. */
  it("lets the gateway read the list of staff plugin tools added later, which imports nothing and throws nothing", () => {
    const list = join(ACCESS, "staff-plugin-tools-added-later");
    expect(BEFORE).not.toContain(list);
    const source = readFileSync(`${list}.ts`, "utf8");
    expect(importsIn(source)).toEqual([]);
    expect(source).not.toMatch(/\bthrow\b/);
    const readers = importers(read(), [list]).map((i) => i.file).sort();
    expect(readers).toEqual([fromGateway(join(ACCESS, "before-access-view")), join("src", "lib", "status", "read-model.ts")].sort());
  });
});
