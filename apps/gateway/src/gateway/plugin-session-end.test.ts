/**
 * Every connector plugin ends a session cleanly, and the gateway's stand-in
 * for a plugin ends one the same way.
 *
 * The gateway ends the plugin's session after each tool call, so what a
 * plugin does when a session ends runs once per call. A close handler that
 * closes the server from inside the transport's own close is run again by
 * that close, and without a guard it runs until the stack is full: the
 * session still ends, but the plugin stops for tens of milliseconds and
 * prints a RangeError each time.
 *
 * Two checks, both over every directory under plugins/ that carries a
 * manifest, so a new plugin is held to them without a change here:
 *
 * - the source: each plugin's entry point has the guarded handler, word for
 *   word the one `test-utils/plugin-session-server.ts` mirrors;
 * - the process: each plugin's real entry point, started as a child the way
 *   the gateway starts one (its own short environment and a port), is
 *   connected to, listed, and told the session is over.
 *
 * The child runs the plugin's source, not its build: the gateway's tests run
 * where no plugin has been built, and a test that skips there checks nothing.
 */
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const GATEWAY_DIR = path.resolve(__dirname, "../..");
const PLUGINS_DIR = path.resolve(GATEWAY_DIR, "../../plugins");
const STAND_IN = path.resolve(__dirname, "../test-utils/plugin-session-server.ts");

/** Every directory under plugins/ that carries a plugin manifest. */
function pluginDirs(): string[] {
  return readdirSync(PLUGINS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(path.join(PLUGINS_DIR, d.name, "datatorag.json")))
    .map((d) => d.name)
    .sort();
}

/** The session close handler in a source file, one statement per line with
 * the indentation taken off, from the flag it checks to its last line. */
function closeHandlerOf(file: string): string[] | null {
  const source = readFileSync(file, "utf8");
  const found = source.match(/^[ \t]*let closed = false;\n[ \t]*transport\.onclose = \(\) => \{\n[\s\S]*?\n[ \t]*\};/m);
  return found ? found[0].split("\n").map((line) => line.trim()) : null;
}

const GUARDED_HANDLER = [
  "let closed = false;",
  "transport.onclose = () => {",
  "if (closed) return;",
  "closed = true;",
  "if (transport.sessionId) {",
  "transports.delete(transport.sessionId);",
  "}",
  "server.close().catch(() => {});",
  "};",
];

describe("the session close handler runs once, in the source", () => {
  it("finds the plugins", () => {
    expect(pluginDirs().length).toBeGreaterThanOrEqual(6);
  });

  it.each(pluginDirs())("%s has the guarded handler, and no other assignment to onclose", (slug) => {
    const entry = path.join(PLUGINS_DIR, slug, "src", "index.ts");
    expect(closeHandlerOf(entry)).toEqual(GUARDED_HANDLER);
    expect(readFileSync(entry, "utf8").match(/\.onclose\s*=/g)).toHaveLength(1);
  });

  it("the gateway's stand-in for a plugin has the same handler", () => {
    expect(closeHandlerOf(STAND_IN)).toEqual(GUARDED_HANDLER);
  });
});

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });

type RunningPlugin = { url: string; stop(): Promise<string> };

/** Starts a plugin's entry point as a child process, with the environment a
 * plugin child gets and nothing else, and waits until it answers. `stop`
 * ends it and gives back everything it wrote to stderr. */
async function startPlugin(slug: string): Promise<RunningPlugin> {
  const port = await freePort();
  const child = spawn(process.execPath, ["--import", "tsx", path.join(PLUGINS_DIR, slug, "src", "index.ts")], {
    cwd: GATEWAY_DIR,
    env: { PATH: process.env.PATH, NODE_ENV: "test", PORT: String(port) },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));
  const stop = async () => {
    child.kill("SIGTERM");
    await exited;
    return stderr;
  };

  const deadline = Date.now() + START_WAIT_MS;
  for (;;) {
    const up = await fetch(`http://127.0.0.1:${port}/health`).then(
      (res) => res.ok,
      () => false
    );
    if (up) break;
    if (child.exitCode !== null) {
      throw new Error(`The ${slug} plugin exited before it answered /health. Its stderr: ${await stop()}`);
    }
    if (Date.now() > deadline) {
      throw new Error(
        `The ${slug} plugin did not answer /health within ${START_WAIT_MS / 1000} seconds of being started. Its stderr: ${await stop()}`
      );
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  return { url: `http://127.0.0.1:${port}/mcp`, stop };
}

/** How long a plugin child is given to start. It starts in about a second;
 * the rest is for a machine busy with other work, where starting the
 * plugin's source can take several. */
const START_WAIT_MS = 60_000;
/** The start wait, and as long again for the sessions. */
const TEST_TIMEOUT_MS = 2 * START_WAIT_MS;

const HEADERS = { "X-User-Token": "fixture-user-token" };
const SESSIONS = 5;

// No bound on how long the DELETE takes: a time measured on a child process
// says more about the machine than the plugin. An unguarded handler shows on
// stderr every time, and that is what is asserted.
describe("ending a session on a running plugin", () => {
  it.each(pluginDirs())(
    "%s answers 200, forgets the session, and overflows nothing",
    async (slug) => {
      const plugin = await startPlugin(slug);
      let stderr: string;
      try {
        for (let i = 0; i < SESSIONS; i++) {
          const transport = new StreamableHTTPClientTransport(new URL(plugin.url), { requestInit: { headers: HEADERS } });
          const client = new Client({ name: "session-end-test", version: "0.0.0" }, { capabilities: {} });
          try {
            await client.connect(transport);
            expect((await client.listTools()).tools.length).toBeGreaterThan(0);
            const session = { ...HEADERS, "mcp-session-id": transport.sessionId as string };

            const ended = await fetch(plugin.url, { method: "DELETE", headers: session });
            await ended.body?.cancel();
            expect(ended.status).toBe(200);

            const after = await fetch(plugin.url, {
              method: "POST",
              headers: { ...session, "content-type": "application/json", accept: "application/json, text/event-stream" },
              body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
            });
            await after.body?.cancel();
            expect(after.status).toBe(404);
          } finally {
            await client.close().catch(() => undefined);
          }
        }
      } finally {
        stderr = await plugin.stop();
      }

      expect(stderr).not.toContain("RangeError");
      expect(stderr).not.toContain("Maximum call stack");
    },
    TEST_TIMEOUT_MS
  );
});
