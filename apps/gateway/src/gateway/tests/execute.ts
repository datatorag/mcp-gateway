import { SCENARIOS, scenario, scenarioOf, UNCOVERED_ON_PURPOSE } from "./scenarios";
import type { Database, TestRunScope, TestRunTotals } from "@datatorag-mcp/db";
import { getEnv } from "@datatorag-mcp/config";
import { createMcpServer } from "../mcp-server";
import { connectInProcess } from "../in-process-client";
import { FILE_CONSUMING_TOOLS } from "../file-crossing";
import { crossingCallOptions } from "../crossing-call";
import { DOWNLOAD_TOOL, UPLOAD_TOOL } from "../file-download";
import { NAMESPACE_SEPARATOR, PLUGINS_DIR, PLUGINS_FROM_IMAGE } from "../plugin-manager";
import { clip, resultText } from "./result-json";
import type { ConnectionPool } from "../pool";
import { checkContract, type ContractSubject } from "./contract";
import { toolNameShapes } from "./evidence";
import { createHttpFetcher, loopbackBase } from "./http";
import { classifyTools, isWriteTool, nonAdminView, registrySurface } from "./surface";
import { CASES } from "./cases";
import { orderByNeeds, runOneCase, type ContextParts } from "./runner";
import { runPool } from "./pool";
import { isWorkspaceRole, parseFixtureMap } from "./fixtures";
import {
  checkSend,
  newCalendarCreated,
  newDriveCreated,
  newNotionCreated,
  newSlackPosted,
  recordCalendarCreated,
  recordDriveCreated,
  recordNotionCreated,
  recordSlackPosted,
  SUBJECT_PREFIX,
  type CalendarCreated,
  type DriveCreated,
  type GuardLookups,
  type NotionCreated,
  type SlackPosted,
} from "./send-guard";
import type { AccountRole, FixtureKey, TestCase, ToolResult, TrashOutcome } from "./types";
import { finishRun, recordResult, startRun } from "./store";
import { missingCheckouts, pluginShasFor } from "./plugin-sha";
import { mcpServers, serviceConnections } from "@datatorag-mcp/db";
import { PLUGIN_SERVICE_MAP } from "../service-token";
import { personalConnectionsOf } from "../access/space";
import { CONNECTOR_REGISTRY } from "../connectors/registry";
import { vendorConnectors } from "../upstream-tools";
import { eq } from "drizzle-orm";

/**
 * A run, start to finish (SCRUM-303).
 *
 * THE RUNNER IS AN IN-PROCESS CLIENT OF OUR OWN TOOL LAYER. It builds the
 * gateway's MCP server for the triggering admin over a linked in-memory
 * transport, exactly as the dashboard agent does, so everything after the
 * bearer check is the real path: the tool filter, the dispatch, the scope
 * gate, the allowance check, metering, token resolution, the plugin call.
 *
 * It holds NO credential. An earlier design minted a credential per run; that
 * was reversed because a live admin credential held for twenty minutes is a
 * cost paid on every run to test a door one case can test. What this path
 * skips is the HTTP layer of `/mcp`, and the door case covers that.
 *
 * Nothing here is a model. A case passes by returning and fails by throwing.
 */


/**
 * How many contract probes run at once.
 *
 * The probes were SEQUENTIAL and that is what made the first baseline take
 * nine and a half minutes for 101 tools. Each probe is a real call: for a
 * service-mapped plugin it resolves a token, opens a one-shot client, and
 * the plugin then shells out to its own binary, which discovers the API
 * before refusing the empty arguments. None of that is work we control, and
 * all of it is waiting.
 *
 * Four, matching the case pool, because the constraint is the plugin process
 * at the other end rather than us.
 */
const PROBE_CONCURRENCY = 4;

/**
 * Which roles may run each plugin's tools.
 *
 * A PLUGIN CALL WITH NO `account` RUNS AS THE DEFAULT ACCOUNT, and on the
 * machine this suite runs on the default Google account is a real person's.
 * So the account is never optional and never inferred: it comes from the
 * mapping, for a role this plugin accepts, or the call does not happen. The
 * pairing matters as much as the presence. `atlassian` maps to an address
 * too, and handed to a Google tool it would select whatever Google account
 * shares it.
 */
export const PLUGIN_ROLES: Record<string, readonly AccountRole[]> = Object.fromEntries(
  CONNECTOR_REGISTRY.map((c) => [c.pluginSlug, c.runnerRoles])
);

/** A vendor's own tools (SCRUM-511) are named by the vendor's prefix, not by
 * a plugin's slug, so that prefix has its connector's roles. */
const VENDOR_ROLES: Record<string, readonly AccountRole[]> = Object.fromEntries(
  vendorConnectors().map((c) => [c.upstream.slug, c.runnerRoles])
);

/** The roles that may run the tools named `<prefix>__<tool>`: a plugin's, or
 * a vendor's. Undefined for a prefix that is neither, which no role may run. */
export function rolesFor(prefix: string): readonly AccountRole[] | undefined {
  if (Object.hasOwn(PLUGIN_ROLES, prefix)) return PLUGIN_ROLES[prefix];
  return Object.hasOwn(VENDOR_ROLES, prefix) ? VENDOR_ROLES[prefix] : undefined;
}

/** The plugin a namespaced tool belongs to, or null for a built-in. */
function pluginOf(tool: string): string | null {
  const at = tool.indexOf(NAMESPACE_SEPARATOR);
  return at === -1 ? null : tool.slice(0, at);
}

/**
 * `args` with the mapped `account` for `role`, or a throw.
 *
 * EVERY plugin call in this runner goes through here, and a source test
 * holds that: the send guard's lookups, the contract probes and every
 * case call. A built-in (an unnamespaced name) takes no account and gets
 * `args` back unchanged.
 */
/**
 * The role a contract probe of `tool` would run as, when that role has NO
 * account mapped; null when the probe can run, and null for a tool whose
 * plugin no role may run, so `accountArgs` still refuses that one and the
 * probe fails as before: an unknown plugin's served tool is a real finding.
 */
export function unmappedProbeRole(
  fixtures: Pick<ReturnType<typeof parseFixtureMap>, "account">,
  tool: string
): AccountRole | null {
  const slug = pluginOf(tool);
  if (slug === null) return null;
  const role = rolesFor(slug)?.[0];
  if (!role) return null;
  return fixtures.account(role) ? null : role;
}

export function accountArgs(
  fixtures: Pick<ReturnType<typeof parseFixtureMap>, "account">,
  tool: string,
  args: Record<string, unknown>,
  role: AccountRole
): Record<string, unknown> {
  const slug = pluginOf(tool);
  if (slug === null) return { ...args };
  const allowed = rolesFor(slug);
  if (!allowed) throw new Error(`${tool}: no role is allowed to run ${slug} tools, so it is not called`);
  if (!allowed.includes(role)) {
    throw new Error(`${tool}: runs as ${allowed.join(" or ")}, never as ${role}`);
  }
  const account = fixtures.account(role);
  if (!account) {
    throw new Error(`${tool}: no account is mapped for ${role}, and a plugin call never falls back to the default`);
  }
  return { ...args, account };
}

/**
 * ONE FILE TRANSFER AT A TIME, ACROSS SCENARIOS (SCRUM-428).
 *
 * The gateway moves one file per user at a time and refuses a second with
 * "A file transfer of yours is already in progress". Every case runs as the
 * same runner user, and the cases that move a file sit in three scenarios
 * (Gmail, Drive, Jira) that run in parallel, so the scenario lock never held
 * them apart. With two fixture accounts the Drive cases stopped skipping and
 * four of them met that refusal in one run. A refusal of the runner's own
 * making is not a finding, so a case that covers a tool that moves a file
 * holds this lock as well as its scenario's. Derived from the gateway's own
 * list of those tools, so a new one is held without anyone remembering.
 */
export const FILE_TRANSFER_LOCK = "file-transfer";

export function movesAFile(testCase: Pick<TestCase, "covers" | "crossesFiles" | "cleanupCalls">): boolean {
  // cleanupCalls too: a file a case moves only on some runs (DR7's fixture,
  // uploaded when it is missing) still needs the lock on the run it moves it.
  const tools = [...testCase.covers, ...(testCase.cleanupCalls ?? [])];
  return (
    testCase.crossesFiles === true ||
    tools.some((tool) => tool === DOWNLOAD_TOOL || tool === UPLOAD_TOOL || Object.hasOwn(FILE_CONSUMING_TOOLS, tool))
  );
}

export type RunnerClient = {
  listTools(): Promise<{ name: string; inputSchema?: Record<string, unknown>; annotations?: Record<string, unknown> }[]>;
  callTool(name: string, args: Record<string, unknown>): Promise<{
    content: { type: string; text?: string }[];
    isError?: boolean;
  }>;
  close(): Promise<void>;
};

/** The in-process pair. `testRunId` is what stamps this run's traffic on the
 * usage events, since nothing else distinguishes it from the admin's own. */
export async function createRunnerClient(
  db: Database,
  pool: ConnectionPool,
  userId: string,
  runId: string
): Promise<RunnerClient> {
  const server = createMcpServer(userId, db, pool, {
    baseUrl: getEnv().GATEWAY_BASE_URL,
    testRunId: runId,
  });
  const client = await connectInProcess(server, { name: "datatorag-test-runner", version: "0.1.0" }, {});

  return {
    async listTools() {
      const { tools } = await client.listTools();
      // ANNOTATIONS INCLUDED. This list is also what ctx.rpc("tools/list")
      // hands a case, and E5 reads readOnlyHint from it: when this mapping
      // kept only name and schema, E5 counted 0 of 115 annotated on a prod
      // whose every row and every served tool carried the hint (SCRUM-326).
      return tools.map((t) => ({
        name: t.name,
        inputSchema: t.inputSchema as Record<string, unknown> | undefined,
        ...(t.annotations ? { annotations: t.annotations as Record<string, unknown> } : {}),
      }));
    },
    async callTool(name, args) {
      // A call that moves a file outlasts the crossing's own deadline, as
      // the agent's does; every other call keeps the SDK's default.
      const result = await client.callTool({ name, arguments: args }, undefined, crossingCallOptions(name, args));
      return result as { content: { type: string; text?: string }[]; isError?: boolean };
    },
    async close() {
      await client.close();
    },
  };
}

export type StartResult =
  | { ok: true; runId: string; cases: number }
  | { ok: false; reason: "already_running"; runId: string }
  | { ok: false; reason: "empty_scope"; runId?: undefined };

/**
 * Claims the run slot and returns at once; the run itself proceeds in the
 * background of this process, writing each result as it lands so a poll sees
 * progress rather than nothing until the end.
 */
export async function startTestRun(opts: {
  db: Database;
  pool: ConnectionPool;
  userId: string;
  trigger: "ui" | "mcp";
  scope: TestRunScope;
}): Promise<StartResult> {
  const env = getEnv();
  const selected = selectCases(opts.scope);

  /* THE BACKSTOP. Both callers validate their own input, and one of them
   * got it wrong: an unregistered scenario key selected nothing and the run
   * finished with no failures, which reads as a pass. A run of no cases is
   * never what anybody asked for, so it is refused here too, where every
   * entry point has to come through. */
  if (selected.length === 0) return { ok: false, reason: "empty_scope" };

  const claim = await startRun(opts.db, {
    triggeredBy: opts.userId,
    trigger: opts.trigger,
    scope: opts.scope,
    environment: env.TEST_RUNNER_ENVIRONMENT,
    gatewaySha: env.GATEWAY_SHA || null,
    pluginShas: pluginShasFor(PLUGINS_DIR, await activePluginSlugs(opts.db), {
      fromImage: PLUGINS_FROM_IMAGE,
      gatewaySha: env.GATEWAY_SHA || null,
    }),
  });
  if (!claim.ok) return claim;

  void driveRun({ ...opts, runId: claim.runId, selected }).catch(async (err) => {
    // A run that dies must not stay `running` and hold the slot. It says so
    // in its own row rather than only in a log nobody reads.
    console.error("[test-runner] run failed:", err);
    await recordResult(opts.db, claim.runId, {
      caseId: "run",
      kind: "case",
      status: "fail",
      cleanup: "none_needed",
      durationMs: 0,
      evidence: [`the run itself failed: ${err instanceof Error ? err.message : String(err)}`],
    }).catch(() => {});
    await finishRun(opts.db, claim.runId, {
      status: "aborted",
      totals: { pass: 0, fail: 1, skip: 0, uncovered: 0 },
      toolsServed: 0,
    }).catch(() => {});
  });

  return { ok: true, runId: claim.runId, cases: selected.length };
}

/**
 * Cases the scope asks for, IN THE ORDER THEY RUN. Neither field means
 * everything.
 *
 * A scenario's steps run in the order `scenarios.ts` lists them, because a
 * lifecycle whose steps ran in registration order would create a document
 * after reading it. Everything not yet regrouped keeps registration order
 * and follows the scenarios, so "run everything" still runs all of it while
 * the regroup is in progress.
 */
export function selectCases(scope: TestRunScope, all = CASES) {
  /* PRESENT BUT EMPTY IS NOT ABSENT. `scope.caseIds?.length` treated an
   * empty list as "no case filter" and fell through to everything, so a
   * request that asked for two cases and named neither usably ran the whole
   * suite, mail included. This is the layer that decides: named nothing,
   * selects nothing, and the backstop then refuses the run. It also covers
   * a scope replayed from a stored row, which no entry point sees. */
  if (scope.caseIds !== undefined) {
    const wanted = new Set(scope.caseIds);
    /* AND ORDERED LIKE EVERY OTHER SCOPE. Filtering the registry kept
     * REGISTRATION order, so naming a scenario's steps by id ran them in
     * whatever order their files happen to be listed in: the sheets delete
     * landed NINTH of fifteen, ahead of six writers, which then wrote to a
     * spreadsheet that no longer existed and reported four working tools as
     * broken. A scope chooses WHICH steps run, never in what order. */
    return inScenarioOrder(all.filter((c) => wanted.has(c.id)));
  }

  /* CASE IDS STILL WIN OVER A SCENARIO when a scope somehow carries both.
   * `parseScope` refuses that pair, so it can only arrive from a stored row
   * replayed later; the precedence is kept as it was rather than quietly
   * inverted while fixing the ordering. */
  if (scope.scenario) {
    const chosen = scenario(scope.scenario);
    if (!chosen) return [];
    const byId = new Map(all.map((c) => [c.id, c]));
    return chosen.steps.map((id) => byId.get(id)).filter((c): c is TestCase => c !== undefined);
  }

  return inScenarioOrder(all);
}

/**
 * Scenario steps first, each scenario's in its declared order, then
 * whatever is not yet regrouped, in registration order.
 *
 * ONE function, so no caller can order a run differently from another. The
 * two that did disagreed, and the disagreement only ever showed itself as a
 * delete running before the writes it was meant to follow.
 */
function inScenarioOrder(cases: readonly TestCase[]): TestCase[] {
  const byId = new Map(cases.map((c) => [c.id, c]));
  const ordered: TestCase[] = [];
  const placed = new Set<string>();
  for (const s of SCENARIOS) {
    for (const id of s.steps) {
      const found = byId.get(id);
      if (found && !placed.has(id)) {
        ordered.push(found);
        placed.add(id);
      }
    }
  }
  for (const c of cases) if (!placed.has(c.id)) ordered.push(c);
  return ordered;
}


async function driveRun(opts: {
  db: Database;
  pool: ConnectionPool;
  userId: string;
  runId: string;
  selected: ReturnType<typeof selectCases>;
}): Promise<void> {
  const { db, runId } = opts;
  const totals: TestRunTotals = { pass: 0, fail: 0, skip: 0, uncovered: 0 };
  /* WHAT THE SCRUB MUST NOT EAT. Filled once the gate knows what this run
   * serves. Tool names are 20+ characters often enough that the id pattern
   * ate them, which made a skip reason name nothing; the configured
   * addresses matter for the same reason on a send refusal. Nothing else
   * goes in here: an id this run created is exactly what the scrub is for. */
  const safe: string[] = [];
  /** Names no safe list can hold: a tool the plugin serves that the
   * registry lacks, or one the registry has that nothing serves. Those are
   * exactly what A4 reports, and they are absent from `tools/list` by
   * definition. */
  let safeShapes: RegExp[] = [];
  const record = async (row: Parameters<typeof recordResult>[2]) => {
    await recordResult(db, runId, row, safe, safeShapes);
    if (row.status === "pass") totals.pass += 1;
    else if (row.status === "fail") totals.fail += 1;
    else if (row.status === "skip") totals.skip += 1;
    else totals.uncovered += 1;
  };

  const fixtures = parseFixtureMap(getEnv().TEST_RUNNER_FIXTURES);
  /** Plugin slug -> why this machine cannot exercise it. See `unusablePlugins`. */
  let unusable = new Map<string, string>();
  const client = await createRunnerClient(db, opts.pool, opts.userId, runId);
  let served: { name: string; inputSchema?: Record<string, unknown> }[] = [];

  try {
    // 1. GATE. If the front door or the tool list is broken, forty cascading
    // failures say nothing the first one did not.
    const http = createHttpFetcher(loopbackBase(getEnv().GATEWAY_PORT));
    const gate: string[] = [];
    try {
      const health = await http("/health");
      gate.push(`GET /health answered ${health.status}`);
      if (!health.ok) throw new Error(`/health answered ${health.status}`);
      served = await client.listTools();
      gate.push(`tools/list served ${served.length} tools`);
      safe.push(...served.map((t) => t.name), ...fixtures.configuredAddresses());

      // NOT A FAILURE, A NAMED GAP. A plugin active in the registry with no
      // checkout on this machine still has its tools advertised from the
      // registry, so the run would otherwise record `sha unknown` and let
      // A4's third leg fail with a pool error, neither of which says the
      // actual thing: it is not installed here.
      const slugs = await activePluginSlugs(db);
      safeShapes = toolNameShapes(slugs);
      const absent = missingCheckouts(PLUGINS_DIR, slugs);
      if (absent.length > 0) {
        gate.push(`not installed on this machine: ${absent.join(", ")}`);
      }
      unusable = await unusablePlugins(db, opts.userId, absent);
      for (const [slug, why] of unusable) gate.push(`${slug}: ${why}`);
    } catch (err) {
      await record({
        caseId: "A0",
        kind: "case",
        status: "fail",
        cleanup: "none_needed",
        durationMs: 0,
        evidence: [...gate, `gate failed: ${err instanceof Error ? err.message : String(err)}`],
      });
      await finishRun(db, runId, { status: "aborted", totals, toolsServed: 0 });
      return;
    }

    // THE GATE IS RECORDED WHEN IT PASSES TOO. It held these lines only on
    // the way to an abort, so a healthy run kept no record of what the front
    // door answered, how many tools it served, or which plugins were not
    // installed. A fact worth aborting on is worth writing down when it is
    // fine, or the run cannot be compared with the next one.
    await record({
      caseId: "A0",
      kind: "case",
      status: "pass",
      cleanup: "none_needed",
      durationMs: 0,
      evidence: gate,
    });

    // 2. PLAN. A case whose dependency is not in this run is a skip naming
    // it, never a silent omission.
    const { order, unresolved } = orderByNeeds(opts.selected);
    for (const u of unresolved) {
      await record({
        caseId: u.caseId,
        kind: "case",
        status: "skip",
        cleanup: "none_needed",
        durationMs: 0,
        evidence: [u.reason],
      });
    }

    // 3. EXECUTE, four at a time, with locks honoured.
    const shared = new Map<string, Record<string, unknown>>();
    /* What this run created in Notion, for every case in it: one case's
     * created page is another's parent, and a cleanup must still be allowed
     * to reach it. Per run, never per process. */
    const notionCreated = newNotionCreated();
    /* The messages this run posted in the Slack fixture channel, for the
     * same reason: SL6 edits and SL7 reacts to SL4's post (SCRUM-454). */
    const slackPosted = newSlackPosted();
    /* The calendar events this run created, so an update or delete can reach
     * them and nothing else (SCRUM-531). Per run, like the two above. */
    const calendarCreated = newCalendarCreated();
    /* The Drive files and folders this run created, so a delete for good can reach them
     * and nothing else. Per run, like the three above. */
    const driveCreated = newDriveCreated();
    const failed = new Set<string>();

    const servedNames = new Set(served.map((t) => t.name));
    const runnable: typeof order = [];
    for (const testCase of order) {
      /* The reasons a case cannot run here, checked in this order, first
       * one wins. Each is a missing prerequisite rather than a finding, so
       * each SKIPS, names what was missing, and counts against green.
       *
       * THE ENVIRONMENT, NOT THE PRODUCT. A plugin that is not installed on
       * this machine, or whose service this identity has never connected,
       * still has its tools in the registry and therefore in tools/list. So
       * the case runs, the call fails, and the run reports a working
       * connector as broken. B1 and C7 did exactly that. Neither fact is
       * about the code under test, and neither is fixed by looking at it.
       *
       * A TOOL THIS RUN DOES NOT SERVE would otherwise fail on "unknown
       * tool", which reads as "the connector is broken" when the registry on
       * this database has no row for it. It has already happened:
       * sheets_query shipped and the dev branch's registry never got the
       * row.
       *
       * A MISSING MAPPING never falls back to a default account: a case that
       * silently ran as the wrong account would report a pass about
       * something nobody checked. */
      const skipReason = ((): string[] | null => {
        const blockedPlugins = pluginsBlocking(testCase, unusable);
        if (blockedPlugins.length > 0) {
          return blockedPlugins.map(([slug, why]) => `${slug} cannot be exercised here: ${why}`);
        }
        const unserved = unservedToolsFor(testCase, servedNames);
        if (unserved.length > 0) {
          return [`this run does not serve ${unserved.join(", ")}, so the case has nothing to exercise`];
        }
        const missing = missingMappingsFor(testCase, fixtures);
        if (missing.length > 0) return [`this run has no mapping for ${missing.join(", ")}`];
        const sameAccount = sharedAccountsFor(testCase, fixtures);
        if (sameAccount.length > 0) {
          return [
            `${sameAccount.join(" and ")} map to the same account this run, and this case compares two different accounts`,
          ];
        }
        return null;
      })();
      if (skipReason) {
        await record({
          caseId: testCase.id,
          kind: "case",
          status: "skip",
          cleanup: "none_needed",
          durationMs: 0,
          evidence: skipReason,
        });
        failed.add(testCase.id);
        continue;
      }
      runnable.push(testCase);
    }

    /* A LIFECYCLE IS SEQUENTIAL, AND THAT IS NOT A PROPERTY EACH CASE
     * SHOULD HAVE TO REMEMBER.
     *
     * The pool runs four cases at once. A scenario's steps create a thing,
     * write to it, read it back and delete it, so running two of them at
     * once means reading a document before it exists, or deleting the sheet
     * another step is still appending to. Requiring every step to declare
     * the same `serial` by hand would work exactly until somebody forgot,
     * and the symptom of forgetting is an intermittent red that looks like
     * a product defect.
     *
     * So belonging to a scenario IS the lock. Steps of one scenario never
     * overlap and run in the order the scenario declares; different
     * scenarios still run in parallel, because they touch different
     * services.
     *
     * THE SCENARIO LOCK WINS over a case's own. Letting a case keep its
     * `serial` sounds respectful and is a hazard: the five sheets writers
     * shared a `scratch-tab` lock, so they would have serialised against
     * each other while running CONCURRENTLY with the step that deletes the
     * spreadsheet they are all writing to. A lock that only holds against
     * some of the things it needs to hold against is worse than none,
     * because it looks like protection. */
    const serialised = runnable.map((c) => {
      const scenarioKey = scenarioOf(c.id)?.key;
      const scoped = scenarioKey ? { ...c, serial: `scenario:${scenarioKey}` } : c;
      return movesAFile(c) ? { ...scoped, locks: [FILE_TRANSFER_LOCK] } : scoped;
    });

    const executed = await runPool(serialised, async (testCase) => {
      const blockedBy = (testCase.needs ?? []).filter((n) => failed.has(n));
      if (blockedBy.length > 0) {
        return {
          caseId: testCase.id,
          status: "skip" as const,
          cleanup: "none_needed" as const,
          durationMs: 0,
          evidence: [`${blockedBy.join(", ")} did not pass, so this case cannot run`],
        };
      }
      const called: string[] = [];
      const outcome = await runOneCase(testCase, {
        runId,
        makeParts: (caseId: string) =>
          makeContextParts({
            client,
            fixtures,
            called,
            db: opts.db,
            pool: opts.pool,
            userId: opts.userId,
            runStamp: runId.slice(0, 8),
            shared,
            caseId,
            notionCreated,
            slackPosted,
            calendarCreated,
            driveCreated,
          }),
      });
      if (outcome.status !== "pass") failed.add(testCase.id);
      // COVERAGE IS CHECKED IN BOTH DIRECTIONS, which is what lets a case
      // about the gateway itself declare nothing. Declaring a tool it never
      // called would overstate what the suite proves; calling one it never
      // declared would leave that tool reported as uncovered while a case
      // exercises it, which is the quieter of the two and the reason the
      // second half exists.
      const mismatch = coverageMismatch(testCase.covers, called, testCase.cleanupCalls);
      if (outcome.status === "pass" && mismatch.length > 0) {
        return { ...outcome, status: "fail" as const, evidence: [...outcome.evidence, ...mismatch] };
      }
      return outcome;
    });

    for (const { testCase, result, skipped } of executed) {
      if (skipped) {
        await record({
          caseId: testCase.id,
          kind: "case",
          status: "skip",
          cleanup: "none_needed",
          durationMs: 0,
          evidence: [skipped],
        });
        continue;
      }
      if (!result) continue;
      await record({
        caseId: result.caseId,
        kind: "case",
        status: result.status,
        cleanup: result.cleanup,
        durationMs: result.durationMs,
        evidence: result.evidence,
      });
    }

    // 4. CONTRACT, one per served tool, four at a time.
    const covered = new Set(opts.selected.flatMap((c) => c.covers));
    const queue = [...served];
    const contractStarted = Date.now();
    await Promise.all(
      Array.from({ length: Math.min(PROBE_CONCURRENCY, Math.max(served.length, 1)) }, async () => {
        for (;;) {
          const tool = queue.shift();
          if (!tool) return;
          const started = Date.now();
          const unmapped = unmappedProbeRole(fixtures, tool.name);
          if (unmapped) {
            // NOT RUN, not failed: the probe would need an account, none is
            // mapped for the role, and a plugin call never falls back to the
            // default. The same absence skips a case (SCRUM-366).
            await record({
              caseId: `contract:${tool.name}`,
              kind: "contract",
              status: "skip",
              cleanup: "none_needed",
              durationMs: 0,
              evidence: [`skipped: no account is mapped for ${unmapped}, so the probe was not sent`],
            });
            continue;
          }
          const outcome = await checkContract(contractSubjectFor(tool), async (name) => {
            /* `{}` apart from the account. A read handler that ignores its
             * required argument would otherwise run on the default account. */
            // A probe runs as the first role its plugin accepts. An unknown
            // plugin gets no role and `accountArgs` refuses it.
            const probeRole = rolesFor(pluginOf(name) ?? "")?.[0] ?? "sender";
            const result = await client.callTool(name, accountArgs(fixtures, name, {}, probeRole));
            return { content: result.content, isError: result.isError };
          });
          await record({
            caseId: `contract:${tool.name}`,
            kind: "contract",
            status: outcome.status,
            cleanup: "none_needed",
            // REAL, because the first baseline recorded zero here and so
            // could not say which half of nine minutes was the probes.
            durationMs: Date.now() - started,
            evidence: [`steps: ${outcome.steps.join(", ")}`, ...outcome.evidence],
          });
        }
      })
    );
    const contractMs = Date.now() - contractStarted;

    // 5. UNCOVERED, one per served tool no case exercises. A run with any of
    // these is not fully green, which is the point: the honest first number
    // is every tool uncovered.
    const uncoveredStarted = Date.now();
    for (const tool of served) {
      if (covered.has(tool.name)) continue;
      /* A DECISION AND A GAP READ THE SAME in a list of uncovered tools, so
       * the ones that are decisions say so here rather than in a commit
       * message nobody has open while looking at the run. */
      const onPurpose = UNCOVERED_ON_PURPOSE[tool.name];
      await record({
        caseId: `uncovered:${tool.name}`,
        kind: "uncovered",
        status: "uncovered",
        cleanup: "none_needed",
        durationMs: 0,
        evidence: onPurpose
          ? [`uncovered on purpose: ${onPurpose}`]
          : ["no registered case declares this tool in its covers"],
      });
    }

    // Where the wall clock went, as a row rather than as a log line nobody
    // will have kept. A run that is slow and cannot say why gets optimised
    // by guesswork.
    await record({
      caseId: "timing",
      kind: "case",
      status: "pass",
      cleanup: "none_needed",
      durationMs: contractMs,
      evidence: [
        `contract probes: ${served.length} tools in ${contractMs} ms at concurrency ${PROBE_CONCURRENCY}`,
        `uncovered rows: ${Date.now() - uncoveredStarted} ms`,
      ],
    });

    await finishRun(db, runId, { status: "finished", totals, toolsServed: served.length });
  } finally {
    await client.close().catch(() => {});
  }
}

/**
 * What a case declares but this run cannot supply. Exported so the rule can
 * be tested directly: a case with an unmapped role must SKIP, and never fall
 * back to whatever account happens to be default.
 */
export function missingMappingsFor(
  testCase: { accounts: AccountRole[]; fixtures?: FixtureKey[] },
  fixtures: ReturnType<typeof parseFixtureMap>
): string[] {
  return fixtures.missingFor({ accounts: testCase.accounts, fixtures: testCase.fixtures });
}

/**
 * Plugins this machine and this identity cannot actually exercise, with the
 * reason in words.
 *
 * Two different facts, both about the ENVIRONMENT rather than the product:
 * the plugin has no checkout here, or the identity running the suite has
 * never connected that plugin's service. Either way its tools are in the
 * registry, so they are served, so a case calling one fails on something
 * nobody can fix by reading the code.
 *
 * Failing to read the connections is NOT treated as "not connected": that
 * would turn a database hiccup into a run that skipped half its cases and
 * called it environment. It reports nothing blocked and lets the cases run
 * and fail honestly.
 */
export async function unusablePlugins(
  db: Database,
  userId: string,
  notInstalled: readonly string[]
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const slug of notInstalled) out.set(slug, "the plugin is not installed on this machine");

  let connected: Set<string>;
  try {
    const rows = await db
      .select({ service: serviceConnections.service })
      .from(serviceConnections)
      .where(personalConnectionsOf(userId));
    connected = new Set(rows.map((r) => r.service));
  } catch {
    return out;
  }

  for (const [slug, service] of Object.entries(PLUGIN_SERVICE_MAP)) {
    if (out.has(slug)) continue;
    if (!connected.has(service)) {
      out.set(slug, `this identity has no ${service} connection on this database`);
    }
  }
  // A vendor's own tools need no checkout here, only the connection.
  for (const vendor of vendorConnectors()) {
    if (!connected.has(vendor.id)) {
      out.set(vendor.upstream.slug, `this identity has no ${vendor.id} connection on this database`);
    }
  }
  return out;
}

/** The unusable plugins a case's covered tools belong to. */
export function pluginsBlocking(
  testCase: { covers: readonly string[] },
  unusable: ReadonlyMap<string, string>
): [string, string][] {
  const slugs = new Set(
    testCase.covers.map(pluginOf).filter((slug): slug is string => slug !== null)
  );
  return [...slugs]
    .filter((slug) => unusable.has(slug))
    .map((slug) => [slug, unusable.get(slug)!] as [string, string]);
}

/**
 * What a case covers that this run's `tools/list` does not carry.
 *
 * Separate from `missingMappingsFor` because the remedy is different: an
 * unmapped role is a configuration gap, an unserved tool is a registry gap
 * on whichever database this gateway is pointed at. Both skip, and both say
 * which.
 *
 * A case covering nothing is unaffected, which is what lets the cases about
 * the gateway itself run anywhere.
 */
export function unservedToolsFor(
  testCase: { covers: readonly string[] },
  served: ReadonlySet<string>
): string[] {
  return testCase.covers.filter((tool) => !served.has(tool));
}

/**
 * Coverage checked in BOTH directions.
 *
 * Declaring a tool a case never called overstates what the suite proves.
 * Calling one it never declared leaves that tool reported as uncovered while
 * a case exercises it, which is the quieter of the two and the reason the
 * second half exists. An empty declaration is fine: a case about the gateway
 * itself exercises no tool.
 */
export function coverageMismatch(
  covers: readonly string[],
  called: readonly string[],
  cleanupCalls: readonly string[] = []
): string[] {
  const declaredButUncalled = covers.filter((t) => !called.includes(t));
  const calledButUndeclared = [...new Set(called)].filter((t) => !covers.includes(t) && !cleanupCalls.includes(t));
  return [
    declaredButUncalled.length ? `declares ${declaredButUncalled.join(", ")} but never called it` : "",
    calledButUndeclared.length ? `called ${calledButUndeclared.join(", ")} without declaring it in covers` : "",
  ].filter(Boolean);
}

/**
 * The half of a case's context that talks to the outside.
 *
 * `call` is where the ACCOUNT is injected and where the send guard sits. A
 * case names a role and never an address, and it cannot pass an `account`
 * argument of its own: that would be a case choosing whose mailbox to touch.
 */
export function makeContextParts(opts: {
  client: RunnerClient;
  /** This RUN's stamp prefix, so the trash helper can recognise mail this
   * run sent, including mail another case in the same run sent. Absent in
   * the unit tests that exercise the pure half. */
  runStamp?: string;
  fixtures: ReturnType<typeof parseFixtureMap>;
  called: string[];
  /** Only the three `ctx.gateway` questions need these, and both are
   * optional so the pure half of this context stays testable with neither a
   * database nor a plugin process. A case that asks without them is told so
   * rather than reading a made-up answer. */
  db?: Database;
  pool?: ConnectionPool;
  /** The identity the run lists tools as, so A4 knows which services gate
   * what it is served. */
  userId?: string;
  /**
   * What each case shared, keyed by case id, and WHICH case is asking.
   *
   * These were stubs: `from()` returned `{}` and `share()` did nothing, so
   * a case reading `ctx.from("D10").messageId` got undefined and carried on
   * with it. Nothing failed, because the value only had to be absent, not
   * wrong. D12 and D13 have ridden on D10's share since batch 4d against
   * exactly nothing, and the Sheets lifecycle would have called eleven
   * steps with `spreadsheet_id: undefined`.
   *
   * Optional so the pure half of this context stays testable with no run
   * around it; a case that shares without them is told so rather than
   * silently writing into the void.
   */
  shared?: Map<string, Record<string, unknown>>;
  caseId?: string;
  /** The Notion objects this RUN created, recorded from each create's
   * answer as it passes through `dispatch`, so later writes in the run may
   * reach them (SCRUM-366). Absent in unit tests, which get an empty set. */
  notionCreated?: NotionCreated;
  /** The ts of each message this RUN posted in the Slack fixture channel,
   * recorded from each post's answer as it passes through `dispatch`, so
   * later writes in the run may reach them (SCRUM-454). Absent in unit
   * tests, which get an empty set. */
  slackPosted?: SlackPosted;
  /** The ids of the calendar events this RUN created, recorded from each
   * create's answer as it passes through `dispatch`, so later updates and
   * deletes may reach them (SCRUM-531). Absent in unit tests, which get an
   * empty set. */
  calendarCreated?: CalendarCreated;
  /** The ids of the Drive files and folders this RUN created, recorded from each
   * create's answer as it passes through `dispatch`, so a later delete for
   * good may reach them. Absent in unit tests, which get an empty set. */
  driveCreated?: DriveCreated;
}): ContextParts {
  const { client, fixtures, called } = opts;
  // A value nothing can contain, so an absent stamp refuses every trash
  // rather than permitting any.
  const runStamp = opts.runStamp ?? "\u0000no-stamp";
  const notionCreated = opts.notionCreated ?? newNotionCreated();
  const slackPosted = opts.slackPosted ?? newSlackPosted();
  const calendarCreated = opts.calendarCreated ?? newCalendarCreated();
  const driveCreated = opts.driveCreated ?? newDriveCreated();

  const needs = (what: string) => {
    throw new Error(`ctx.gateway.${what}: this run has no database or plugin pool`);
  };

  /**
   * THE GUARD MUST INSPECT THE OBJECT THE TOOL WILL ACT ON, which means the
   * same account. These pinned `sender` while the call might be dispatched
   * as `reader` — D12 replies as the reader — so the guard could read one
   * mailbox and the tool act in another. It failed closed (an id from the
   * other mailbox is simply not found, so the guard refused), but a guard
   * whose safety rests on a lookup MISSING is not a guard, it is a
   * coincidence. Built per call now, for the role that call runs as.
   */
  const lookupsFor = (role: AccountRole): GuardLookups => {
    return {
      /* A DRAFT ID IS NOT A MESSAGE ID: `gmail_read` is
       * `users.messages.get` underneath and errors on a draft id, so this
       * asked the wrong resource and the lookup returned null, which meant
       * `gmail_send_draft` refused every time. Drafts have their own
       * resource, and reading one is a read. */
      async readDraft(draftId) {
        const result = await client.callTool(
          "gws-mcp__gws_run",
          accountArgs(
            fixtures,
            "gws-mcp__gws_run",
            {
              service: "gmail",
              resource: "users.drafts",
              method: "get",
              params: { userId: "me", id: draftId, format: "metadata" },
            },
            role
          )
        );
        return parseHeaders(result);
      },
      async readMessage(messageId) {
        const result = await client.callTool(
          "gws-mcp__gmail_read",
          accountArgs(fixtures, "gws-mcp__gmail_read", { message_id: messageId }, role)
        );
        return parseHeaders(result);
      },
      /* SCRUM-428: the subjects of a whole thread, for the tools that move
       * one. A read, through the same raw call readDraft uses. */
      async readThreadSubjects(threadId) {
        const result = await client.callTool(
          "gws-mcp__gws_run",
          accountArgs(
            fixtures,
            "gws-mcp__gws_run",
            {
              service: "gmail",
              resource: "users.threads",
              method: "get",
              params: { userId: "me", id: threadId, format: "metadata", metadataHeaders: ["Subject"] },
            },
            role
          )
        );
        return threadSubjects(result);
      },
    };
  };


  /* Ids the trash helper has stamp-verified, for the one call each. The
   * guard refuses a trash for anything not in here, so the helper cannot be
   * bypassed by a case assembling the call itself — and the helper routes
   * through this same dispatch rather than round the side of it, which is
   * what it did at first. A second path is a second set of rules. */
  const trashable = new Set<string>();

  /**
   * The NAME of the workspace mapped for `role`, as the gateway lists it
   * (SCRUM-366), for a call routed the way a user would type the account.
   *
   * Read from the gateway's own `list_connected_accounts` for the mapped
   * workspace id, so the case still never chooses an account: the mapping
   * does, and only the spelling changes. Refused, never guessed, when no
   * listed account carries that id, or when the name would match more than
   * one account (the gateway would refuse it too, and a red that reads as
   * the connector's would be a configuration fact). The name never goes
   * into an error: a workspace name is set by whoever administers it.
   */
  const workspaceNameFor = async (role: AccountRole, workspaceId: string): Promise<string> => {
    const listed = await client.callTool(
      "list_connected_accounts",
      accountArgs(fixtures, "list_connected_accounts", {}, role)
    );
    let rows: Record<string, unknown>[] = [];
    try {
      const grouped: unknown = JSON.parse(resultText(listed));
      if (grouped && typeof grouped === "object" && !Array.isArray(grouped)) {
        rows = Object.values(grouped as Record<string, unknown>)
          .flatMap((v) => (Array.isArray(v) ? v : []))
          .filter((r): r is Record<string, unknown> => !!r && typeof r === "object");
      }
    } catch {
      rows = [];
    }
    const name = rows.find((r) => r.workspace_id === workspaceId)?.workspace;
    if (typeof name !== "string" || name === "") {
      throw new Error(`no connected account carries the workspace mapped for ${role}, so it has no name to route by`);
    }
    const matching = rows.filter((r) => r.email === name || r.workspace === name || r.workspace_id === name);
    if (matching.length !== 1) {
      throw new Error(
        `the workspace name mapped for ${role} names ${matching.length} connected accounts, so routing by it would be refused`
      );
    }
    return name;
  };

  /** The ONE place a tool is dispatched: account injection, then the send
   * guard, then the call. Everything the context offers goes through it. */
  const dispatch = async (
    tool: string,
    args: Record<string, unknown>,
    role: AccountRole,
    route?: "workspace-name"
  ) => {
    let workspaceName: string | null = null;
    if (route === "workspace-name") {
      if (!isWorkspaceRole(role)) {
        throw new Error(`${tool}: ${role} names no workspace, so it cannot be routed by a workspace name`);
      }
      // The same refusals as any call (plugin, role, mapping) BEFORE the
      // lookup, so a call that could never be sent costs nothing.
      const workspaceId = accountArgs(fixtures, tool, {}, role).account;
      if (typeof workspaceId !== "string") throw new Error(`${tool}: a gateway built-in takes no account to route`);
      workspaceName = await workspaceNameFor(role, workspaceId);
    }
    const routedName = workspaceName;
    /* BUILT ONCE, and the same object is checked and sent. Built twice, a
     * caller changing its own `args` while the guard awaited a lookup
     * would send something the guard never saw. Deep-copied so a nested
     * `params` cannot be changed underneath it either. A name route swaps
     * only what the mapping answers for this role. */
    const sent = accountArgs(
      routedName === null ? fixtures : { account: () => routedName },
      tool,
      structuredClone(args),
      role
    );
    const verdict = await checkSend(tool, sent, {
      readerEmail: fixtures.account("reader"),
      senderEmail: fixtures.account("sender"),
      // The role this call runs as, so the guard reads the mailbox the tool
      // will act in rather than a different one.
      lookups: lookupsFor(role),
      trashable,
      runStamp,
      notion: {
        page: fixtures.fixture("notionPage"),
        dataSource: fixtures.fixture("notionDataSource"),
        database: fixtures.fixture("notionDatabase"),
        created: notionCreated,
      },
      brevo: {
        contact: fixtures.fixture("brevoContact"),
        secondList: fixtures.fixture("brevoSecondList"),
        draftCampaign: fixtures.fixture("brevoDraftCampaign"),
      },
      slack: {
        channel: fixtures.fixture("slackChannel"),
        self: fixtures.account("slack"),
        posted: slackPosted,
      },
      calendar: {
        created: calendarCreated,
        doc: fixtures.fixture("doc"),
      },
      drive: { created: driveCreated },
    });
    if (!verdict.ok) throw new Error(verdict.reason);
    const result = await client.callTool(tool, sent);
    // Only an answer that is not an error names something the run created.
    if (!result.isError) {
      recordNotionCreated(notionCreated, tool, resultText(result));
      recordSlackPosted(slackPosted, fixtures.fixture("slackChannel"), tool, resultText(result));
      recordCalendarCreated(calendarCreated, tool, resultText(result));
      recordDriveCreated(driveCreated, tool, resultText(result));
    }
    return result;
  };

  return {
    async call(tool, args, callOpts) {
      if ("account" in args) {
        throw new Error(`${tool}: a case may not pass account; declare a role and use { as }`);
      }
      const role = callOpts?.as ?? "sender";
      // A GATEWAY BUILT-IN TAKES NO ACCOUNT. `account` picks between a
      // user's connected accounts for a PLUGIN tool; a built-in has no such
      // notion, and handing one an argument its schema never declared is
      // both a rejection waiting to happen and an address in a call that
      // had no business carrying one. Built-ins are the unnamespaced names.
      const result = await dispatch(tool, args, role, callOpts?.route);
      called.push(tool);
      return result;
    },
    async rpc(method) {
      if (method !== "tools/list") {
        throw new Error(`ctx.rpc: only tools/list is available, got ${JSON.stringify(method)}`);
      }
      return { tools: await client.listTools() };
    },
    http: createHttpFetcher(loopbackBase(getEnv().GATEWAY_PORT)),
    gateway: {
      registrySurface: () =>
        opts.db && opts.pool ? registrySurface(opts.db, opts.pool, opts.userId) : needs("registrySurface"),
      classify: (names) => classifyTools(names),
      nonAdminView: () =>
        opts.db ? nonAdminView(opts.db, fixtures.user("nonAdmin") ?? undefined) : needs("nonAdminView"),
    },
    async trashOwnMessage(messageId: string, callOpts?: { as?: AccountRole }): Promise<TrashOutcome> {
      const role = callOpts?.as ?? "sender";
      /* AN UNMAPPED ROLE REFUSES rather than falling through to whatever
       * account happens to be default. `ctx.address` already works this
       * way; a cleanup that trashes mail in an account nobody chose is the
       * version of that mistake with consequences. */
      if (fixtures.account(role) === null) {
        throw new Error(`trashOwnMessage: no account is mapped for ${role}`);
      }

      /* THE RUN STAMP, not this case's.
       *
       * Every case in a run shares the run prefix, and a cross-case ride
       * needs it: D12 trashes a reply to D10's message, so the subject it
       * has to recognise carries D10's stamp. Checking the case stamp
       * refused exactly the cleanups that matter, which would have left
       * live mail behind while reporting success. The run prefix is still
       * bounded to mail THIS RUN sent. */
      const read = await dispatch("gws-mcp__gmail_read", { message_id: messageId }, role);
      // ALREADY GONE: Gmail's own miss, for this id and no other. Nothing is
      // written, so the stamp check below has nothing to guard.
      if (read.isError && gmailHasNoMessage(read, messageId)) return "already_gone";
      const subject = parseHeaders(read)?.subject ?? "";
      if (!subject.includes(runStamp) || !subject.includes(SUBJECT_PREFIX)) {
        throw new Error(
          `trashOwnMessage refused: that message's subject does not carry this run's stamp and ${SUBJECT_PREFIX}`
        );
      }

      if (labelIdsOf(read).includes("TRASH")) return "already_in_trash";

      // The capability, for this one call. The guard refuses a trash for
      // any id not in here, so this is what authorises it rather than a
      // comment saying the helper is careful.
      trashable.add(messageId);
      let trashed;
      try {
        trashed = await dispatch(
          "gws-mcp__gws_run",
          {
            service: "gmail",
            resource: "users.messages",
            method: "trash",
            params: { userId: "me", id: messageId },
          },
          role
        );
      } finally {
        trashable.delete(messageId);
      }
      if (trashed.isError && gmailHasNoMessage(trashed, messageId)) return "already_gone";
      if (trashed.isError) {
        throw new Error(`trashOwnMessage: Gmail refused the trash: ${clip(resultText(trashed).trim())}`);
      }

      // VERIFIED BY ABSENCE, never by the trash call's own answer. The
      // whole batch exists because a success response is not evidence. A
      // search that failed proves nothing either way, so it is residue too.
      const found = await dispatch(
        "gws-mcp__gmail_search",
        { query: `subject:"${runStamp}"`, max_results: 25 },
        role
      );
      const text = resultText(found);
      if (found.isError) throw new Error(`trashOwnMessage: could not search to confirm the trash: ${clip(text.trim())}`);
      if (text.includes(messageId)) throw new Error("trashOwnMessage: the message is still found after Gmail answered the trash");
      return "trashed";
    },
    address(role: AccountRole) {
      const value = fixtures.account(role);
      if (!value) throw new Error(`no address is mapped for ${role}`);
      return value;
    },
    fixture(key: FixtureKey) {
      const value = fixtures.fixture(key);
      if (!value) throw new Error(`no fixture is mapped for ${key}`);
      return value;
    },
    /* READ-ONLY, AND A COPY. A case handing another case its own mutable
     * object would let step nine change what step two believes it shared,
     * and the failure would surface somewhere with no connection to either. */
    from(caseId: string) {
      if (!opts.shared) throw new Error(`ctx.from is not available here, so ${caseId} cannot be read`);
      const found = opts.shared.get(caseId);
      if (!found) {
        /* Named, and refused. Returning `{}` is how this went unnoticed:
         * every read off it was undefined and every case carried on.
         *
         * The message says what is TRUE rather than guessing the cause. An
         * earlier version told the reader to declare `needs`, which sent
         * whoever hit it to a declaration that was already correct while
         * the real fault was the scheduler starting them too early. */
        throw new Error(
          `${caseId} shared nothing this run, so there is nothing for this case to read from it`
        );
      }
      return { ...found };
    },
    share(values: Record<string, unknown>) {
      if (!opts.shared || !opts.caseId) {
        throw new Error("ctx.share is not available here, so nothing would read what this case shared");
      }
      opts.shared.set(opts.caseId, { ...(opts.shared.get(opts.caseId) ?? {}), ...values });
    },
  };
}

/**
 * Headers out of a `gmail_read` result, for the send guard's two lookups.
 *
 * IT READ ONLY THE TOP LEVEL AND THAT MADE THE GUARD A STUB. Called without
 * `text_only`, the tool returns the raw Gmail resource, where headers live
 * in `payload.headers[]` as `{name, value}` pairs; nothing lifts them to
 * the top. So every field came back undefined, which meant `gmail_reply`
 * refused every time (its target was the empty string) and `gmail_send_draft`
 * refused every time. Fail-closed, so nothing unsafe happened — but D11,
 * D12 and E15 could never have passed, and a guard that refuses everything
 * is indistinguishable from a guard that works until the day it stops
 * refusing.
 *
 * Both shapes are read, flattened first. A header the message does not
 * carry stays undefined rather than becoming "", because the reply guard
 * treats a present-but-empty Reply-To differently from an absent one.
 */
/** The Subject of every message in a `users.threads.get` result, or null
 * when the thread cannot be read. A message with no Subject header counts as
 * an empty subject, which the guard then refuses. */
export function threadSubjects(result: ToolResult): string[] | null {
  if (result.isError) return null;
  try {
    const parsed = JSON.parse(resultText(result)) as { messages?: { payload?: { headers?: { name?: string; value?: string }[] } }[] };
    if (!Array.isArray(parsed.messages)) return null;
    return parsed.messages.map(
      (m) => m.payload?.headers?.find((h) => typeof h?.name === "string" && h.name.toLowerCase() === "subject")?.value ?? ""
    );
  } catch {
    return null;
  }
}

/** Gmail's answer for a message id it has no message by (the plugin's
 * `not-found.ts` "gmail users.messages" row), for exactly this id. */
function gmailHasNoMessage(result: ToolResult, messageId: string): boolean {
  const words = resultText(result).trim();
  const opening = `Gmail has no message with the id ${messageId} `;
  return words.startsWith(opening) && /\(Google: 404 /.test(words);
}

/** The label ids of a `gmail_read` answer in Gmail's own message JSON. */
function labelIdsOf(result: ToolResult): string[] {
  if (result.isError) return [];
  try {
    const ids = (JSON.parse(resultText(result)) as { labelIds?: unknown }).labelIds;
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

function parseHeaders(result: ToolResult) {
  if (result.isError) return null;
  try {
    const parsed = JSON.parse(resultText(result)) as Record<string, unknown>;

    const raw = (parsed.payload ?? (parsed.message as Record<string, unknown> | undefined)?.payload) as
      | { headers?: { name?: string; value?: string }[] }
      | undefined;
    const fromPayload = new Map<string, string>();
    for (const header of raw?.headers ?? []) {
      if (typeof header?.name === "string" && typeof header.value === "string") {
        fromPayload.set(header.name.toLowerCase(), header.value);
      }
    }

    const pick = (...names: string[]) => {
      for (const name of names) {
        const value = parsed[name];
        if (typeof value === "string") return value;
      }
      for (const name of names) {
        const value = fromPayload.get(name.toLowerCase().replace(/_/g, "-"));
        if (typeof value === "string") return value;
      }
      return undefined;
    };

    return {
      to: pick("to", "To"),
      cc: pick("cc", "Cc"),
      bcc: pick("bcc", "Bcc"),
      subject: pick("subject", "Subject"),
      from: pick("from", "From"),
      replyTo: pick("reply_to", "replyTo", "Reply-To"),
    };
  } catch {
    return null;
  }
}


/** The declared roles that share an account with another declared role,
 * for a case that says its accounts must differ. Empty otherwise. */
export function sharedAccountsFor(
  testCase: { accounts: AccountRole[]; distinctAccounts?: true },
  fixtures: Pick<ReturnType<typeof parseFixtureMap>, "account">
): AccountRole[] {
  if (!testCase.distinctAccounts) return [];
  const byAddress = new Map<string, AccountRole[]>();
  for (const role of testCase.accounts) {
    const address = fixtures.account(role);
    if (address === null) continue;
    byAddress.set(address, [...(byAddress.get(address) ?? []), role]);
  }
  return [...byAddress.values()].filter((roles) => roles.length > 1).flat();
}

/**
 * The plugins to record a sha for, from the REGISTRY rather than a list in
 * this file.
 *
 * It was a hardcoded pair, which is the kind of list that is right until
 * someone installs a third plugin and the run quietly stops recording it.
 * A slug with no checkout still reports null, which is the honest answer and
 * is what a local gateway says about a plugin it does not have installed.
 */
export async function activePluginSlugs(db: Database): Promise<string[]> {
  try {
    const rows = await db
      .select({ slug: mcpServers.slug })
      .from(mcpServers)
      .where(eq(mcpServers.status, "active"));
    return rows.map((r) => r.slug).sort();
  } catch {
    return [];
  }
}

/** Read or write comes from the classifier the agent's approval gate uses,
 * which fails closed, or from a built-in's own declaration. */
export function contractSubjectFor(tool: {
  name: string;
  inputSchema?: Record<string, unknown>;
}): ContractSubject {
  return {
    name: tool.name,
    schema: tool.inputSchema,
    // A built-in has no registry row by design and is not missing one.
    registryEnabled: true,
    isRead: !isWriteTool(tool.name),
  };
}
