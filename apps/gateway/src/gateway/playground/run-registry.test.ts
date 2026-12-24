import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  RUN_REGISTRY_TTL_MS,
  approvalAnswered,
  approvalKey,
  requestStop,
  resetRunRegistry,
  runEnded,
  runStarted,
  runStatus,
  runStep,
  skillOfRun,
  stopRequested,
  wasApprovalAnswered,
} from "./run-registry";

/**
 * SCRUM-254: what the product knows about a thread's run after the viewer
 * has gone. Process memory, like the run token accumulator: a restart
 * forgets it, which is the accepted trade.
 */
describe("run registry (SCRUM-254)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetRunRegistry();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("knows nothing about a thread that never ran", () => {
    expect(runStatus("t-none")).toBeUndefined();
  });

  it("follows a run from start, through its steps, to how it ended", () => {
    runStarted("t1", { runId: "r1", skill: "morning-brief", cap: 60 });
    expect(runStatus("t1")).toMatchObject({ runId: "r1", skill: "morning-brief", cap: 60, steps: 0, state: "running" });
    runStep("t1");
    runStep("t1");
    expect(runStatus("t1")).toMatchObject({ steps: 2, state: "running" });
    runEnded("t1", { state: "stopped", limit: "size" });
    expect(runStatus("t1")).toMatchObject({ steps: 2, state: "stopped", limit: "size" });
  });

  it("a completed run reads as completed, with no limit", () => {
    runStarted("t2", { runId: "r2", skill: null, cap: 12 });
    runStep("t2");
    runEnded("t2", { state: "completed" });
    expect(runStatus("t2")).toMatchObject({ state: "completed", steps: 1 });
    expect(runStatus("t2")?.limit).toBeUndefined();
  });

  it("a failed run reads as failed", () => {
    runStarted("t3", { runId: "r3", skill: "morning-brief", cap: 60 });
    runEnded("t3", { state: "failed" });
    expect(runStatus("t3")).toMatchObject({ state: "failed" });
  });

  it("a new run on the same thread replaces the old record", () => {
    runStarted("t4", { runId: "r4a", skill: null, cap: 12 });
    runStep("t4");
    runEnded("t4", { state: "completed" });
    runStarted("t4", { runId: "r4b", skill: "inbox-triage", cap: 60 });
    expect(runStatus("t4")).toMatchObject({ runId: "r4b", steps: 0, state: "running" });
  });

  it("a step or an end for a thread it does not know is ignored, not invented", () => {
    runStep("t-unknown");
    runEnded("t-unknown", { state: "completed" });
    expect(runStatus("t-unknown")).toBeUndefined();
  });

  it("forgets a record after its time to live, so a run lost to a restart-free stall does not read as running forever", () => {
    runStarted("t5", { runId: "r5", skill: null, cap: 12 });
    vi.advanceTimersByTime(RUN_REGISTRY_TTL_MS - 1);
    expect(runStatus("t5")).toBeDefined();
    vi.advanceTimersByTime(2);
    expect(runStatus("t5")).toBeUndefined();
  });

  it("a step refreshes the time to live", () => {
    runStarted("t6", { runId: "r6", skill: null, cap: 12 });
    vi.advanceTimersByTime(RUN_REGISTRY_TTL_MS - 1);
    runStep("t6");
    vi.advanceTimersByTime(RUN_REGISTRY_TTL_MS - 1);
    expect(runStatus("t6")).toMatchObject({ steps: 1 });
  });
});

/* SCRUM-258: the user's Stop is a request keyed by the run id the client
 * was told, read by the step processor before the next model call. */
describe("a stop request (SCRUM-258)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetRunRegistry();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("is false until asked, true after, and keyed by run id", () => {
    expect(stopRequested("r-a")).toBe(false);
    requestStop("r-a");
    expect(stopRequested("r-a")).toBe(true);
    expect(stopRequested("r-b")).toBe(false);
  });

  it("a run stopped by the user records the user limit", () => {
    runStarted("t9", { runId: "r9", skill: "morning-brief", cap: 60 });
    runStep("t9");
    runEnded("t9", { state: "stopped", limit: "user" });
    expect(runStatus("t9")).toMatchObject({ state: "stopped", limit: "user", steps: 1 });
  });

  it("forgets a stop request after the time to live", () => {
    requestStop("r-old");
    vi.advanceTimersByTime(RUN_REGISTRY_TTL_MS + 1);
    expect(stopRequested("r-old")).toBe(false);
  });
});

/* The chat route reads what a run is from this record when an approval
 * answer comes back, because the answer itself does not say. */
describe("the skill a run was started with", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetRunRegistry();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("is the slug for a skill run and null for an ordinary one", () => {
    runStarted("t1", { runId: "r1", skill: "morning-brief", cap: 60 });
    runStarted("t2", { runId: "r2", skill: null, cap: 12 });
    expect(skillOfRun("t1", "r1")).toBe("morning-brief");
    expect(skillOfRun("t2", "r2")).toBeNull();
  });

  it("stays the same after the run stops for an approval, steps again, and ends", () => {
    runStarted("t1", { runId: "r1", skill: "morning-brief", cap: 60 });
    runEnded("t1", { state: "completed" });
    runStep("t1");
    runEnded("t1", { state: "stopped", limit: "steps" });
    expect(skillOfRun("t1", "r1")).toBe("morning-brief");
  });

  it("is null for a run this thread's record does not name", () => {
    runStarted("t1", { runId: "r1", skill: "morning-brief", cap: 60 });
    // Another run id on the thread, the same run id on another thread, and
    // a thread nobody started.
    expect(skillOfRun("t1", "r-other")).toBeNull();
    expect(skillOfRun("t2", "r1")).toBeNull();
    expect(skillOfRun("t-none", "r1")).toBeNull();
    // A later run on the thread replaces the record.
    runStarted("t1", { runId: "r2", skill: null, cap: 12 });
    expect(skillOfRun("t1", "r1")).toBeNull();
  });

  it("is null once the record has expired or the process has forgotten it", () => {
    runStarted("t1", { runId: "r1", skill: "morning-brief", cap: 60 });
    vi.advanceTimersByTime(RUN_REGISTRY_TTL_MS + 1);
    expect(skillOfRun("t1", "r1")).toBeNull();
    runStarted("t1", { runId: "r1", skill: "morning-brief", cap: 60 });
    resetRunRegistry();
    expect(skillOfRun("t1", "r1")).toBeNull();
  });
});

describe("approval answers already handed to the runtime", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetRunRegistry();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("an id is not answered until it is marked, and only that id is", () => {
    expect(wasApprovalAnswered("r1::c1")).toBe(false);
    approvalAnswered("r1::c1");
    expect(wasApprovalAnswered("r1::c1")).toBe(true);
    expect(wasApprovalAnswered("r1::c2")).toBe(false);
  });

  it("an id it has forgotten reads as not answered", () => {
    approvalAnswered("r1::c1");
    vi.advanceTimersByTime(RUN_REGISTRY_TTL_MS + 1);
    expect(wasApprovalAnswered("r1::c1")).toBe(false);
    approvalAnswered("r1::c1");
    resetRunRegistry();
    expect(wasApprovalAnswered("r1::c1")).toBe(false);
  });

  it("keeps an id under a key of one fixed size, however long the id is", () => {
    const short = "r1::c1";
    const long = `r1::${"x".repeat(1_000_000)}`;
    for (const id of [short, long, ""]) expect(approvalKey(id)).toMatch(/^[0-9a-f]{64}$/);
    // Different ids, different keys; the same id, the same key.
    expect(approvalKey(long)).not.toBe(approvalKey(short));
    expect(approvalKey(long)).not.toBe(approvalKey(`${long}y`));
    expect(approvalKey(short)).toBe(approvalKey("r1::c1"));
    // A long id is remembered like any other, and is itself no key.
    approvalAnswered(long);
    expect(wasApprovalAnswered(long)).toBe(true);
    expect(wasApprovalAnswered(`${long}y`)).toBe(false);
  });

  it("holds a bounded number of ids: the oldest make room for the newest", () => {
    for (let i = 0; i < 2000; i++) approvalAnswered(`run::call-${i}`);
    // The newest thousand are all remembered.
    for (let i = 1000; i < 2000; i++) expect(wasApprovalAnswered(`run::call-${i}`), String(i)).toBe(true);
    // The oldest were dropped, and read as not yet answered.
    for (let i = 0; i < 900; i++) expect(wasApprovalAnswered(`run::call-${i}`), String(i)).toBe(false);
  });
});
