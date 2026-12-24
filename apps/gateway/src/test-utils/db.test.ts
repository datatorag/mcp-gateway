import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** When set, stands in for `docker info`: given the time the ask was allowed,
 * it returns for an answer or throws what the real call throws. Null runs the
 * real command. */
const docker = vi.hoisted(() => ({ ask: null as ((timeoutMs: number) => void) | null }));
/** What the helper wrote straight to stderr. It does not go through the
 * console, which the test runner keeps for itself. */
const stderrLines = vi.hoisted(() => [] as string[]);
vi.mock("node:fs", async (orig) => {
  const real = await orig<typeof import("node:fs")>();
  return {
    ...real,
    writeSync: (fd: number, text: string) => (fd === 2 ? stderrLines.push(text) : real.writeSync(fd, text)),
  };
});
vi.mock("node:child_process", async (orig) => {
  const real = await orig<typeof import("node:child_process")>();
  return {
    ...real,
    execSync: (command: string, options: { timeout: number }) =>
      docker.ask ? docker.ask(options.timeout) : real.execSync(command, options),
  };
});

/** What `execSync` throws when the command outlives its timeout. */
const ranOutOfTime = () => Object.assign(new Error("spawnSync /bin/sh ETIMEDOUT"), { code: "ETIMEDOUT" });
/** What it throws when the command is missing or the daemon is down. */
const refused = () => Object.assign(new Error("Command failed: docker info"), { status: 1 });

/** The helper as a process that has said nothing yet: its one line is said
 * once per process, so each case loads its own copy. */
async function freshHelper() {
  vi.resetModules();
  return (await import("./db")).isDockerAvailable;
}

describe("isDockerAvailable", () => {
  beforeEach(() => {
    docker.ask = null;
    stderrLines.length = 0;
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  const said = () => [...stderrLines];

  // No Docker is stopped for these two: DOCKER_HOST names a socket that does
  // not exist, so the real `docker info` fails here the way it does with the
  // daemon down (and the same way on a machine with no docker command).
  describe("with no daemon to reach", () => {
    it("reports unavailable, so a file run by hand skips its database suites, and says so once", async () => {
      vi.stubEnv("DOCKER_HOST", "unix:///nonexistent.sock");
      vi.stubEnv("GATE_REQUIRE_DB", "");
      const isDockerAvailable = await freshHelper();
      expect(isDockerAvailable()).toBe(false);
      // A file with several database suites asks once for each.
      expect(isDockerAvailable()).toBe(false);
      expect(said()).toHaveLength(1);
      // Names the file, that a skip is not a pass, and how to require it.
      expect(said()[0]).toMatch(/NOT RUN[^]*src\/test-utils\/db\.test\.ts is SKIPPED[^]*has not passed[^]*GATE_REQUIRE_DB=1/);
    });

    it("throws when the gate requires the database, naming the cause and the remedy", async () => {
      vi.stubEnv("DOCKER_HOST", "unix:///nonexistent.sock");
      vi.stubEnv("GATE_REQUIRE_DB", "1");
      const isDockerAvailable = await freshHelper();
      expect(() => isDockerAvailable()).toThrow(/Docker[^]*Start Docker and run it again/);
    });
  });

  describe("with a daemon that is slow to answer", () => {
    it("asks once more, longer, and runs the suites when that is answered: a slow answer is never a skip", async () => {
      vi.stubEnv("GATE_REQUIRE_DB", "");
      const allowed: number[] = [];
      docker.ask = (timeoutMs) => {
        allowed.push(timeoutMs);
        if (allowed.length === 1) throw ranOutOfTime();
      };
      const isDockerAvailable = await freshHelper();
      expect(isDockerAvailable()).toBe(true);
      expect(allowed).toEqual([2_000, 15_000]);
      expect(said()).toEqual([]);
    });

    it("throws when the second ask runs out of time too: the suites did not run, and that is not reported as a skip", async () => {
      vi.stubEnv("GATE_REQUIRE_DB", "");
      let asks = 0;
      docker.ask = () => {
        asks += 1;
        throw ranOutOfTime();
      };
      const isDockerAvailable = await freshHelper();
      expect(() => isDockerAvailable()).toThrow(/did not answer within 2 seconds, nor within 15 more[^]*not reported as skipped/);
      expect(asks).toBe(2);
      expect(said()).toEqual([]);
    });

    it("is not asked twice when the first ask is refused: no Docker answers at once", async () => {
      vi.stubEnv("GATE_REQUIRE_DB", "");
      let asks = 0;
      docker.ask = () => {
        asks += 1;
        throw refused();
      };
      const isDockerAvailable = await freshHelper();
      expect(isDockerAvailable()).toBe(false);
      expect(asks).toBe(1);
      expect(said()).toHaveLength(1);
    });

    it("gets one long ask when the gate requires the database, and a throw when that runs out", async () => {
      vi.stubEnv("GATE_REQUIRE_DB", "1");
      const allowed: number[] = [];
      docker.ask = (timeoutMs) => {
        allowed.push(timeoutMs);
        throw ranOutOfTime();
      };
      const isDockerAvailable = await freshHelper();
      expect(() => isDockerAvailable()).toThrow(/GATE_REQUIRE_DB=1[^]*within 30 seconds[^]*Start Docker and run it again/);
      expect(allowed).toEqual([30_000]);
    });
  });

  it("answers true and says nothing when Docker answers", async () => {
    vi.stubEnv("GATE_REQUIRE_DB", "");
    docker.ask = () => {};
    const isDockerAvailable = await freshHelper();
    expect(isDockerAvailable()).toBe(true);
    expect(said()).toEqual([]);
  });
});
