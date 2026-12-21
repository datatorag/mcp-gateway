import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

/**
 * Reading the gateway's own source in a test that pins where something may
 * be written. The files are parsed, so a rule sees code and never a comment.
 */

const GATEWAY = path.resolve(__dirname, "../..");

/** A file that runs around the gateway and not inside it. */
function isTestFile(file: string): boolean {
  return /\.test\.tsx?$/.test(file) || file.startsWith("src/test-utils/");
}

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return walk(full);
    return /\.tsx?$/.test(name) && !name.endsWith(".d.ts") ? [full] : [];
  });
}

export type SourceFile = { file: string; text: string };

/**
 * Every source file of the running gateway: all of `src/` and the `.ts`
 * files beside it (`server.ts`, `next.config.ts`), without tests and test
 * utilities. Paths are relative to `apps/gateway`, with forward slashes.
 */
export function applicationSources(): SourceFile[] {
  const top = readdirSync(GATEWAY)
    .filter((name) => /\.ts$/.test(name) && !name.endsWith(".d.ts"))
    .map((name) => path.join(GATEWAY, name));
  return [...top, ...walk(path.join(GATEWAY, "src"))]
    .map((full) => ({ full, file: path.relative(GATEWAY, full).split(path.sep).join("/") }))
    .filter(({ file }) => !isTestFile(file))
    .map(({ full, file }) => ({ file, text: readFileSync(full, "utf8") }));
}

/** The directories under `apps/gateway/src/app` at any depth, as the path
 * segments Next reads its routes from. */
export function appRouteDirectories(): string[] {
  const dirs = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const full = path.join(dir, name);
      return statSync(full).isDirectory() ? [full, ...dirs(full)] : [];
    });
  const app = path.join(GATEWAY, "src/app");
  return dirs(app).map((full) => path.relative(app, full).split(path.sep).join("/"));
}

export type Found = { line: number; text: string };

function parse(text: string): ts.SourceFile {
  return ts.createSourceFile("scanned.tsx", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
}

function found(source: ts.SourceFile, node: ts.Node): Found {
  return {
    line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
    text: node.getText(source),
  };
}

/**
 * Every piece of literal text in the code: strings, each piece of a
 * template, the text between JSX tags, and regular expressions (as their
 * source, with `\/` read as `/`). Comments are not code and are not here.
 */
export function literalsIn(text: string): Found[] {
  const source = parse(text);
  const out: Found[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node) || ts.isJsxText(node)) {
      out.push({ ...found(source, node), text: node.text });
    } else if (ts.isRegularExpressionLiteral(node)) {
      const pattern = node.text.slice(1, node.text.lastIndexOf("/"));
      out.push({ ...found(source, node), text: pattern.replace(/\\\//g, "/") });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

const REQUEST_NAME = /^_?(req|request)$/i;
const HOST_PROPERTIES = new Set(["hostname", "host", "subdomains"]);
const HOST_HEADERS = new Set(["host", "x-forwarded-host", ":authority"]);

/** The last name of `req`, `ctx.req`, or `this.request`. */
function lastName(node: ts.Expression): string | null {
  if (ts.isIdentifier(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  return null;
}

function isRequest(node: ts.Expression): boolean {
  const name = lastName(node);
  return name !== null && REQUEST_NAME.test(name);
}

/**
 * The places `text` reads which host a request was sent to:
 *
 *   - `req.hostname`, `req.host`, `req.subdomains`, on anything whose last
 *     name is `req` or `request`, and the same names destructured from one;
 *   - `<anything>.headers.host` and `<anything>.headers["host"]`;
 *   - `.get("host")` and `.header("host")`, and the same for
 *     `x-forwarded-host` and `:authority`, in any letter case;
 *   - `nextUrl.host` and `nextUrl.hostname`.
 *
 * `.hostname` of a parsed URL (`new URL(x).hostname`, `url.hostname`) is not
 * a read of the request's host and is not found.
 */
export function hostReadsIn(text: string): Found[] {
  const source = parse(text);
  const out: Found[] = [];
  const isHostHeader = (node: ts.Node | undefined) =>
    node !== undefined && ts.isStringLiteralLike(node) && HOST_HEADERS.has(node.text.toLowerCase());
  const visit = (node: ts.Node) => {
    if (ts.isPropertyAccessExpression(node)) {
      const name = node.name.text;
      const owner = node.expression;
      const onRequest = HOST_PROPERTIES.has(name) && isRequest(owner);
      const onHeaders = name === "host" && lastName(owner) === "headers";
      const onNextUrl = (name === "host" || name === "hostname") && lastName(owner) === "nextUrl";
      if (onRequest || onHeaders || onNextUrl) out.push(found(source, node));
    } else if (ts.isElementAccessExpression(node)) {
      if (lastName(node.expression) === "headers" && isHostHeader(node.argumentExpression)) out.push(found(source, node));
    } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      if ((method === "get" || method === "header") && isHostHeader(node.arguments[0])) out.push(found(source, node));
    } else if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && node.initializer) {
      if (isRequest(node.initializer)) {
        for (const element of node.name.elements) {
          const property = element.propertyName ?? element.name;
          if (ts.isIdentifier(property) && HOST_PROPERTIES.has(property.text)) out.push(found(source, element));
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}
