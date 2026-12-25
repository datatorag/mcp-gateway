import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MAX_APPROVAL_ANSWERS, MAX_NEW_APPROVAL_ANSWERS } from "./run-ownership";
import {
  MAX_ANSWERS_PER_USER,
  MAX_ANSWER_REQUESTS_IN_FLIGHT,
  MAX_DISPATCHED_CALLS,
  MAX_DISPATCHED_PER_USER,
  MAX_HELD_ANSWERS,
  RUN_REGISTRY_TTL_MS,
  answerRequestStarted,
  approvalAnswered,
  approvalKey,
  dispatchedBefore,
  dispatchOnce,
  requestStop,
  resetRunRegistry,
  runEnded,
  runStarted,
  runStatus,
  runStep,
  kindOfRun,
  skillOfRun,
  stopRequested,
  takeApproval,
  wasApprovalAnswered,
  type ApprovalTake,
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

/* `skillOfRun` answers null for an ordinary run and for a run it has no
 * record of, which a caller that must not guess cannot tell apart. This
 * answers one of three, and "ordinary" only from a record that says so. */
describe("what kind of run a record says a run is", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetRunRegistry();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("is skill for a skill run and ordinary for an ordinary one, each from its own record", () => {
    runStarted("t1", { runId: "r1", skill: "morning-brief", cap: 60 });
    runStarted("t2", { runId: "r2", skill: null, cap: 12 });
    expect(kindOfRun("t1", "r1")).toBe("skill");
    expect(kindOfRun("t2", "r2")).toBe("ordinary");
    // And it stays so after the run steps, stops for an approval, and ends.
    runStep("t2");
    runEnded("t2", { state: "completed" });
    expect(kindOfRun("t2", "r2")).toBe("ordinary");
  });

  it("is unknown, never ordinary, for a run the thread's record does not name", () => {
    runStarted("t1", { runId: "r1", skill: null, cap: 12 });
    expect(kindOfRun("t1", "r-other")).toBe("unknown");
    expect(kindOfRun("t2", "r1")).toBe("unknown");
    expect(kindOfRun("t-none", "r1")).toBe("unknown");
    // A later run on the thread replaces the record: the earlier run is unknown.
    runStarted("t1", { runId: "r2", skill: "morning-brief", cap: 60 });
    expect(kindOfRun("t1", "r1")).toBe("unknown");
    expect(kindOfRun("t1", "r2")).toBe("skill");
  });

  it("is unknown once the record has expired or the process has forgotten it", () => {
    runStarted("t1", { runId: "r1", skill: null, cap: 12 });
    vi.advanceTimersByTime(RUN_REGISTRY_TTL_MS + 1);
    expect(kindOfRun("t1", "r1")).toBe("unknown");
    runStarted("t1", { runId: "r1", skill: null, cap: 12 });
    resetRunRegistry();
    expect(kindOfRun("t1", "r1")).toBe("unknown");
  });

  it("leaves what skillOfRun answers as it was", () => {
    runStarted("t1", { runId: "r1", skill: null, cap: 12 });
    expect(skillOfRun("t1", "r1")).toBeNull();
    expect(skillOfRun("t1", "r-other")).toBeNull();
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
    approvalAnswered("r1::c1", "u1");
    expect(wasApprovalAnswered("r1::c1")).toBe(true);
    expect(wasApprovalAnswered("r1::c2")).toBe(false);
  });

  it("an id it has forgotten reads as not answered", () => {
    approvalAnswered("r1::c1", "u1");
    vi.advanceTimersByTime(RUN_REGISTRY_TTL_MS + 1);
    expect(wasApprovalAnswered("r1::c1")).toBe(false);
    approvalAnswered("r1::c1", "u1");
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
    approvalAnswered(long, "u1");
    expect(wasApprovalAnswered(long)).toBe(true);
    expect(wasApprovalAnswered(`${long}y`)).toBe(false);
  });

  it("holds a bounded number of ids: the oldest make room for the newest", () => {
    // Each from a user of its own, so no user's share is what makes the room.
    for (let i = 0; i < 2000; i++) approvalAnswered(`run::call-${i}`, `u${i}`);
    // The newest thousand are all remembered.
    for (let i = 1000; i < 2000; i++) expect(wasApprovalAnswered(`run::call-${i}`), String(i)).toBe(true);
    // The oldest were dropped, and read as not yet answered.
    for (let i = 0; i < 900; i++) expect(wasApprovalAnswered(`run::call-${i}`), String(i)).toBe(false);
  });

  /* The record is one for the whole process, and each user has a share of
   * it. A user's answers make room among that user's own. */
  it("a user past their share drops their own oldest, and never another user's", () => {
    approvalAnswered("theirs::c1", "u-other");
    for (let i = 0; i < 5000; i++) approvalAnswered(`mine::call-${i}`, "u-many");

    expect(wasApprovalAnswered("theirs::c1")).toBe(true);
    // The user's own newest, a full share of them, are all remembered.
    for (let i = 5000 - MAX_ANSWERS_PER_USER; i < 5000; i++) expect(wasApprovalAnswered(`mine::call-${i}`), String(i)).toBe(true);
    // The one before those made room, and reads as not yet answered.
    expect(wasApprovalAnswered(`mine::call-${5000 - MAX_ANSWERS_PER_USER - 1}`)).toBe(false);
    expect(wasApprovalAnswered("mine::call-0")).toBe(false);
  });

  it("a user at their share with answers from two runs loses only their own oldest, whichever run it was for", () => {
    approvalAnswered("theirs::c1", "u-other");
    // A skill run and an ordinary conversation, both waiting on the one
    // user, answered in turn until the user's share is full.
    const each = MAX_ANSWERS_PER_USER / 2;
    for (let i = 0; i < each; i++) {
      approvalAnswered(`skill-run::call-${i}`, "u1");
      approvalAnswered(`chat-run::call-${i}`, "u1");
    }
    for (let i = 0; i < each; i++) {
      expect(wasApprovalAnswered(`skill-run::call-${i}`), String(i)).toBe(true);
      expect(wasApprovalAnswered(`chat-run::call-${i}`), String(i)).toBe(true);
    }

    // One more, for the conversation: the user's oldest makes room, and that
    // was the skill run's first. The share is the user's, not a run's.
    approvalAnswered("chat-run::one-more", "u1");
    expect(wasApprovalAnswered("skill-run::call-0")).toBe(false);
    expect(wasApprovalAnswered("chat-run::one-more")).toBe(true);
    for (let i = 0; i < each; i++) {
      if (i > 0) expect(wasApprovalAnswered(`skill-run::call-${i}`), String(i)).toBe(true);
      expect(wasApprovalAnswered(`chat-run::call-${i}`), String(i)).toBe(true);
    }
    expect(wasApprovalAnswered("theirs::c1")).toBe(true);
  });

  it("a user's share holds everything one request may carry", () => {
    expect(MAX_ANSWERS_PER_USER).toBeGreaterThanOrEqual(MAX_APPROVAL_ANSWERS);
  });

  it("an answer marked again is the user's newest: the ones a page keeps posting are the ones kept", () => {
    approvalAnswered("mine::kept", "u1");
    for (let round = 0; round < 10; round++) {
      // A page that still shows the old card posts it with each new answer.
      for (let i = 0; i < MAX_ANSWERS_PER_USER - 1; i++) approvalAnswered(`mine::r${round}-c${i}`, "u1");
      approvalAnswered("mine::kept", "u1");
    }
    expect(wasApprovalAnswered("mine::kept")).toBe(true);
    for (let i = 0; i < MAX_ANSWERS_PER_USER - 1; i++) expect(wasApprovalAnswered(`mine::r9-c${i}`), String(i)).toBe(true);
    expect(wasApprovalAnswered("mine::r8-c0")).toBe(false);
  });

  it("an id forgotten for its age gives its place back to its user", () => {
    for (let i = 0; i < MAX_ANSWERS_PER_USER; i++) approvalAnswered(`mine::old-${i}`, "u1");
    vi.advanceTimersByTime(RUN_REGISTRY_TTL_MS + 1);
    for (let i = 0; i < MAX_ANSWERS_PER_USER; i++) expect(wasApprovalAnswered(`mine::old-${i}`)).toBe(false);

    // The places are the user's again, and no more than a share of them.
    for (let i = 0; i <= MAX_ANSWERS_PER_USER; i++) approvalAnswered(`mine::new-${i}`, "u1");
    expect(wasApprovalAnswered("mine::new-0")).toBe(false);
    for (let i = 1; i <= MAX_ANSWERS_PER_USER; i++) expect(wasApprovalAnswered(`mine::new-${i}`), String(i)).toBe(true);
  });

  it("many users at their share fill the record, and then the record's oldest makes room", () => {
    approvalAnswered("first::c1", "u-first");
    for (let user = 0; user < 40; user++) {
      for (let i = 0; i < MAX_ANSWERS_PER_USER; i++) approvalAnswered(`run-${user}::call-${i}`, `u${user}`);
    }
    // Forty full shares are more than the record holds.
    expect(wasApprovalAnswered("first::c1")).toBe(false);
    for (let i = 0; i < MAX_ANSWERS_PER_USER; i++) expect(wasApprovalAnswered(`run-39::call-${i}`), String(i)).toBe(true);
  });
});

/* An approval answer is taken by the first request that carries it. The
 * request holds it, and keeps it once the runtime was handed the request and
 * the response has ended, or gives it back when the runtime never was. */
describe("taking an approval answer", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetRunRegistry();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("is given to the first that asks, and to no other while it is held", () => {
    expect(wasApprovalAnswered("r::c1")).toBe(false);
    const first = takeApproval("r::c1", "u1");
    expect(first.take).not.toBeNull();
    expect(takeApproval("r::c1", "u1").take).toBeNull();
    expect(takeApproval("r::c1", "u1").take).toBeNull();
    // It reads as answered to every other reader, and only it does.
    expect(wasApprovalAnswered("r::c1")).toBe(true);
    expect(wasApprovalAnswered("r::c2")).toBe(false);
    expect(takeApproval("r::c2", "u1").take).not.toBeNull();
  });

  it("kept, it is answered from then on, in the share of the user whose answer it is", () => {
    const take = takeApproval("r::c1", "u1").take!;
    take.keep();
    expect(wasApprovalAnswered("r::c1")).toBe(true);
    expect(takeApproval("r::c1", "u1").take).toBeNull();
    // It is one of that user's answers: their newer ones make room from it.
    for (let i = 0; i < MAX_ANSWERS_PER_USER; i++) approvalAnswered(`later::c${i}`, "u1");
    expect(wasApprovalAnswered("r::c1")).toBe(false);
  });

  it("given back, it is free: the next that asks is given it", () => {
    const first = takeApproval("r::c1", "u1").take!;
    first.giveBack();
    expect(wasApprovalAnswered("r::c1")).toBe(false);
    expect(takeApproval("r::c1", "u1").take).not.toBeNull();
  });

  it("a take that was given back never ends the take another then made", () => {
    const first = takeApproval("r::c1", "u1").take!;
    first.giveBack();
    const second = takeApproval("r::c1", "u1").take!;

    // The first request's take is over: neither of its ends touches the second's.
    first.giveBack();
    expect(takeApproval("r::c1", "u1").take).toBeNull();
    first.keep();
    expect(takeApproval("r::c1", "u1").take).toBeNull();
    // The second still holds it, and still decides: given back, it is free.
    second.giveBack();
    expect(wasApprovalAnswered("r::c1")).toBe(false);
  });

  it("a take that was kept is not given back afterwards", () => {
    const take = takeApproval("r::c1", "u1").take!;
    take.keep();
    take.giveBack();
    expect(wasApprovalAnswered("r::c1")).toBe(true);
  });

  it("an answer already marked is given to nobody", () => {
    approvalAnswered("r::c1", "u1");
    expect(takeApproval("r::c1", "u1").take).toBeNull();
  });

  it("marking an answer another request holds leaves it to that request", () => {
    const take = takeApproval("r::c1", "u1").take!;
    // A request that carries the answer and did not take it marks what it carried.
    approvalAnswered("r::c1", "u1");
    // The holder still decides: given back, the answer is free again.
    take.giveBack();
    expect(wasApprovalAnswered("r::c1")).toBe(false);
    expect(takeApproval("r::c1", "u1").take).not.toBeNull();
  });

  it("holding a take makes room from no one's share", () => {
    for (let i = 0; i < MAX_ANSWERS_PER_USER; i++) approvalAnswered(`held::c${i}`, "u1");
    const takes = Array.from({ length: MAX_ANSWERS_PER_USER }, (_, i) => takeApproval(`new::c${i}`, "u1").take!);
    for (let i = 0; i < MAX_ANSWERS_PER_USER; i++) expect(wasApprovalAnswered(`held::c${i}`), String(i)).toBe(true);
    // Kept, they are the user's newest, and the older ones make room.
    for (const take of takes) take.keep();
    for (let i = 0; i < MAX_ANSWERS_PER_USER; i++) expect(wasApprovalAnswered(`new::c${i}`), String(i)).toBe(true);
    expect(wasApprovalAnswered("held::c0")).toBe(false);
  });

  it("a hold left to its time to live is on record for its user afterwards, and is given to no request", () => {
    const take = takeApproval("r::c1", "u1").take!;
    vi.advanceTimersByTime(RUN_REGISTRY_TTL_MS + 1);
    expect(wasApprovalAnswered("r::c1")).toBe(true);
    expect(takeApproval("r::c1", "u1")).toEqual({ take: null, why: "on-record" });
    expect(takeApproval("r::c1", "u2")).toEqual({ take: null, why: "on-record" });
    // The take is over, and neither of its ends changes that.
    take.giveBack();
    take.keep();
    expect(takeApproval("r::c1", "u1")).toEqual({ take: null, why: "on-record" });

    // It is in its own user's share: another user's answers make no room
    // from it, and its user's newer ones do.
    for (let i = 0; i < MAX_ANSWERS_PER_USER; i++) approvalAnswered(`theirs::c${i}`, "u2");
    expect(wasApprovalAnswered("r::c1")).toBe(true);
    for (let i = 0; i < MAX_ANSWERS_PER_USER; i++) approvalAnswered(`mine::c${i}`, "u1");
    expect(wasApprovalAnswered("r::c1")).toBe(false);
  });

  it("a hold past its time to live gives its user the place back as it goes on record", () => {
    const takes = Array.from({ length: MAX_ANSWERS_PER_USER }, (_, i) => takeApproval(`old::c${i}`, "u1").take!);
    expect(takes.every((take) => take !== null)).toBe(true);
    vi.advanceTimersByTime(RUN_REGISTRY_TTL_MS + 1);

    // A new take is given, and the hold it made room from is on record.
    expect(takeApproval("r::next", "u1").take).not.toBeNull();
    expect(takeApproval("old::c0", "u1")).toEqual({ take: null, why: "on-record" });
  });

  it("the reset drops every take", () => {
    takeApproval("r::c1", "u1");
    resetRunRegistry();
    expect(takeApproval("r::c1", "u1").take).not.toBeNull();
  });

  it("an answer given no take is told why: it is on record, or a request holds it", () => {
    approvalAnswered("r::on-record", "u1");
    expect(takeApproval("r::on-record", "u1")).toEqual({ take: null, why: "on-record" });

    const holder = takeApproval("r::held", "u1").take!;
    expect(takeApproval("r::held", "u1")).toEqual({ take: null, why: "held" });
    // Kept by its holder, it is on record from then on.
    holder.keep();
    expect(takeApproval("r::held", "u1")).toEqual({ take: null, why: "on-record" });
  });

  /** As many users, each holding as many answers as a user may, as fill
   * the room for takes. */
  const USERS_TO_FILL = MAX_HELD_ANSWERS / MAX_ANSWERS_PER_USER;
  /** Takes as many answers for one user as a user may hold. */
  const fill = (userId: string, run = "full") =>
    Array.from({ length: MAX_ANSWERS_PER_USER }, (_, i) => takeApproval(`${run}-${userId}::c${i}`, userId).take!);

  it("the room for takes is filled by as many users at their own bound as the quotient of the two bounds, and by no fewer than a thousand", () => {
    expect(Number.isInteger(USERS_TO_FILL)).toBe(true);
    expect(USERS_TO_FILL).toBeGreaterThanOrEqual(1000);

    // One user fewer than that leaves a whole bound for another user.
    for (let user = 0; user < USERS_TO_FILL - 1; user++) fill(`u${user}`);
    expect(fill("u-last").every((take) => take !== null)).toBe(true);
    expect(takeApproval("r::one-more", "u-late")).toEqual({ take: null, why: "full" });
  });

  it("with as many takes held as are ever held at once, an answer is given none and told so, and it stays free", () => {
    const takes = Array.from({ length: USERS_TO_FILL }, (_, user) => fill(`u${user}`)).flat();
    expect(takes.every((take) => take !== null)).toBe(true);

    expect(takeApproval("r::one-more", "u-late")).toEqual({ take: null, why: "full" });
    // Nothing holds it and nothing marked it: it reads as not yet answered.
    expect(wasApprovalAnswered("r::one-more")).toBe(false);
    // A place given back is a place for it.
    takes[0]!.giveBack();
    expect(takeApproval("r::one-more", "u-late").take).not.toBeNull();
  });

  it("a user holding as many answers as a user may is given no further take and told so, while another user still is", () => {
    const takes = fill("u1");
    expect(takes.every((take) => take !== null)).toBe(true);

    expect(takeApproval("r::one-more", "u1")).toEqual({ take: null, why: "user-full" });
    // Nothing holds it and nothing marked it: it reads as not yet answered.
    expect(wasApprovalAnswered("r::one-more")).toBe(false);
    // Another user is given a take, on that answer or any other.
    expect(takeApproval("r::theirs", "u2").take).not.toBeNull();
    expect(takeApproval("r::one-more", "u2").take).not.toBeNull();
  });

  it("a user's bound is the number of answers one request may carry", () => {
    expect(fill("u1").filter((take) => take !== null)).toHaveLength(MAX_APPROVAL_ANSWERS);
    expect(takeApproval("r::one-more", "u1").take).toBeNull();
  });

  it("a give-back frees the user's place, and so does a keep", () => {
    const takes = fill("u1");
    takes[0]!.giveBack();
    const next = takeApproval("r::after-give-back", "u1").take;
    expect(next).not.toBeNull();
    expect(takeApproval("r::still-full", "u1")).toEqual({ take: null, why: "user-full" });

    takes[1]!.keep();
    expect(takeApproval("r::after-keep", "u1").take).not.toBeNull();
    expect(takeApproval("r::still-full", "u1")).toEqual({ take: null, why: "user-full" });
  });

  it("a user at their bound takes no room from another user: every other user is still given a full bound", () => {
    fill("u0");
    for (let i = 0; i < 10; i++) expect(takeApproval(`more::c${i}`, "u0").take).toBeNull();
    for (let user = 1; user < USERS_TO_FILL; user++) {
      expect(fill(`u${user}`).every((take) => take !== null), `u${user}`).toBe(true);
    }
  });

  /* The count of a user's holds follows the holds themselves. However a hold
   * ends, it stops counting against its user, and the user is given a full
   * bound again and no more than that. */
  for (const [ending, end] of [
    ["kept", (takes: ApprovalTake[]) => takes.forEach((take) => take.keep())],
    ["given back", (takes: ApprovalTake[]) => takes.forEach((take) => take.giveBack())],
    ["left to end with the time to live", () => vi.advanceTimersByTime(RUN_REGISTRY_TTL_MS + 1)],
    ["dropped by the reset", () => resetRunRegistry()],
  ] as const) {
    it(`holds that were ${ending} no longer count against their user`, () => {
      end(fill("u1", "first"));
      expect(fill("u1", "second").every((take) => take !== null)).toBe(true);
      expect(takeApproval("r::one-more", "u1")).toEqual({ take: null, why: "user-full" });
    });
  }

  it("of a user's holds, the ones past their time to live make room and the others still count", () => {
    const half = MAX_ANSWERS_PER_USER / 2;
    for (let i = 0; i < half; i++) takeApproval(`older::c${i}`, "u1");
    vi.advanceTimersByTime(RUN_REGISTRY_TTL_MS - 1000);
    for (let i = 0; i < half; i++) takeApproval(`newer::c${i}`, "u1");
    expect(takeApproval("r::one-more", "u1")).toEqual({ take: null, why: "user-full" });
    vi.advanceTimersByTime(2000);

    for (let i = 0; i < half; i++) expect(takeApproval(`next::c${i}`, "u1").take, String(i)).not.toBeNull();
    expect(takeApproval("r::one-more", "u1")).toEqual({ take: null, why: "user-full" });
    for (let i = 0; i < half; i++) expect(takeApproval(`newer::c${i}`, "u2"), String(i)).toEqual({ take: null, why: "held" });
    // The ones past their time are on record.
    for (let i = 0; i < half; i++) expect(takeApproval(`older::c${i}`, "u2"), String(i)).toEqual({ take: null, why: "on-record" });
  });

  it("holds that ended with the time to live make room for every user once the room for takes is full", () => {
    for (let user = 0; user < USERS_TO_FILL; user++) fill(`u${user}`);
    expect(takeApproval("r::one-more", "u-late")).toEqual({ take: null, why: "full" });
    vi.advanceTimersByTime(RUN_REGISTRY_TTL_MS + 1);

    // A user who held none is given a take, and each user who held a full
    // bound is given a full bound again.
    expect(takeApproval("r::one-more", "u-late").take).not.toBeNull();
    for (let user = 0; user < USERS_TO_FILL - 1; user++) {
      expect(fill(`u${user}`, "again").every((take) => take !== null), `u${user}`).toBe(true);
    }
  });
});

describe("the answer requests a user has in flight", () => {
  const fill = (userId: string) => Array.from({ length: MAX_ANSWER_REQUESTS_IN_FLIGHT }, () => answerRequestStarted(userId));
  beforeEach(() => resetRunRegistry());

  it("a user has so many places, and no more", () => {
    const places = fill("u1");
    expect(places.every((place) => typeof place === "function")).toBe(true);
    expect(answerRequestStarted("u1")).toBeNull();
    expect(answerRequestStarted("u1")).toBeNull();
    expect(MAX_ANSWER_REQUESTS_IN_FLIGHT).toBe(4);
  });

  it("a place given up is free again, once: giving it up twice frees no second place", () => {
    const [first] = fill("u1");
    first!();
    first!();
    expect(answerRequestStarted("u1")).not.toBeNull();
    expect(answerRequestStarted("u1")).toBeNull();
  });

  it("giving up a place gives up no other: a place taken after it is still held", () => {
    const [first, second] = fill("u1");
    first!();
    second!();
    const [third] = fill("u1");
    // The places given up before are given up again, and free nothing.
    first!();
    second!();
    expect(answerRequestStarted("u1")).toBeNull();
    third!();
    expect(answerRequestStarted("u1")).not.toBeNull();
  });

  it("each user's places are their own", () => {
    fill("u1");
    expect(answerRequestStarted("u2")).not.toBeNull();
    expect(answerRequestStarted("u1")).toBeNull();
  });

  it("a place held longer than a record lives is treated as given up", () => {
    vi.useFakeTimers();
    try {
      fill("u1");
      vi.advanceTimersByTime(RUN_REGISTRY_TTL_MS + 1);
      expect(answerRequestStarted("u1")).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("the reset frees every place", () => {
    fill("u1");
    resetRunRegistry();
    expect(answerRequestStarted("u1")).not.toBeNull();
  });

  /* The chat route's requests in flight, each taking at most so many
   * answers, hold fewer answers together than one user may. While that is
   * so, the route never meets a user's own hold bound. A change to any of
   * the three that ends it makes that refusal one a person can meet. */
  it("as many requests as a user has places, each taking as many answers as one may, stay under the user's own hold bound", () => {
    expect(MAX_ANSWER_REQUESTS_IN_FLIGHT * MAX_NEW_APPROVAL_ANSWERS).toBeLessThan(MAX_ANSWERS_PER_USER);
  });
});

/* A call that is not being dispatched now is only looked up on the record
 * of dispatched calls: the look records nothing. */
describe("looking a call up on the record of dispatched calls", () => {
  beforeEach(() => resetRunRegistry());

  it("finds a call that was dispatched, by its run and its id, and no other", () => {
    expect(dispatchedBefore(["run-1"], "call-1")).toBe(false);
    dispatchOnce("u1", ["run-1"], "call-1");

    expect(dispatchedBefore(["run-1"], "call-1")).toBe(true);
    expect(dispatchedBefore(["run-1"], "call-2")).toBe(false);
    expect(dispatchedBefore(["run-2"], "call-1")).toBe(false);
    // Under any of the runs it is named under.
    expect(dispatchedBefore(["run-2", "run-1"], "call-1")).toBe(true);
  });

  it("records nothing: a call that was only looked up is dispatched the first time it is asked for", () => {
    expect(dispatchedBefore(["run-1"], "call-1")).toBe(false);
    expect(dispatchedBefore(["run-1"], "call-1")).toBe(false);
    dispatchOnce("u1", ["run-1"], "call-2");
    expect(dispatchedBefore(["run-1"], "call-1")).toBe(false);
    expect(dispatchedBefore(["run-1"], "call-2")).toBe(true);
  });

  it("a call with no id or no run, or with a run that is no run id, is on no record", () => {
    dispatchOnce("u1", ["run-1"], "call-1");
    expect(dispatchedBefore([], "call-1")).toBe(false);
    expect(dispatchedBefore(["run-1"], "")).toBe(false);
    expect(dispatchedBefore([""], "call-1")).toBe(false);
    expect(dispatchedBefore(["run-1", 1], "call-1")).toBe(false);
  });
});

/* A gated call is dispatched at most once: the tool gate keeps a record of
 * the calls it has dispatched and refuses one it has dispatched before. This
 * is that record. */
describe("the gated calls the tool gate has dispatched", () => {
  beforeEach(() => resetRunRegistry());

  /* What a dispatch is told: it is recorded now, it was dispatched before,
   * or nothing identifies the call. */
  const RECORDED = "recorded";
  const BEFORE = "dispatched-before";
  const UNIDENTIFIED = "unidentified";

  it("a call is recorded once: the first dispatch is told so, and every later one that it was dispatched before", () => {
    expect(dispatchOnce("u1", ["run-1"], "call-1")).toBe(RECORDED);
    expect(dispatchOnce("u1", ["run-1"], "call-1")).toBe(BEFORE);
    expect(dispatchOnce("u1", ["run-1"], "call-1")).toBe(BEFORE);
  });

  it("a call is its run and its id together", () => {
    expect(dispatchOnce("u1", ["run-1"], "call-1")).toBe(RECORDED);
    expect(dispatchOnce("u1", ["run-1"], "call-2")).toBe(RECORDED);
    expect(dispatchOnce("u1", ["run-2"], "call-1")).toBe(RECORDED);
    // No other pair reads as the same call, however the two are split.
    expect(dispatchOnce("u1", ["run"], "-1call-1")).toBe(RECORDED);
    expect(dispatchOnce("u1", ['run-1","call'], "-1")).toBe(RECORDED);
    expect(dispatchOnce("u1", ["run-1"], "call-1")).toBe(BEFORE);
  });

  it("the user is whose share an entry takes, and no part of which call it is", () => {
    expect(dispatchOnce("u1", ["run-1"], "call-1")).toBe(RECORDED);
    expect(dispatchOnce("u2", ["run-1"], "call-1")).toBe(BEFORE);
  });

  it("a call with no user, no id, or no run is no call: it is told apart from one dispatched before, and nothing is recorded for it", () => {
    expect(dispatchOnce("", ["run-1"], "call-1")).toBe(UNIDENTIFIED);
    expect(dispatchOnce("u1", ["run-1"], "")).toBe(UNIDENTIFIED);
    expect(dispatchOnce("u1", [], "call-1")).toBe(UNIDENTIFIED);
    expect(dispatchOnce("u1", [""], "call-1")).toBe(UNIDENTIFIED);
    expect(dispatchOnce("u1", ["run-1", 1], "call-1")).toBe(UNIDENTIFIED);
    expect(dispatchOnce("u1", ["run-1"], "call-1")).toBe(RECORDED);
    // Still unidentified once the call is on record: what does not name a
    // call is never read as one that was dispatched.
    expect(dispatchOnce("", ["run-1"], "call-1")).toBe(UNIDENTIFIED);
    expect(dispatchOnce("u1", ["run-1", 1], "call-1")).toBe(UNIDENTIFIED);
  });

  it("a call named under several runs is on record if it is under any, and is recorded under each", () => {
    expect(dispatchOnce("u1", ["run-1", "run-2"], "call-1")).toBe(RECORDED);
    expect(dispatchOnce("u1", ["run-1"], "call-1")).toBe(BEFORE);
    expect(dispatchOnce("u1", ["run-2"], "call-1")).toBe(BEFORE);
    // Refused under one, it is recorded under none.
    expect(dispatchOnce("u1", ["run-3", "run-2"], "call-1")).toBe(BEFORE);
    expect(dispatchOnce("u1", ["run-3"], "call-1")).toBe(RECORDED);
  });

  it("a user's share holds their newest entries: one more makes room from their own oldest, and from no other user's", () => {
    expect(dispatchOnce("u2", ["run-1"], "theirs")).toBe(RECORDED);
    for (let i = 0; i < MAX_DISPATCHED_PER_USER; i++) expect(dispatchOnce("u1", ["run-1"], `call-${i}`)).toBe(RECORDED);
    expect(dispatchOnce("u1", ["run-1"], "call-0")).toBe(BEFORE);

    expect(dispatchOnce("u1", ["run-1"], "one-more")).toBe(RECORDED);
    expect(dispatchOnce("u2", ["run-1"], "theirs")).toBe(BEFORE);
    expect(dispatchOnce("u1", ["run-1"], "call-1")).toBe(BEFORE);
    expect(dispatchOnce("u1", ["run-1"], "call-0")).toBe(RECORDED);
  });

  describe("when the record is full over every user", () => {
    /** Fills the record: `first` users' entries are the oldest, in order. */
    function fillAfter(first: Array<[user: string, callId: string]>) {
      for (const [user, callId] of first) expect(dispatchOnce(user, ["run-1"], callId)).toBe(RECORDED);
      let entries = first.length;
      for (let user = 0; entries < MAX_DISPATCHED_CALLS; user++) {
        for (let i = 0; i < MAX_DISPATCHED_PER_USER && entries < MAX_DISPATCHED_CALLS; i++, entries++) {
          dispatchOnce(`filler-${user}`, ["run-1"], `call-${user}-${i}`);
        }
      }
    }

    it("a user with entries makes room from their own oldest, though another user's is older", () => {
      fillAfter([["u2", "theirs"], ["u1", "first"], ["u1", "second"]]);

      expect(dispatchOnce("u1", ["run-1"], "third")).toBe(RECORDED);
      expect(dispatchOnce("u2", ["run-1"], "theirs")).toBe(BEFORE);
      expect(dispatchOnce("u1", ["run-1"], "second")).toBe(BEFORE);
      expect(dispatchOnce("u1", ["run-1"], "first")).toBe(RECORDED);
    });

    it("a user with no entry makes room from the record's oldest", () => {
      fillAfter([["u2", "oldest"], ["u2", "next"]]);

      expect(dispatchOnce("newcomer", ["run-1"], "call-1")).toBe(RECORDED);
      expect(dispatchOnce("u2", ["run-1"], "next")).toBe(BEFORE);
      expect(dispatchOnce("newcomer", ["run-1"], "call-1")).toBe(BEFORE);
    });
  });

  it("an entry has no time to live: it is kept for as long as the process lives", () => {
    vi.useFakeTimers();
    try {
      expect(dispatchOnce("u1", ["run-1"], "call-1")).toBe(RECORDED);
      vi.advanceTimersByTime(RUN_REGISTRY_TTL_MS + 1);
      expect(dispatchOnce("u1", ["run-1"], "call-1")).toBe(BEFORE);
      vi.advanceTimersByTime(365 * 24 * 60 * 60 * 1000);
      expect(dispatchOnce("u1", ["run-1"], "call-1")).toBe(BEFORE);
    } finally {
      vi.useRealTimers();
    }
  });

  it("the reset clears the record", () => {
    expect(dispatchOnce("u1", ["run-1"], "call-1")).toBe(RECORDED);
    resetRunRegistry();
    expect(dispatchOnce("u1", ["run-1"], "call-1")).toBe(RECORDED);
  });
});
