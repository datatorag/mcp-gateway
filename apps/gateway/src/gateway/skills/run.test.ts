import { describe, expect, it, vi, beforeEach } from "vitest";
import { readSkillFiles } from "@/lib/skills";
import { classifyRun, runSchedule, MAX_CONSECUTIVE_FAILURES, type RunDeps } from "./run";
import { memoryScheduleStore, type ScheduleRow } from "./store";
import type { NotConnectedMark } from "../not-connected";
import { callUsesOf } from "./call-record";
import { HELD_FOR_APPROVAL_MESSAGE } from "../held-for-approval";

/* SCRUM-225: one scheduled run, from claim to history row to the one email.
 * The engine, the claim, the mail and the clock are injected; the store is
 * the in-memory one, so every branch of the outcome table is pinned here
 * without a model or a database. */

const skill = readSkillFiles().find((s) => s.slug === "morning-brief")!;
const NOW = new Date("2026-09-09T14:00:00Z");

function schedule(over: Partial<ScheduleRow> = {}): ScheduleRow {
  return {
    id: "sched-1",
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
    nextRunAt: NOW,
    ...over,
  };
}

const NOT_CONNECTED = "google-workspace is not connected. Please connect it from the dashboard.";

function deps(over: Partial<RunDeps> = {}) {
  const store = memoryScheduleStore([schedule()]);
  const sendEmail = vi.fn().mockResolvedValue(true);
  const track = vi.fn();
  const d: RunDeps = {
    store,
    engine: vi.fn().mockResolvedValue({ text: "Brief sent.", toolCalls: [] }),
    claim: vi.fn().mockResolvedValue({ ok: true, used: 1, remaining: 9 }),
    user: vi.fn().mockResolvedValue({ email: "user@example.com", name: "Sam" }),
    sendEmail,
    track,
    baseUrl: "https://example.com",
    now: () => NOW,
    ...over,
  };
  return { d, store, sendEmail, track };
}

const call = (toolName: string, resultText = "ok", isError = false, notConnected: NotConnectedMark | null = null) => ({
  toolName,
  resultText,
  isError,
  succeeded: !isError && !notConnected,
  uses: callUsesOf(toolName, {}),
  notConnected,
});
/** A tool answer carrying the gateway's not-connected mark for Google. */
const notConnected = (toolName: string) =>
  call(toolName, NOT_CONNECTED, true, { service: "google-workspace", reason: "not_connected" });
/** A tool answer carrying the gateway's missing-scope mark for Google's Gmail. */
const missingScope = (toolName: string, access: string | undefined = "Gmail", account = "a@example.com") =>
  call(toolName, "Gmail access not granted.", true, {
    service: "google-workspace",
    reason: "missing_scope",
    ...(access ? { access } : {}),
    ...(account ? { account } : {}),
  });

beforeEach(() => vi.clearAllMocks());

describe("classifyRun", () => {
  it("counts tool calls by name and notices when the skill mailed the user itself", () => {
    const c = classifyRun(
      {
        text: "done",
        toolCalls: [call("gws-mcp__gmail_search"), call("gws-mcp__gmail_search"), call("gws-mcp__gmail_send")],
      }
    );
    expect(c.status).toBe("succeeded");
    expect(c.toolCalls).toEqual({ "gws-mcp__gmail_search": 2, "gws-mcp__gmail_send": 1 });
    expect(c.toolCallCount).toBe(3);
    expect(c.selfDelivered).toBe(true);
  });

  it("is a reconnect outcome when any tool answer carries the gateway's not-connected mark", () => {
    const c = classifyRun({
      text: "I could not read your mail.",
      toolCalls: [call("gws-mcp__drive_search"), notConnected("gws-mcp__gmail_search")],
    });
    expect(c.status).toBe("reconnect");
    expect(c.service).toBe("google-workspace");
    expect(c.reason).toBe("not_connected");
    expect(c.selfDelivered).toBe(false);
  });

  it("is a reconnect outcome with the missing-scope reason and the access it names", () => {
    const c = classifyRun({ text: "", toolCalls: [missingScope("gws-mcp__gmail_search")] });
    expect(c).toMatchObject({ status: "missing_scope", service: "google-workspace", reason: "missing_scope", access: "Gmail" });
  });

  // A missing-scope refusal pauses only when no call in the whole run, in
  // any order and on any account, succeeded for that service and access.
  it("is not a pause when the same service and access succeeded later in the run", () => {
    const c = classifyRun({
      text: "",
      toolCalls: [missingScope("gws-mcp__gmail_list"), call("gws-mcp__gmail_list", "3 messages")],
    });
    expect(c).toMatchObject({ status: "succeeded", service: null, reason: null });
  });

  it("is not a pause when the same service and access succeeded earlier in the run", () => {
    const c = classifyRun({
      text: "",
      toolCalls: [call("gws-mcp__gmail_list", "3 messages"), missingScope("gws-mcp__gmail_list")],
    });
    expect(c.status).toBe("succeeded");
  });

  it("counts any tool of the same access: a gmail_send success covers a gmail_list refusal", () => {
    const c = classifyRun({ text: "", toolCalls: [missingScope("gws-mcp__gmail_list"), call("gws-mcp__gmail_send", "sent")] });
    expect(c.status).toBe("succeeded");
  });

  it("counts a crossing by its source: a Jira attachment read from Gmail covers a Gmail refusal", () => {
    const crossing = {
      ...call("atlassian-mcp__jira_add_attachment", "Attached"),
      uses: callUsesOf("atlassian-mcp__jira_add_attachment", { issue_key: "FIX-1", file: { type: "gmail_message", message_id: "m1" } }),
    };
    expect(crossing.uses).toContainEqual({ service: "google-workspace", access: "Gmail" });
    const c = classifyRun({ text: "", toolCalls: [missingScope("gws-mcp__gmail_list"), crossing] });
    expect(c.status).toBe("succeeded");
  });

  it("is still a pause when the only success was another access, another service, or an error", () => {
    for (const toolCalls of [
      [missingScope("gws-mcp__gmail_list"), call("gws-mcp__drive_search")],
      [call("gws-mcp__drive_search"), missingScope("gws-mcp__gmail_list")],
      [missingScope("gws-mcp__gmail_list"), call("notion-mcp__notion_search")],
      [missingScope("gws-mcp__gmail_list"), call("gws-mcp__gmail_list", "Gmail is down.", true)],
      // A Jira attachment from Drive is not Gmail.
      [
        missingScope("gws-mcp__gmail_list"),
        {
          ...call("atlassian-mcp__jira_add_attachment", "Attached"),
          uses: callUsesOf("atlassian-mcp__jira_add_attachment", { issue_key: "FIX-1", file: { type: "drive_file", file_id: "f1" } }),
        },
      ],
    ]) {
      expect(classifyRun({ text: "", toolCalls })).toMatchObject({ status: "missing_scope", reason: "missing_scope", access: "Gmail" });
    }
  });

  it("names each covered missing scope once, with its account, so the summary can say so", () => {
    const c = classifyRun({
      text: "",
      toolCalls: [
        missingScope("gws-mcp__gmail_list"),
        missingScope("gws-mcp__gmail_search"),
        call("gws-mcp__gmail_list", "3 messages"),
      ],
    });
    expect(c.status).toBe("succeeded");
    expect(c.gaps).toEqual([{ service: "google-workspace", access: "Gmail", account: "a@example.com" }]);
    expect(classifyRun({ text: "", toolCalls: [call("gws-mcp__gmail_list")] }).gaps).toEqual([]);
  });

  it("a pause still names every covered gap, wherever it falls in the run", () => {
    for (const toolCalls of [
      [missingScope("gws-mcp__drive_search", "Drive"), missingScope("gws-mcp__gmail_list"), call("gws-mcp__gmail_list", "3")],
      [missingScope("gws-mcp__gmail_list"), call("gws-mcp__gmail_list", "3"), missingScope("gws-mcp__drive_search", "Drive")],
    ]) {
      expect(classifyRun({ text: "", toolCalls })).toMatchObject({
        status: "missing_scope",
        access: "Drive",
        gaps: [{ service: "google-workspace", access: "Gmail", account: "a@example.com" }],
      });
    }
  });

  it("with no access named, any success of the same service covers a missing scope", () => {
    const c = classifyRun({
      text: "",
      toolCalls: [missingScope("gws-mcp__gmail_list", ""), call("gws-mcp__drive_search")],
    });
    expect(c.status).toBe("succeeded");
  });

  it("keeps the first-mark rule for every other reason, a success or not", () => {
    const c = classifyRun({
      text: "",
      toolCalls: [call("gws-mcp__gmail_list", "3 messages"), notConnected("gws-mcp__gmail_list")],
    });
    expect(c).toMatchObject({ status: "reconnect", reason: "not_connected" });
  });

  it("pauses on a missing scope nothing covered, beside one that was covered", () => {
    const c = classifyRun({
      text: "",
      toolCalls: [
        missingScope("gws-mcp__gmail_list"),
        call("gws-mcp__gmail_list", "3 messages"),
        missingScope("gws-mcp__drive_search", "Drive"),
      ],
    });
    expect(c).toMatchObject({ status: "missing_scope", reason: "missing_scope", access: "Drive" });
  });

  it("is NOT a reconnect outcome for the not-connected words without the mark", () => {
    const c = classifyRun({ text: "", toolCalls: [call("gws-mcp__gmail_search", NOT_CONNECTED, true)] });
    expect(c).toMatchObject({ status: "succeeded", service: null });
  });
});

describe("runSchedule: the outcome table", () => {
  it("succeeded without self-delivery: history row, allowance claimed, thread, ONE notification email", async () => {
    const { d, store, sendEmail, track } = deps();
    const report = await runSchedule(schedule(), skill, d);
    expect(report.status).toBe("succeeded");
    expect(d.claim).toHaveBeenCalledWith("user-1");
    expect(d.engine).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "user-1", skill, threadId: expect.any(String), runId: expect.any(String), timezone: "America/Los_Angeles" })
    );
    const run = store.runs[0]!;
    expect(run).toMatchObject({ status: "succeeded", delivered: "notification_email", threadId: report.threadId });
    expect(run.finishedAt).toEqual(NOW);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    const email = sendEmail.mock.calls[0]![0];
    expect(email.to).toBe("user@example.com");
    expect(email.text).toContain(`https://example.com/dashboard/agent?thread=${report.threadId}`);
    expect(store.schedules[0]).toMatchObject({ paused: false, consecutiveFailures: 0, lastRunAt: NOW });
    expect(track).toHaveBeenCalledWith(
      "skill_run_finished",
      "user-1",
      expect.objectContaining({ skill: "morning-brief", trigger: "scheduled", status: "succeeded", delivered: "notification_email" })
    );
    expect(track).toHaveBeenCalledWith(
      "skill_run_started",
      "user-1",
      expect.objectContaining({ skill: "morning-brief", trigger: "scheduled", surface: "scheduler" })
    );
  });

  it("succeeded WITH self-delivery: the skill's own email is the delivery and no notification is sent", async () => {
    const { d, store, sendEmail } = deps({
      engine: vi.fn().mockResolvedValue({ text: "Sent you the brief.", toolCalls: [call("gws-mcp__gmail_send")] }),
    });
    await runSchedule(schedule(), skill, d);
    expect(sendEmail).not.toHaveBeenCalled();
    expect(store.runs[0]).toMatchObject({ status: "succeeded", delivered: "skill_email", toolCallCount: 1 });
  });

  it("succeeded WITH self-delivery and a covered missing access: the summary goes out anyway, with the line", async () => {
    for (const toolCalls of [
      [missingScope("gws-mcp__gmail_list"), call("gws-mcp__gmail_send", "sent")],
      [call("gws-mcp__gmail_send", "sent"), missingScope("gws-mcp__gmail_list")],
    ]) {
      const { d, store, sendEmail } = deps({ engine: vi.fn().mockResolvedValue({ text: "Sent you the brief.", toolCalls }) });
      await runSchedule(schedule(), skill, d);
      expect(sendEmail).toHaveBeenCalledTimes(1);
      const email = sendEmail.mock.calls[0]![0];
      expect(email.subject).toMatch(/^your scheduled skill ran:/);
      expect(email.text).toContain(
        "The run finished, but your Google Workspace account a@example.com does not include access to Gmail. Grant it here: https://example.com/dashboard/connections/google-workspace"
      );
      expect(store.runs[0]).toMatchObject({ status: "succeeded", delivered: "notification_email" });
    }
  });

  it("refused by the allowance: a row that says so, the schedule pauses, ONE email, no engine call", async () => {
    const { d, store, sendEmail, track } = deps({ claim: vi.fn().mockResolvedValue({ ok: false, used: 10 }) });
    const report = await runSchedule(schedule(), skill, d);
    expect(report.status).toBe("refused");
    expect(d.engine).not.toHaveBeenCalled();
    expect(store.runs[0]).toMatchObject({ status: "refused", delivered: "notification_email" });
    expect(store.schedules[0]).toMatchObject({ paused: true, pausedReason: "allowance" });
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(sendEmail.mock.calls[0]![0].text).toContain("https://example.com/dashboard/billing");
    expect(track).toHaveBeenCalledWith(
      "skill_schedule_paused",
      "user-1",
      expect.objectContaining({ skill: "morning-brief", by: "system", reason: "allowance" })
    );
  });

  it("reconnect needed: the first failing tool call pauses the schedule with the service named, ONE email with the connect link", async () => {
    const { d, store, sendEmail } = deps({
      engine: vi.fn().mockResolvedValue({
        text: "I could not reach your mail.",
        toolCalls: [notConnected("gws-mcp__gmail_search")],
      }),
    });
    const report = await runSchedule(schedule(), skill, d);
    expect(report.status).toBe("reconnect");
    expect(store.schedules[0]).toMatchObject({ paused: true, pausedReason: "reconnect" });
    expect(sendEmail).toHaveBeenCalledTimes(1);
    const email = sendEmail.mock.calls[0]![0];
    expect(email.text).toContain("https://example.com/dashboard/connections");
    expect(email.text).toContain("Google Workspace");
    expect(email.text).toContain("is no longer connected");
  });

  it("a covered missing scope: the run succeeds, and its summary names the account and the access, once", async () => {
    const { d, store, sendEmail } = deps({
      engine: vi.fn().mockResolvedValue({
        text: "Brief sent.",
        toolCalls: [missingScope("gws-mcp__gmail_list"), call("gws-mcp__gmail_list", "3 messages")],
      }),
    });
    const report = await runSchedule(schedule(), skill, d);
    expect(report.status).toBe("succeeded");
    expect(store.schedules[0]).toMatchObject({ paused: false });
    const email = sendEmail.mock.calls[0]![0];
    expect(email.text).toContain(
      "The run finished, but your Google Workspace account a@example.com does not include access to Gmail. Grant it here: https://example.com/dashboard/connections/google-workspace"
    );
  });

  it("missing scope: pauses the schedule with its own reason, ONE email naming the access to grant", async () => {
    const { d, store, sendEmail, track } = deps({
      engine: vi.fn().mockResolvedValue({ text: "I could not read your mail.", toolCalls: [missingScope("gws-mcp__gmail_search")] }),
    });
    const report = await runSchedule(schedule(), skill, d);
    expect(report.status).toBe("missing_scope");
    expect(store.runs[0]).toMatchObject({ status: "missing_scope" });
    expect(store.schedules[0]).toMatchObject({ paused: true, pausedReason: "missing_scope" });
    expect(track).toHaveBeenCalledWith(
      "skill_schedule_paused",
      "user-1",
      expect.objectContaining({ by: "system", reason: "missing_scope" })
    );
    expect(sendEmail).toHaveBeenCalledTimes(1);
    const email = sendEmail.mock.calls[0]![0];
    expect(email.text).toContain("your Google Workspace connection a@example.com does not include access to Gmail");
    expect(email.text).toContain("Grant it here: https://example.com/dashboard/connections/google-workspace");
    expect(email.text).not.toContain("no longer connected");
  });

  it("a failed turn stores its error with a credential redacted and the rest intact", async () => {
    const { d, store } = deps({
      engine: vi
        .fn()
        .mockRejectedValue(new Error("upstream refused sk-dtrmcp_FAKE0123456789abcdef for ops@example.com")),
    });
    await runSchedule(schedule(), skill, d);
    expect(store.runs[0]).toMatchObject({
      status: "failed",
      error: "upstream refused [redacted-key] for ops@example.com",
    });
  });

  it("a failed turn counts one failure and emails once; the third consecutive failure pauses the schedule", async () => {
    const { d, store, sendEmail, track } = deps({
      engine: vi.fn().mockRejectedValue(new Error("provider unavailable")),
    });
    await runSchedule(schedule(), skill, d);
    expect(store.runs[0]).toMatchObject({ status: "failed", error: "provider unavailable" });
    expect(store.schedules[0]).toMatchObject({ paused: false, consecutiveFailures: 1 });
    expect(sendEmail).toHaveBeenCalledTimes(1);

    await runSchedule(schedule({ consecutiveFailures: MAX_CONSECUTIVE_FAILURES - 1 }), skill, d);
    expect(store.schedules[0]).toMatchObject({ paused: true, pausedReason: "failures", consecutiveFailures: 3 });
    expect(track).toHaveBeenCalledWith(
      "skill_schedule_paused",
      "user-1",
      expect.objectContaining({ by: "system", reason: "failures" })
    );
  });

  it("a run that FAILED after the skill already mailed the user gets exactly one message, ours, never two", async () => {
    // The skill sent its email, then a later tool threw and the turn failed.
    // The user must hear that the run failed (the skill's own mail cannot say
    // so), and must not hear it twice.
    const engine = vi.fn().mockImplementation(async () => {
      const err = Object.assign(new Error("calendar timed out"), {
        toolCalls: [call("gws-mcp__gmail_send"), call("gws-mcp__calendar_list_events", "timeout", true)],
      });
      throw err;
    });
    const { d, store, sendEmail } = deps({ engine });
    await runSchedule(schedule(), skill, d);
    expect(store.runs[0]).toMatchObject({ status: "failed", delivered: "notification_email" });
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(sendEmail.mock.calls[0]![0].subject).toContain("did not finish");
  });

  it("the email refuses to be a second failure: a send that fails records thread_only and the run still completes", async () => {
    const { d, store } = deps({ sendEmail: vi.fn().mockResolvedValue(false) });
    const report = await runSchedule(schedule(), skill, d);
    expect(report.status).toBe("succeeded");
    expect(store.runs[0]).toMatchObject({ delivered: "thread_only" });
  });

  it("a success resets the failure count", async () => {
    const { d, store } = deps();
    await runSchedule(schedule({ consecutiveFailures: 2 }), skill, d);
    expect(store.schedules[0]).toMatchObject({ consecutiveFailures: 0, paused: false });
  });
});

/* A call the gateway held back because it would reach someone other than the
 * user. It is an errored call like any other to the outcome table (not a
 * delivery, no pause of its own); the run's row also says which tool was
 * held, and the email's words do not change. */
describe("runSchedule: a call held for approval", () => {
  /** The refused call as the engine reports it, with the record's held flag. */
  const held = (toolName: string) => ({ ...call(toolName, HELD_FOR_APPROVAL_MESSAGE, true), heldForApproval: true });
  const HELD_SEND_NOTE = "Held back, because it would reach someone other than you: gws-mcp__gmail_send.";

  it("one held call in a run that is otherwise fine: succeeded, the row names the held tool, one summary email", async () => {
    const toolCalls = [call("gws-mcp__gmail_search"), call("gws-mcp__gmail_search"), held("gws-mcp__gmail_send")];
    const { d, store, sendEmail, track } = deps({
      engine: vi.fn().mockResolvedValue({ text: "I held back one email.", toolCalls }),
    });

    const report = await runSchedule(schedule(), skill, d);

    expect(report.status).toBe("succeeded");
    expect(store.runs[0]).toMatchObject({
      status: "succeeded",
      toolCalls: { "gws-mcp__gmail_search": 2, "gws-mcp__gmail_send": 1 },
      toolCallCount: 3,
      // The held send delivered nothing, so the one summary email goes out.
      delivered: "notification_email",
      error: HELD_SEND_NOTE,
    });
    expect(store.schedules[0]).toMatchObject({ paused: false, pausedReason: null, consecutiveFailures: 0 });
    expect(track).not.toHaveBeenCalledWith("skill_schedule_paused", expect.anything(), expect.anything());
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });

  it("the email is word for word the one the same run gets without the held flag", async () => {
    const mail = async (last: ReturnType<typeof call>) => {
      const { d, sendEmail } = deps({
        engine: vi.fn().mockResolvedValue({ text: "I held back one email.", toolCalls: [call("gws-mcp__gmail_search"), last] }),
      });
      await runSchedule(schedule(), skill, d);
      expect(sendEmail).toHaveBeenCalledTimes(1);
      const { subject, text, html } = sendEmail.mock.calls[0]![0] as { subject: string; text: string; html: string };
      // The thread id is derived from the run row, which both runs number alike.
      return { subject, text, html };
    };
    const withFlag = await mail(held("gws-mcp__gmail_send"));
    const without = await mail(call("gws-mcp__gmail_send", HELD_FOR_APPROVAL_MESSAGE, true));
    expect(withFlag).toEqual(without);
    expect(withFlag.subject).toMatch(/^your scheduled skill ran:/);
    expect(withFlag.text).not.toContain("Held back, because");
  });

  it("counts each held tool, in the order the run met them", async () => {
    const { d, store } = deps({
      engine: vi.fn().mockResolvedValue({
        text: "",
        toolCalls: [held("gws-mcp__gmail_send"), held("atlassian-mcp__jira_add_comment"), held("gws-mcp__gmail_send")],
      }),
    });
    await runSchedule(schedule(), skill, d);
    expect(store.runs[0]).toMatchObject({
      status: "succeeded",
      error: "Held back, because it would reach someone other than you: gws-mcp__gmail_send (2), atlassian-mcp__jira_add_comment.",
    });
  });

  it("a raw call held as a step a skill run never takes is listed under that reason, beside one held as a write", async () => {
    const RAW = "gws-mcp__gws_run";
    const { d, store } = deps({
      engine: vi.fn().mockResolvedValue({
        text: "",
        toolCalls: [{ ...held(RAW), heldAsNever: true }, held(RAW), held("gws-mcp__gmail_send"), { ...held("gws-mcp__drive_delete_trashed_file"), heldAsNever: true }],
      }),
    });
    await runSchedule(schedule(), skill, d);
    expect(store.runs[0]).toMatchObject({
      status: "succeeded",
      error:
        "Held back, because it would reach someone other than you: gws-mcp__gws_run, gws-mcp__gmail_send. " +
        "Held back: gws-mcp__gws_run, gws-mcp__drive_delete_trashed_file. A skill run does not take this step.",
    });
  });

  it("a run that failed after a held call keeps both in the row, and the email gives only the failure", async () => {
    const engine = vi.fn().mockImplementation(async () => {
      throw Object.assign(new Error("calendar timed out"), { toolCalls: [held("gws-mcp__gmail_send")] });
    });
    const { d, store, sendEmail } = deps({ engine });
    await runSchedule(schedule(), skill, d);
    expect(store.runs[0]).toMatchObject({ status: "failed", error: `${HELD_SEND_NOTE} calendar timed out` });
    expect(sendEmail).toHaveBeenCalledTimes(1);
    const email = sendEmail.mock.calls[0]![0] as { text: string };
    expect(email.text).toContain("The reason it reported: calendar timed out");
    expect(email.text).not.toContain("Held back, because");
  });

  it("an errored call without the flag is not said to be held, whatever its words", async () => {
    const { d, store } = deps({
      engine: vi.fn().mockResolvedValue({
        text: "",
        toolCalls: [call("gws-mcp__gmail_send", HELD_FOR_APPROVAL_MESSAGE, true)],
      }),
    });
    await runSchedule(schedule(), skill, d);
    expect(store.runs[0]).toMatchObject({ status: "succeeded", error: null });
  });
});
