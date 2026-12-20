/**
 * The production zero-diff command against a real Postgres with seeded
 * users: a plain user, staff, a user on the gws_run allowlist, and a
 * non-staff Slack holder. Today's code and the rules before the access view
 * agree on all four except for the one approved change (a restricted
 * connector's tools are unknown to every user who is not staff, holder or
 * not; staff keep them), which is counted apart and does not fail the run. A
 * connection outside the personal space is a difference nobody approved,
 * and fails it.
 *
 * Asserted on the printed lines and the exit code, which are all an operator
 * sees, and on what the run must never do: name a user, ask a vendor, or
 * resolve a token.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { mcpServers, tools, users, type Database } from "@datatorag-mcp/db";
import { getTestDb, insertTestUser, isDockerAvailable, stopTestDb, testDbUrl } from "../../test-utils/db";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { seedConnection, seedOrganization } from "../../test-utils/seed-connection";

vi.mock("../../lib/posthog-server", () => ({ getPosthog: () => null, shutdownPosthog: vi.fn() }));
vi.mock("../../lib/slack", () => ({ sendSlack: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../lib/brevo", () => ({ isInternalEmail: () => false }));
const listUpstreamTools = vi.fn(async () => []);
vi.mock("../upstream-tools", async (orig) => ({
  ...(await orig<typeof import("../upstream-tools")>()),
  listUpstreamTools: (...a: unknown[]) => listUpstreamTools(...(a as [])),
}));
const resolveServiceToken = vi.fn();
vi.mock("../service-token", async (orig) => {
  const actual = await orig<typeof import("../service-token")>();
  return {
    ...actual,
    resolveServiceToken: (...a: Parameters<typeof actual.resolveServiceToken>) => {
      resolveServiceToken(...a);
      return actual.resolveServiceToken(...a);
    },
  };
});

// The identity lookup logs a failed read with the user's id; the command
// must never reach it, on either side.
const resolveUserEmail = vi.fn();
vi.mock("../user-email", async (orig) => {
  const actual = await orig<typeof import("../user-email")>();
  return {
    ...actual,
    resolveUserEmail: (...a: Parameters<typeof actual.resolveUserEmail>) => {
      resolveUserEmail(...a);
      return actual.resolveUserEmail(...a);
    },
  };
});

const { zeroDiffCommand, readOnlyTransaction, formatSummary, exitCodeOf, listedForUser, STATEMENT_TIMEOUT, LOCK_TIMEOUT } =
  await import("./zero-diff");
const { REGISTRY_CLASSIFICATION } = await import("../playground/registry-snapshot");
const { CONNECTOR_REGISTRY } = await import("../connectors/registry");
const { NAMESPACE_SEPARATOR } = await import("../plugin-manager");
const { clearUserIdentityCache } = await import("../user-email");
const { RESTRICTED_CONNECTOR_SLUGS } = await import("./restricted-tools");
const { supersededPlugin, vendorConnectors } = await import("../upstream-tools");

const PUBLIC = ["google-workspace", "atlassian", "notion"] as const;

/** One active server per plugin the snapshot names and per connector, and
 * one tool row per snapshot entry. */
async function seedRegistry(db: Database) {
  const slugs = new Set<string>(REGISTRY_CLASSIFICATION.map(([name]) => name.slice(0, name.indexOf(NAMESPACE_SEPARATOR))));
  for (const c of CONNECTOR_REGISTRY) slugs.add(c.pluginSlug);
  const ids = new Map<string, string>();
  let port = 42000;
  for (const slug of slugs) {
    const [row] = await db
      .insert(mcpServers)
      .values({ slug, name: slug, containerPort: port++, status: "active" })
      .returning({ id: mcpServers.id });
    ids.set(slug, row.id);
  }
  await db.insert(tools).values(
    REGISTRY_CLASSIFICATION.map(([namespacedName]) => {
      const slug = namespacedName.slice(0, namespacedName.indexOf(NAMESPACE_SEPARATOR));
      return {
        mcpServerId: ids.get(slug)!,
        name: namespacedName.slice(slug.length + NAMESPACE_SEPARATOR.length),
        namespacedName,
        description: `Fixture description of ${namespacedName}.`,
      };
    })
  );
}

async function connect(db: Database, userId: string, services: readonly string[], organizationId?: string) {
  for (const service of services) {
    await seedConnection(db, { userId, service, email: `${service}-${userId}@example.com`, organizationId: organizationId ?? null });
  }
}

/** Runs the command and captures everything it, or anything under it,
 * writes: its own lines, the console, and both process streams. */
async function run(db: Database, args: string[] = []) {
  const lines: string[] = [];
  const written: string[] = [];
  const capture = (...a: unknown[]) => {
    written.push(a.map((v) => (v instanceof Error ? `${v.name} ${v.message} ${v.stack}` : String(v))).join(" "));
  };
  const spies = [
    vi.spyOn(console, "log").mockImplementation(capture),
    vi.spyOn(console, "info").mockImplementation(capture),
    vi.spyOn(console, "warn").mockImplementation(capture),
    vi.spyOn(console, "error").mockImplementation(capture),
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => (capture(chunk), true)),
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => (capture(chunk), true)),
  ];
  try {
    const code = await zeroDiffCommand(db, args, { log: (line) => lines.push(line), error: (line) => lines.push(line) });
    return { code, lines, text: [...lines, ...written].join("\n") };
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

/** The database, counting every read of the tools table, inside the run's
 * transactions too. */
function countingToolReads(db: Database) {
  const reads = { tools: 0 };
  const wrap = (target: Database): Database =>
    new Proxy(target, {
      get(t, prop, receiver) {
        if (prop === "transaction") {
          return (fn: (tx: Database) => unknown, config?: unknown) =>
            (t.transaction as (f: (tx: unknown) => unknown, c?: unknown) => unknown)((tx) => fn(wrap(tx as Database)), config);
        }
        if (prop === "select" || prop === "selectDistinct") {
          return (...a: unknown[]) => {
            const builder = (t[prop] as (...x: unknown[]) => object)(...a);
            return new Proxy(builder, {
              get(b, p) {
                const value = Reflect.get(b, p, b);
                if (p !== "from") return typeof value === "function" ? value.bind(b) : value;
                return (table: unknown, ...rest: unknown[]) => {
                  if (table === tools) reads.tools += 1;
                  return (value as (...x: unknown[]) => unknown).call(b, table, ...rest);
                };
              },
            });
          };
        }
        return Reflect.get(t, prop, receiver);
      },
    });
  return { db: wrap(db), reads };
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

const SLACK_TOOLS = REGISTRY_CLASSIFICATION.filter(([n]) => n.startsWith(`slack-mcp${NAMESPACE_SEPARATOR}`)).length;

/** The tool names whose call outcome the rule changes for a user who is not
 * staff: every restricted connector's registry tool and vendor stand-in,
 * except a superseded plugin's, which answers as it always did. */
/** The registry's tool names of a restricted connector, superseded or not. */
const RESTRICTED_REGISTRY_NAMES = REGISTRY_CLASSIFICATION.filter(([n]) =>
  RESTRICTED_CONNECTOR_SLUGS.includes(n.slice(0, n.indexOf(NAMESPACE_SEPARATOR)))
).length;

const RESTRICTED_GATE_NAMES = [
  ...REGISTRY_CLASSIFICATION.map(([n]) => n),
  ...vendorConnectors().map((c) => `${c.upstream.slug}${NAMESPACE_SEPARATOR}*`),
].filter((n) => {
  const slug = n.slice(0, n.indexOf(NAMESPACE_SEPARATOR));
  return RESTRICTED_CONNECTOR_SLUGS.includes(slug) && !supersededPlugin(slug);
}).length;

describe("the zero-diff verdict", () => {
  const base = {
    usersChecked: 3,
    usersNotChecked: 0,
    registryToolsChecked: 9,
    restrictedNamesFound: 2,
    gwsRunFound: true,
    usersDiffering: 0,
    differences: { listed_before_only: 0, listed_now_only: 0, offered_services: 0, gate_outcome: 0 },
    approved: { users: 0, items: 0 },
  };
  it.each([
    [{}, "access zero-diff: PASS", 0],
    [{ usersDiffering: 1 }, "access zero-diff: FAIL", 1],
    [{ usersChecked: 0 }, "access zero-diff: INCOMPLETE (no user to check)", 2],
    [{ usersNotChecked: 1 }, "access zero-diff: INCOMPLETE (not every user was checked)", 2],
    [{ restrictedNamesFound: 0 }, "access zero-diff: INCOMPLETE (no restricted tool in the registry)", 2],
    [{ gwsRunFound: false }, "access zero-diff: INCOMPLETE (no gws_run row in the registry)", 2],
  ])("%j ends with %s and exits %i", (change, last, code) => {
    const s = { ...base, ...change };
    const lines = formatSummary(s);
    expect(lines.at(-1)).toBe(last);
    expect(exitCodeOf(s)).toBe(code);
    // The verdict is the one line the deploy relays to a public log: no digit.
    expect(lines.at(-1)).not.toMatch(/[0-9]/);
  });
});

describe.skipIf(!isDockerAvailable())("the access zero-diff command", () => {
  let db: Database;
  const named: string[] = [];
  const savedList = process.env.GWS_RUN_ALLOWED_ACCOUNTS;
  let plain: string;
  let allowlisted: string;

  beforeAll(async () => {
    db = await getTestDb();
    await seedRegistry(db);

    plain = await insertTestUser(db);
    await connect(db, plain, ["google-workspace"]);

    const staff = await insertTestUser(db);
    await db.update(users).set({ role: "admin" }).where(eq(users.id, staff));
    await connect(db, staff, [...PUBLIC, "slack"]);

    allowlisted = await insertTestUser(db);
    await connect(db, allowlisted, ["google-workspace"]);
    process.env.GWS_RUN_ALLOWED_ACCOUNTS = `test-${allowlisted}@example.com`;

    const slackHolder = await insertTestUser(db);
    await connect(db, slackHolder, ["slack"]);

    for (const id of [plain, staff, allowlisted, slackHolder]) named.push(id, `test-${id}@example.com`);
  }, 120_000);

  afterAll(async () => {
    if (savedList === undefined) delete process.env.GWS_RUN_ALLOWED_ACCOUNTS;
    else process.env.GWS_RUN_ALLOWED_ACCOUNTS = savedList;
    await stopTestDb();
  });

  it("compares an allowlisted user under the gws_run allowlist it is given, on both sides", async () => {
    const GWS_RUN = "gws-mcp__gws_run";
    const listed = await listedForUser(db, allowlisted);
    expect(listed.before).toContain(GWS_RUN);
    expect(listed.now).toContain(GWS_RUN);
    const other = await listedForUser(db, plain);
    expect(other.before).not.toContain(GWS_RUN);
    expect(other.now).not.toContain(GWS_RUN);
    // Without the allowlist the same user is judged not allowlisted on both
    // sides: the list the command is handed is what decides.
    const list = process.env.GWS_RUN_ALLOWED_ACCOUNTS;
    delete process.env.GWS_RUN_ALLOWED_ACCOUNTS;
    try {
      const without = await listedForUser(db, allowlisted);
      expect(without.before).not.toContain(GWS_RUN);
      expect(without.now).not.toContain(GWS_RUN);
    } finally {
      process.env.GWS_RUN_ALLOWED_ACCOUNTS = list;
    }
  });

  it("counts only the approved change on today's world, and passes", async () => {
    expect(SLACK_TOOLS).toBeGreaterThan(0);
    expect(RESTRICTED_GATE_NAMES).toBeGreaterThan(SLACK_TOOLS);
    const counted = countingToolReads(db);
    const { code, lines } = await run(counted.db);
    // The tools table is read three times for the whole run (its names, and
    // the active registry by each side's own query), never per user.
    expect(counted.reads.tools).toBe(3);
    expect(lines).toEqual([
      "access zero-diff: users checked 4",
      `access zero-diff: registry tools checked ${REGISTRY_CLASSIFICATION.length}`,
      `access zero-diff: restricted names found ${RESTRICTED_REGISTRY_NAMES}`,
      "access zero-diff: users differing 0",
      "access zero-diff: unexpected listed_before_only 0",
      "access zero-diff: unexpected listed_now_only 0",
      "access zero-diff: unexpected offered_services 0",
      "access zero-diff: unexpected gate_outcome 0",
      // The three users who are not staff (the plain user and the
      // allowlisted user hold no restricted connection; the Slack holder
      // does): each call to a restricted connector's tool now gets the
      // unknown-server answer, and the Slack holder's Slack tools are no
      // longer listed. Staff: nothing.
      `access zero-diff: approved restricted_connector_hidden users 3 items ${3 * RESTRICTED_GATE_NAMES + SLACK_TOOLS}`,
      "access zero-diff: PASS",
    ]);
    expect(code).toBe(0);
    expect(listUpstreamTools).not.toHaveBeenCalled();
    expect(resolveServiceToken).not.toHaveBeenCalled();
    expect(resolveUserEmail).not.toHaveBeenCalled();
  });

  it("runs from its entry with DATABASE_URL alone, reading no other configuration", { timeout: 120_000 }, () => {
    // As the host runs it: the database URL and nothing else (PATH only so
    // the child can be found); no CONNECTION_TOKEN_KEYS, no other setting.
    const child = spawnSync(process.execPath, ["--import", "tsx/esm", join("src", "gateway", "access", "zero-diff-cli.ts")], {
      cwd: join(__dirname, "..", "..", ".."),
      env: { DATABASE_URL: testDbUrl(), PATH: process.env.PATH ?? "" } as unknown as NodeJS.ProcessEnv,
      encoding: "utf8",
      timeout: 110_000,
    });
    expect(child.stderr).toBe("");
    expect(child.stdout.split("\n")[0]).toBe("access zero-diff: users checked 4");
    expect(child.stdout.trimEnd().split("\n").at(-1)).toBe("access zero-diff: PASS");
    expect(child.status).toBe(0);
  });

  it("runs every transaction read only, with the statement and lock limits set inside it", async () => {
    const settings = await readOnlyTransaction(db, async (tx) => {
      const show = async (name: string) =>
        ((await tx.execute(sql.raw(`SHOW ${name}`))) as unknown as Record<string, string>[])[0][name];
      return {
        statement: await show("statement_timeout"),
        lock: await show("lock_timeout"),
        readOnly: await show("transaction_read_only"),
        isolation: await show("transaction_isolation"),
      };
    });
    expect(settings).toEqual({ statement: STATEMENT_TIMEOUT, lock: LOCK_TIMEOUT, readOnly: "on", isolation: "repeatable read" });
    // Local to the transaction: the connection is back to its own settings.
    const after = (await db.execute(sql.raw("SHOW lock_timeout"))) as unknown as Record<string, string>[];
    expect(after[0].lock_timeout).not.toBe(LOCK_TIMEOUT);
  });

  it("compares each user in one transaction, REPEATABLE READ and READ ONLY, as is every read of the run", async () => {
    // Every transaction the run opens, with the settings it asked for and
    // what the transaction itself reports from inside.
    const seen: { config: unknown; isolation: string; readOnly: string }[] = [];
    const watched = new Proxy(db, {
      get(t, prop, receiver) {
        if (prop !== "transaction") return Reflect.get(t, prop, receiver);
        return (fn: (tx: Database) => unknown, config?: unknown) =>
          (t.transaction as (f: (tx: unknown) => unknown, c?: unknown) => unknown)(async (tx) => {
            const show = async (name: string) =>
              ((await (tx as Database).execute(sql.raw(`SHOW ${name}`))) as unknown as Record<string, string>[])[0][name];
            seen.push({ config, isolation: await show("transaction_isolation"), readOnly: await show("transaction_read_only") });
            return fn(tx as Database);
          }, config);
      },
    });
    const { code, lines } = await run(watched);
    expect(code).toBe(0);
    expect(lines[0]).toBe("access zero-diff: users checked 4");
    // The run's reads, one per user (its before and after decisions both),
    // and the final count.
    expect(seen).toHaveLength(1 + 4 + 1);
    for (const s of seen) {
      expect(s).toEqual({ config: { isolationLevel: "repeatable read", accessMode: "read only" }, isolation: "repeatable read", readOnly: "on" });
    }
  });

  it("stops with exit 2 when a read waits past the lock limit", { timeout: 60_000 }, async () => {
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    const holder = db.transaction(async (tx) => {
      await tx.execute(sql`LOCK TABLE tools IN ACCESS EXCLUSIVE MODE`);
      locked();
      await released;
    });
    await isLocked;
    try {
      const started = Date.now();
      const { code, lines } = await run(db);
      expect(lines).toEqual(["access zero-diff: failed (PostgresError)"]);
      expect(code).toBe(2);
      expect(Date.now() - started).toBeLessThan(20_000);
    } finally {
      release();
      await holder;
    }
  });

  it("fails on a difference nobody approved, still naming no one", async () => {
    // A connection outside the personal space: the rules before it read the
    // row, today's code does not.
    const orgOnly = await insertTestUser(db);
    named.push(orgOnly, `test-${orgOnly}@example.com`);
    await connect(db, orgOnly, ["google-workspace"], await seedOrganization(db));

    const { code, lines, text } = await run(db);
    expect(lines[0]).toBe("access zero-diff: users checked 5");
    expect(lines[3]).toBe("access zero-diff: users differing 1");
    expect(lines[4]).toMatch(/^access zero-diff: unexpected listed_before_only [1-9]\d*$/);
    expect(lines.at(-1)).toBe("access zero-diff: FAIL");
    expect(code).toBe(1);

    for (const value of named) expect(text).not.toContain(value);
    expect(text).not.toContain("@");
    expect(text).not.toMatch(UUID);
  });

  it("is INCOMPLETE, exit 2, when a user appears that it did not check", async () => {
    // A user added while the run is going: after the first user's
    // comparison has started, before the run's own final count.
    let transactions = 0;
    let added: string | undefined;
    const growing = new Proxy(db, {
      get(t, prop, receiver) {
        if (prop !== "transaction") return Reflect.get(t, prop, receiver);
        return async (fn: (tx: Database) => unknown, config?: unknown) => {
          transactions += 1;
          if (transactions === 2) added = await insertTestUser(db);
          return (t.transaction as (f: (tx: unknown) => unknown, c?: unknown) => unknown)(fn as (tx: unknown) => unknown, config);
        };
      },
    });
    try {
      const { code, lines, text } = await run(growing);
      expect(added).toBeDefined();
      expect(lines[0]).toBe("access zero-diff: users checked 5");
      expect(lines.at(-1)).toBe("access zero-diff: INCOMPLETE (not every user was checked)");
      expect(code).toBe(2);
      expect(text).not.toContain(added!);
    } finally {
      if (added) await db.delete(users).where(eq(users.id, added));
    }
    // Nobody added: the run's own verdict stands.
    expect((await run(db)).lines.at(-1)).toBe("access zero-diff: FAIL");
  });

  it.each([[["--expect-users-at-least", "5"]], [["--other"]], [[""]]])(
    "refuses any argument (%j) with exit 2, before reading anything",
    async (args) => {
      const counted = countingToolReads(db);
      const { code, lines } = await run(counted.db, args);
      expect(lines).toEqual(["access zero-diff: bad arguments (it takes none)"]);
      expect(code).toBe(2);
      expect(counted.reads.tools).toBe(0);
    }
  );

  it("is INCOMPLETE, exit 2, when the registry holds no gws_run row or no restricted tool", async () => {
    const [gwsRun] = await db.select().from(tools).where(eq(tools.namespacedName, "gws-mcp__gws_run"));
    await db.delete(tools).where(eq(tools.namespacedName, "gws-mcp__gws_run"));
    try {
      const { code, lines } = await run(db);
      expect(lines.at(-1)).toBe("access zero-diff: INCOMPLETE (no gws_run row in the registry)");
      expect(code).toBe(2);
    } finally {
      await db.insert(tools).values(gwsRun);
    }
    const restricted = await db.select().from(tools).where(sql`${tools.namespacedName} ~ '^(slack-mcp|brevo-mcp|posthog-mcp|posthog)__'`);
    expect(restricted).toHaveLength(RESTRICTED_REGISTRY_NAMES);
    await db.delete(tools).where(sql`${tools.namespacedName} ~ '^(slack-mcp|brevo-mcp|posthog-mcp|posthog)__'`);
    try {
      const { code, lines } = await run(db);
      expect(lines[2]).toBe("access zero-diff: restricted names found 0");
      expect(lines.at(-1)).toBe("access zero-diff: INCOMPLETE (no restricted tool in the registry)");
      expect(code).toBe(2);
    } finally {
      await db.insert(tools).values(restricted);
    }
  });

  it("stops with one line and exit 2 when an email read fails, printing no user", async () => {
    // A failure of the email read alone, as a database blip mid-run would
    // be: every other read still answers.
    // A fresh process: nothing remembered from the runs above.
    clearUserIdentityCache();
    await db.execute(sql`ALTER TABLE users RENAME COLUMN email TO email_unreadable`);
    try {
      const { code, lines, text } = await run(db);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(/^access zero-diff: failed \([A-Za-z]+\)$/);
      expect(code).toBe(2);
      expect(text).not.toMatch(UUID);
      expect(text).not.toContain("user=");
      for (const value of named) expect(text).not.toContain(value);
    } finally {
      await db.execute(sql`ALTER TABLE users RENAME COLUMN email_unreadable TO email`);
    }
  });
});
