import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "@datatorag-mcp/db";
import type { ScheduleRow } from "./store";

/* What one tick does before it runs anything: nothing at all while
 * scheduling is off, one sweep of runs a dead process left behind, and a
 * log line when it is skipped because an earlier tick is still working. */

const flag = vi.hoisted(() => ({ on: true }));
vi.mock("./scheduling-flag", () => ({
  get SCHEDULING_UI() {
    return flag.on;
  },
}));
vi.mock("./engine", () => ({ mastraEngine: () => ({}) }));
const runSchedule = vi.fn();
vi.mock("./run", () => ({ runSchedule: (...a: unknown[]) => runSchedule(...a) }));
const getSkillBySlug = vi.fn();
vi.mock("@/lib/skills", () => ({ getSkillBySlug: (...a: unknown[]) => getSkillBySlug(...a) }));
vi.mock("@datatorag-mcp/config", async (importActual) => ({
  ...(await importActual<typeof import("@datatorag-mcp/config")>()),
  getEnv: () => ({ PUBLIC_APP_URL: "https://example.test", LEADS_CONFIRMATION_FROM: "x@example.test" }),
}));

const DUE = new Date("2026-09-09T14:00:00Z");
const NOW = new Date("2026-09-09T14:00:30Z");
const schedule = (): ScheduleRow => ({
  id: "s-1",
  userId: "user-1",
  skillSlug: "morning-brief",
  cadence: "daily",
  hour: 7,
  minute: 0,
  weekday: null,
  timezone: "America/Los_Angeles",
  paused: false,
  pausedReason: null,
  consecutiveFailures: 0,
  lastRunAt: null,
  nextRunAt: DUE,
});

/** A database that fails the test if a tick touches it. */
const untouchable = new Proxy({}, {
  get(_t, key) {
    throw new Error(`the database was touched: ${String(key)}`);
  },
}) as Database;

/** A fresh module per test: the sweep and the in-flight flag are per process. */
async function load() {
  vi.resetModules();
  const { runDueSchedules } = await import("./scheduler");
  const { memoryScheduleStore } = await import("./store");
  return { runDueSchedules, memoryScheduleStore };
}

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  flag.on = true;
  runSchedule.mockReset().mockResolvedValue({ runRowId: "run-1", status: "succeeded", delivered: "thread_only" });
  getSkillBySlug.mockReset().mockResolvedValue({ slug: "morning-brief" });
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("runDueSchedules", () => {
  it("claims and runs nothing while scheduling is off, even with a schedule due", async () => {
    flag.on = false;
    const { runDueSchedules, memoryScheduleStore } = await load();
    const store = memoryScheduleStore([schedule()]);
    expect(await runDueSchedules(untouchable, { now: NOW, deps: { store } })).toEqual({ claimed: 0, ran: 0 });
    expect(runSchedule).not.toHaveBeenCalled();
    expect(store.schedules[0]!.nextRunAt).toEqual(DUE);
  });

  it("claims and runs a due schedule when scheduling is on", async () => {
    const { runDueSchedules, memoryScheduleStore } = await load();
    const store = memoryScheduleStore([schedule()]);
    expect(await runDueSchedules(untouchable, { now: NOW, deps: { store } })).toEqual({ claimed: 1, ran: 1 });
  });

  it("logs a tick it skips because an earlier one is still running", async () => {
    const { runDueSchedules, memoryScheduleStore } = await load();
    let finish!: () => void;
    runSchedule.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () => resolve({ runRowId: "run-1", status: "succeeded", delivered: "thread_only" });
      })
    );
    const deps = { store: memoryScheduleStore([schedule()]) };
    const first = runDueSchedules(untouchable, { now: NOW, deps });
    await vi.waitFor(() => expect(runSchedule).toHaveBeenCalledTimes(1));
    expect(warn).not.toHaveBeenCalled();
    expect(await runDueSchedules(untouchable, { now: NOW, deps })).toEqual({ claimed: 0, ran: 0 });
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/tick skipped/));
    finish();
    expect(await first).toEqual({ claimed: 1, ran: 1 });
  });

  it("fails the runs a dead process left running, on the first tick only", async () => {
    const { runDueSchedules, memoryScheduleStore } = await load();
    const store = memoryScheduleStore();
    const input = { scheduleId: "s-1", userId: "user-1", skillSlug: "morning-brief", runId: "r" };
    await store.startRun(input);
    await runDueSchedules(untouchable, { now: NOW, deps: { store } });
    expect(store.runs[0]).toMatchObject({ status: "failed", finishedAt: NOW });
    expect(store.runs[0]!.error).toBeTruthy();

    await store.startRun(input);
    await runDueSchedules(untouchable, { now: NOW, deps: { store } });
    expect(store.runs[1]!.status).toBe("running");
  });

  it("still runs what is due when that sweep fails, and sweeps again on the next tick", async () => {
    const { runDueSchedules, memoryScheduleStore } = await load();
    const store = memoryScheduleStore([schedule()]);
    const sweep = vi.spyOn(store, "failInterruptedRuns").mockRejectedValueOnce(new Error("no connection"));
    expect(await runDueSchedules(untouchable, { now: NOW, deps: { store } })).toEqual({ claimed: 1, ran: 1 });
    await runDueSchedules(untouchable, { now: NOW, deps: { store } });
    await runDueSchedules(untouchable, { now: NOW, deps: { store } });
    expect(sweep).toHaveBeenCalledTimes(2);
  });
});
