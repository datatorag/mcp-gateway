import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { hostname } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { TestProject } from "vitest/node";
import { drizzleDir } from "./previous-image";

/**
 * One Postgres for a whole test run (vitest's `globalSetup`).
 *
 * The first test file that calls `getTestDb` (./db.ts) makes this process
 * start one container and migrate one template database in it. Every file
 * then gets a database of its own, copied from the template, which takes
 * milliseconds where a container and a replay of the migrations took
 * seconds. A run in which no file asks never touches Docker, so a unit test
 * run by hand starts as fast as before, and a machine with no Docker still
 * runs everything else.
 *
 * Test files run in other processes, so they ask over HTTP on a loopback
 * port, whose address vitest hands them. The answer is the server's
 * connection URL, or, when it could not be started, the reason.
 *
 * Nothing is kept between runs: each run has a container of its own, with its
 * data in memory, and stops it at the end. A run that was killed leaves its
 * container behind. testcontainers' reaper removes that only once no test run
 * on the machine is using the reaper, which on a busy machine is not soon, so
 * the next run to start a container removes it first (`removeAbandoned`).
 */

/** The database every test database is copied from. */
export const TEMPLATE_DATABASE = "migrated_template";

/** How long the container and the template get, together: enough to download
 * the image on a new machine. Below vitest's `hookTimeout`, so a suite
 * waiting in `beforeAll` fails with the reason given here and not with "hook
 * timed out". */
const START_LIMIT_MS = 100_000;

/** How long each docker command that clears up after killed runs gets. */
const CLEAR_UP_LIMIT_MS = 10_000;

const IMAGE = "postgres:16-alpine";

/** Room for every worker's connections at once: one pool holds up to ten,
 * some suites open several, and Postgres allows 100 unless told otherwise. */
const MAX_CONNECTIONS = 500;

/** On every container: the run that started it, as `<host> <process id>`. */
const OWNER_LABEL = "com.datatorag.test-postgres.owner";

export interface TestPostgres {
  url: string;
  stop: () => Promise<unknown>;
}

/** Whether the run an owner label names is over: its process was on this
 * machine and is gone. One on another host (a container that shares this
 * Docker) cannot be looked up, so it is taken to be running. */
export function isOver(owner: string): boolean {
  const [host, pid] = owner.split(" ");
  if (host !== hostname() || !Number(pid)) return false;
  try {
    process.kill(Number(pid), 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/** Removes the containers of runs that were killed. Best effort, and never
 * for long: two runs may both be at it, and a container left behind breaks
 * nothing. */
async function removeAbandoned(): Promise<void> {
  const docker = (...args: string[]) => promisify(execFile)("docker", args, { timeout: CLEAR_UP_LIMIT_MS });
  try {
    const { stdout } = await docker(
      "ps", "--all", "--filter", `label=${OWNER_LABEL}`, "--format", `{{.ID}}\t{{.Label "${OWNER_LABEL}"}}`
    );
    const abandoned = stdout
      .split("\n")
      .map((line) => line.split("\t"))
      .filter(([id, owner]) => id && owner && isOver(owner))
      .map(([id]) => id);
    if (abandoned.length > 0) await docker("rm", "--force", "--volumes", ...abandoned);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.warn(`[test-utils/postgres-setup] could not remove the containers of killed runs: ${reason}`);
  }
}

/** Starts the container and builds the template. `at` is told what is being
 * done, so a start that hangs can say where. */
async function startPostgres(at: (step: string) => void): Promise<TestPostgres> {
  at("removing the containers of killed runs");
  await removeAbandoned();
  at(`starting the ${IMAGE} container`);
  // Loaded here and not above: it is slow to load, and most runs by hand
  // start no container.
  const { PostgreSqlContainer } = await import("@testcontainers/postgresql");
  const container = await new PostgreSqlContainer(IMAGE)
    .withDatabase("postgres")
    .withUsername("datatoragmcp")
    .withPassword("test")
    // No autovacuum: some suites count the open transactions in their
    // database, and its workers' would be among them.
    .withCommand(["postgres", "-c", `max_connections=${MAX_CONNECTIONS}`, "-c", "autovacuum=off"])
    .withLabels({ [OWNER_LABEL]: `${hostname()} ${process.pid}` })
    .withTmpFs({ "/var/lib/postgresql/data": "rw" })
    .start();
  const running = { url: container.getConnectionUri(), stop: () => container.stop() };
  try {
    at("migrating the template database");
    await buildTemplate(running.url);
  } catch (error) {
    await running.stop();
    throw error;
  }
  return running;
}

async function buildTemplate(serverUrl: string): Promise<void> {
  const admin = postgres(serverUrl, { max: 1, onnotice: () => {} });
  try {
    await admin.unsafe(`CREATE DATABASE ${TEMPLATE_DATABASE}`);
    const client = postgres(databaseUrl(serverUrl, TEMPLATE_DATABASE), { max: 1, onnotice: () => {} });
    try {
      // The leads table was created by a hand-written file outside the journal
      // (0004_leads.sql; 0004_smiling_hercules.sql says so), so replaying the
      // journal alone never creates it, and a later migration that alters leads
      // (0033) fails on a fresh database. Production has the table. The test
      // database gets it the same way, before the journal: it has no foreign
      // keys, so it does not depend on anything the journal creates.
      await client.unsafe(readFileSync(path.join(drizzleDir, "0004_leads.sql"), "utf8"));
      await migrate(drizzle(client), { migrationsFolder: drizzleDir });
    } finally {
      await client.end();
    }
    // Postgres refuses to copy a database somebody is connected to, so from
    // here nobody can connect to this one.
    await admin.unsafe(`ALTER DATABASE ${TEMPLATE_DATABASE} WITH ALLOW_CONNECTIONS false`);
  } finally {
    await admin.end();
  }
}

/** The URL of another database on the same server. */
export function databaseUrl(serverUrl: string, database: string): string {
  const url = new URL(serverUrl);
  url.pathname = `/${database}`;
  return url.toString();
}

/**
 * A Postgres that starts when it is first asked for, once. Everyone who asks
 * gets the same answer, a failure included: a start that failed is not tried
 * again, so every database-backed suite fails at once with the one reason.
 */
export function startOnDemand(start: (at: (step: string) => void) => Promise<TestPostgres>, limitMs: number) {
  let started: Promise<TestPostgres> | null = null;

  async function startWithinLimit(): Promise<TestPostgres> {
    let step = "starting";
    const starting = start((next) => (step = next));
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        // One that turns up after all is stopped: nobody is waiting for it.
        starting.then((late) => late.stop()).catch(() => {});
        reject(
          new Error(
            `The test Postgres was not ready within ${limitMs / 1000} seconds; it was still ${step}. ` +
              "No database-backed suite can run without it. Check that Docker can start a container " +
              `(\`docker run --rm ${IMAGE} true\`, which also downloads the image if it is missing) and run it again.`
          )
        );
      }, limitMs);
    });
    try {
      return await Promise.race([starting, limit]);
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    ask: () => (started ??= startWithinLimit()),
    /** Stops it if it was ever asked for and did start. */
    stop: async () => {
      const running = await started?.catch(() => null);
      await running?.stop();
    },
  };
}

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const testPostgres = startOnDemand(startPostgres, START_LIMIT_MS);
  const server = createServer((_req, res) => {
    testPostgres.ask().then(
      ({ url }) => res.end(url),
      (error: unknown) => {
        res.statusCode = 500;
        res.end(error instanceof Error ? error.message : String(error));
      }
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  project.provide("testPostgresAt", `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  return async () => {
    server.close();
    server.closeAllConnections();
    await testPostgres.stop();
  };
}

declare module "vitest" {
  export interface ProvidedContext {
    /** Where a test file asks for the run's Postgres. */
    testPostgresAt: string;
  }
}
