/**
 * The zero-diff command never prints its database credential, whatever is
 * wrong with it. The entry runs in a child process, as it runs on the host,
 * with a database URL carrying a marker where a password would be; nothing
 * the process writes, on either stream, may contain the marker. An unset or
 * empty URL is refused with a fixed line before anything else runs.
 *
 * The URLs are put together from parts so no file holds a credential-shaped
 * string.
 */
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const MARKER = "ZDMARKER123";
const GATEWAY = join(__dirname, "..", "..", "..");
const ENTRY = join("src", "gateway", "access", "zero-diff-cli.ts");

const url = (scheme: string, host: string) => [scheme, "://", "zd-user", ":", MARKER, "@", host].join("");

function run(databaseUrl: string | undefined) {
  const env = {} as NodeJS.ProcessEnv;
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && k !== "DATABASE_URL" && !k.startsWith("PG") && k !== "NODE_TLS_REJECT_UNAUTHORIZED") env[k] = v;
  }
  if (databaseUrl !== undefined) env.DATABASE_URL = databaseUrl;
  const child = spawnSync(process.execPath, ["--import", "tsx/esm", ENTRY], {
    cwd: GATEWAY,
    env,
    encoding: "utf8",
    timeout: 90_000,
  });
  return { code: child.status, out: child.stdout, err: child.stderr, all: `${child.stdout}\n${child.stderr}` };
}

const NOT_SET = "access zero-diff: DATABASE_URL is not set to a URL\n";

describe("the zero-diff entry", { timeout: 120_000 }, () => {
  it("refuses an unset URL with a fixed line and exit 2", () => {
    const r = run(undefined);
    expect(r.code).toBe(2);
    expect(r.out).toBe("");
    expect(r.err).toBe(NOT_SET);
  });

  it("refuses an empty URL with a fixed line and exit 2", () => {
    const r = run("");
    expect(r.code).toBe(2);
    expect(r.out).toBe("");
    expect(r.err).toBe(NOT_SET);
  });

  it.each([
    ["a value that is no URL", `not a url ${MARKER}`],
    ["a URL the driver cannot use", url("foo", "host")],
    ["a URL whose server does not answer", url("postgres", "127.0.0.1:1/zd")],
  ])("never prints the credential of %s, and exits 2", (_label, value) => {
    const r = run(value);
    expect(r.all).not.toContain(MARKER);
    expect(r.all).not.toContain("zd-user");
    expect(r.code).toBe(2);
    // One fixed line: the refusal, or a failure naming only an error class.
    expect(r.err).toMatch(/^access zero-diff: (DATABASE_URL is not set to a URL|failed \([A-Za-z0-9]+\))\n$/);
  });
});
