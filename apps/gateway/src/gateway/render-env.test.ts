import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { envSchema } from "@datatorag-mcp/config";

/* scripts/render-env.sh writes the gateway's env file from the parameter
 * store. It writes only declared names: the config schema's and those the
 * production compose file reads. The host copy runs without a checkout, so
 * the list lives in the script; this test holds it equal to its two sources.
 * Then the script itself runs against a stub `aws`. */

const REPO = path.resolve(process.cwd(), "../..");
const SCRIPT = path.join(REPO, "scripts/render-env.sh");
const script = readFileSync(SCRIPT, "utf8");
const compose = readFileSync(path.join(REPO, "docker/docker-compose.prod.yml"), "utf8");

const listed = () => {
  const block = script.match(/# BEGIN DECLARED NAMES[^\n]*\nDECLARED="\n([\s\S]*?)\n"\n# END DECLARED NAMES/);
  if (!block) throw new Error("render-env.sh has no declared-names block");
  return block[1].split("\n").filter(Boolean);
};

const declared = () =>
  [...new Set([...Object.keys(envSchema.shape), ...[...compose.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1])])].sort();

describe("render-env.sh's declared names", () => {
  it("are exactly the config schema's names and the compose file's, sorted", () => {
    expect(listed()).toEqual(declared());
  });
});

describe.skipIf(spawnSync("jq", ["--version"]).status !== 0)("render-env.sh against a stub aws", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "render-env-"));
  writeFileSync(path.join(dir, "aws"), '#!/bin/bash\ncat "$FAKE_SSM_JSON"\n');
  chmodSync(path.join(dir, "aws"), 0o755);
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  function render(parameters: Array<{ name: string; value: string }>, out: string) {
    const json = path.join(dir, `ssm-${Math.random().toString(36).slice(2)}.json`);
    writeFileSync(json, JSON.stringify({ Parameters: parameters.map((p) => ({ Name: `/p/${p.name}`, Value: p.value })) }));
    return spawnSync("bash", [SCRIPT, "/p", out], {
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, FAKE_SSM_JSON: json },
      encoding: "utf8",
    });
  }

  it("writes declared names, and leaves out and names any other", () => {
    const out = path.join(dir, "a.env");
    const r = render(
      [
        { name: "DATABASE_URL", value: "x" },
        { name: "SOMEONE_ELSES_KEY", value: "not-for-the-gateway" },
        { name: "not-an-env-name", value: "z" },
        { name: "SLACK_BOT_TOKEN", value: "a=b c" },
      ],
      out
    );
    expect(r.status).toBe(0);
    expect(readFileSync(out, "utf8")).toBe("DATABASE_URL=x\nSLACK_BOT_TOKEN=a=b c\n");
    expect(r.stderr).toContain("SOMEONE_ELSES_KEY");
    expect(r.stderr).toContain("not-an-env-name");
    expect(r.stderr).not.toContain("not-for-the-gateway");
  });

  it("refuses a value with a line break, keeps the old file, and names the parameter but not its value", () => {
    const out = path.join(dir, "b.env");
    writeFileSync(out, "OLD=1\n");
    for (const broken of ["first\nsecond", "first\r\nsecond"]) {
      const r = render(
        [
          { name: "DATABASE_URL", value: "x" },
          { name: "ANTHROPIC_API_KEY", value: broken },
        ],
        out
      );
      expect(r.status).toBe(1);
      expect(readFileSync(out, "utf8")).toBe("OLD=1\n");
      expect(r.stderr).toContain("ANTHROPIC_API_KEY");
      expect(r.stderr).not.toContain("second");
    }
  });

  it("refuses to write a file when nothing declared was read", () => {
    const out = path.join(dir, "c.env");
    writeFileSync(out, "OLD=1\n");
    const r = render([{ name: "SOMEONE_ELSES_KEY", value: "y" }], out);
    expect(r.status).toBe(1);
    expect(readFileSync(out, "utf8")).toBe("OLD=1\n");
  });

  it("leaves no temporary file behind", () => {
    expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("is valid bash", () => {
    expect(() => execFileSync("bash", ["-n", SCRIPT])).not.toThrow();
  });
});
