import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { inject } from "vitest";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execSync } from "node:child_process";
import { writeSync } from "node:fs";
import http from "node:http";
import { users, type Database } from "@datatorag-mcp/db";
import { databaseUrl, TEMPLATE_DATABASE } from "./postgres-setup";

let url: string | null = null;
let client: ReturnType<typeof postgres> | null = null;
let db: Database | null = null;

/** How long `docker info` gets. The gate asks once, long enough for a daemon
 * that is up but busy (the first probe on a cold CI runner). A file run by
 * hand asks briefly, and once more, longer, only when the first ask ran out
 * of time. */
const REQUIRED_PROBE_SECONDS = 30;
const FIRST_PROBE_SECONDS = 2;
const SECOND_PROBE_SECONDS = 15;

/** One `docker info`, bounded so a stuck daemon cannot hang a test run at
 * collection time. `refused` is an answer: the command is missing or the
 * daemon is down, and both say so at once. `silent` is no answer in time,
 * which a busy machine produces with Docker running, so it is never read as
 * "there is no Docker here". */
function askDocker(timeoutSeconds: number): "answered" | "refused" | "silent" {
  try {
    execSync("docker info", { stdio: "ignore", timeout: timeoutSeconds * 1000 });
    return "answered";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ETIMEDOUT" ? "silent" : "refused";
  }
}

/** Said at most once in a process: a test file is its own process, and one
 * line a file is enough. */
let saidSuitesAreSkipped = false;

// Synchronous check for a reachable Docker daemon, so testcontainers suites
// can gate themselves (describe.skipIf(!isDockerAvailable())) and a machine
// with no Docker can still run everything else. What it never does is turn
// a database suite that did not run into something that reads as a pass:
//
//   Docker answers                        true: the suites run.
//   No Docker (the ask is refused)        false: the suites skip, and one
//                                         line on stderr says so and how to
//                                         make it an error.
//   No answer in time, twice              throws. Docker is there and slow
//                                         or stuck; a skip would hide suites
//                                         this machine can run.
//   GATE_REQUIRE_DB=1 (scripts/gate.sh)   throws unless Docker answers:
//                                         there a skip is never acceptable.
export function isDockerAvailable(): boolean {
  if (process.env.GATE_REQUIRE_DB === "1") {
    if (askDocker(REQUIRED_PROBE_SECONDS) === "answered") return true;
    throw new Error(
      `GATE_REQUIRE_DB=1, and no Docker daemon answered \`docker info\` within ${REQUIRED_PROBE_SECONDS} seconds, ` +
        "so the database-backed suites cannot start their Postgres and did not run. " +
        "Start Docker and run it again."
    );
  }
  let answer = askDocker(FIRST_PROBE_SECONDS);
  if (answer === "silent") answer = askDocker(SECOND_PROBE_SECONDS);
  if (answer === "answered") return true;
  if (answer === "silent") {
    throw new Error(
      `\`docker info\` did not answer within ${FIRST_PROBE_SECONDS} seconds, nor within ${SECOND_PROBE_SECONDS} more. ` +
        "Docker is installed and slow or stuck, so the database-backed suites did not run, " +
        "and they are not reported as skipped because this machine can run them. " +
        "Run it again when Docker answers."
    );
  }
  if (!saidSuitesAreSkipped) {
    saidSuitesAreSkipped = true;
    sayOnStderr(
      "[test-utils/db] NOT RUN: no Docker here (`docker info` was refused), so every database-backed suite in " +
        `${currentTestFile()} is SKIPPED. A skipped suite has not passed. ` +
        "Start Docker to run it, or set GATE_REQUIRE_DB=1 to make a missing database an error."
    );
  }
  return false;
}

/** Straight to the process's stderr. The test runner keeps what a file
 * prints while its suites are collected and shows none of it when every
 * suite in the file skipped, which is exactly when this line matters. */
function sayOnStderr(line: string): void {
  writeSync(2, `${line}\n`);
}

/** The test file being collected, as vitest names it, for the line above. */
function currentTestFile(): string {
  const worker = (globalThis as { __vitest_worker__?: { filepath?: string } }).__vitest_worker__;
  return worker?.filepath ? path.relative(process.cwd(), worker.filepath) : "this file";
}

/** The connection URL of this run's Postgres, which starts when the first
 * file asks (./postgres-setup.ts). Throws with the reason when it could not
 * be started. Asked with node's own client: a suite may have replaced
 * `fetch`. */
function runsPostgres(): Promise<string> {
  return new Promise((resolve, reject) => {
    http
      .get(inject("testPostgresAt"), { agent: false }, (res) => {
        let answer = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (answer += chunk));
        res.on("error", reject);
        res.on("end", () => (res.statusCode === 200 ? resolve(answer) : reject(new Error(answer))));
      })
      .on("error", reject);
  });
}

/** Runs one statement on the server itself, outside any test database. */
async function onServer(serverUrl: string, statement: string): Promise<void> {
  const admin = postgres(databaseUrl(serverUrl, "postgres"), { max: 1, onnotice: () => {} });
  try {
    await admin.unsafe(statement);
  } finally {
    await admin.end();
  }
}

/** An empty database with every migration applied, for the calling test file
 * alone: a copy of the run's template. The same one until `stopTestDb`. */
export async function getTestDb(): Promise<Database> {
  if (db) return db;

  const serverUrl = await runsPostgres();
  const name = `test_${randomUUID().replaceAll("-", "")}`;
  await onServer(serverUrl, `CREATE DATABASE ${name} TEMPLATE ${TEMPLATE_DATABASE}`);

  url = databaseUrl(serverUrl, name);
  client = postgres(url);
  db = drizzle(client) as Database;
  return db;
}

/** The running test database's connection URL, for a child process that
 * connects on its own. Only after `getTestDb`. */
export function testDbUrl(): string {
  if (!url) throw new Error("getTestDb has not started the test database");
  return url;
}

export async function stopTestDb(): Promise<void> {
  if (client) {
    await client.end();
    client = null;
  }
  if (url) {
    // FORCE closes what is still connected: a child process, or a client the
    // suite opened on `testDbUrl` and did not end.
    await onServer(url, `DROP DATABASE ${new URL(url).pathname.slice(1)} WITH (FORCE)`);
    url = null;
  }
  db = null;
}

export async function insertTestUser(testDb: Database): Promise<string> {
  const id = randomUUID();
  await testDb.insert(users).values({
    id,
    email: `test-${id}@example.com`,
    emailVerified: true,
  });
  return id;
}
