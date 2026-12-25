import { beforeEach, describe, expect, it, vi } from "vitest";

/* SCRUM-242: a scheduled run is handed its clock in the schedule's own zone,
 * the one the user chose when they made it. The runtime is mocked to the one
 * call the engine makes; what is judged is the text it receives. */

const generate = vi.fn();
vi.mock("@/mastra", () => ({
  getMastra: () => ({ getAgent: () => ({ generate: (...a: unknown[]) => generate(...a) }) }),
  DATATORAG_AGENT_ID: "datatorag-playground",
}));
vi.mock("../connected-accounts", () => ({
  listConnectedAccounts: async () => [
    { connectorType: "google-workspace", accountEmail: "me@example.com", isDefault: true },
  ],
}));
vi.mock("../playground/threads", () => ({ setThreadTitleIfEmpty: async () => {} }));
vi.mock("../track", () => ({ trackAgentRun: () => {} }));

import { readSkillFiles, runAccountsFrom, runClockLine, skillRunMessage } from "@/lib/skills";
import { APPROVED_CALLS_KEY, SKILL_RUN_ATTENDED_KEY, SKILL_RUN_CONTEXT_KEY } from "@/mastra/mcp/client";
import { mastraEngine, RUN_WAITED_FOR_APPROVAL, turnIsWaiting } from "./engine";

describe("mastraEngine and the run clock (SCRUM-242)", () => {
  const skill = readSkillFiles().find((s) => s.slug === "morning-brief")!;
  const accounts = runAccountsFrom([
    { connectorType: "google-workspace", accountEmail: "me@example.com", isDefault: true },
  ]);

  beforeEach(() => {
    generate.mockReset();
    generate.mockResolvedValue({ text: "Brief sent.", steps: [] });
  });

  it("hands the runtime the run message ending with the clock in the schedule's zone", async () => {
    const engine = mastraEngine({} as never);
    const before = new Date();
    await engine({ userId: "user-1", skill, threadId: "t1", runId: "r1", timezone: "Asia/Tokyo" });
    const text = generate.mock.calls[0]![0] as string;
    expect(text.startsWith(skillRunMessage(skill, accounts))).toBe(true);
    const m = text.match(/\n\nRun started (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)\. The user's time zone is Asia\/Tokyo, where it is /);
    expect(m).not.toBeNull();
    expect(Date.parse(m![1]!)).toBeGreaterThanOrEqual(Math.floor(before.getTime() / 1000) * 1000);
    // The same line the message builder produces for that clock.
    const started = new Date(m![1]!);
    expect(text.endsWith("\n\n" + runClockLine({ now: started, zone: "Asia/Tokyo" }))).toBe(true);
  });

  it("says the zone is not known when the schedule has none", async () => {
    const engine = mastraEngine({} as never);
    await engine({ userId: "user-1", skill, threadId: "t1", runId: "r1" });
    expect(generate.mock.calls[0]![0] as string).toMatch(/Run started .* time zone is not known/);
  });
});

/* Nobody is in a scheduled run, so it never says anyone is watching and its
 * tools never wait for an answer. Should a turn come back waiting all the
 * same, it has not finished, and it is not recorded as one that did. */
describe("mastraEngine and a turn that waits for a person", () => {
  const skill = readSkillFiles().find((s) => s.slug === "morning-brief")!;
  const run = () => mastraEngine({} as never)({ userId: "user-1", skill, threadId: "t1", runId: "r1" });

  beforeEach(() => {
    generate.mockReset();
  });

  it("says it is a skill run, and never that a person is watching", async () => {
    generate.mockResolvedValue({ text: "Brief sent.", steps: [], finishReason: "stop" });
    await expect(run()).resolves.toMatchObject({ text: "Brief sent." });
    const context = (generate.mock.calls[0]![1] as { requestContext: { get: (k: string) => unknown } }).requestContext;
    expect(context.get(SKILL_RUN_CONTEXT_KEY)).toBe("morning-brief");
    // Each is set, to the value that means not: nobody watching, nothing approved.
    expect(context.get(SKILL_RUN_ATTENDED_KEY)).toBe(false);
    expect(context.get(APPROVED_CALLS_KEY)).toEqual(new Set());
  });

  it("throws when the turn stopped to wait for an approval, keeping the calls made before it", async () => {
    // What the runtime hands back when a tool waits: an empty answer, the
    // finish reason, and what it is waiting on.
    generate.mockImplementation(async (_message: unknown, options: { onStepFinish: (step: unknown) => void }) => {
      options.onStepFinish({
        toolResults: [{ payload: { toolName: "gws-mcp__gmail_search", toolCallId: "c1", result: { content: [{ type: "text", text: "3 messages" }] } } }],
      });
      return {
        text: "",
        toolResults: [],
        finishReason: "suspended",
        suspendPayload: { toolCallId: "c2", toolName: "gws-mcp__gmail_send", args: { to: "other@example.test" } },
      };
    });
    const failure = await run().then(
      () => null,
      (err: Error & { toolCalls?: Array<{ toolName: string }> }) => err
    );
    expect(failure).toBeInstanceOf(Error);
    expect(failure!.message).toBe(RUN_WAITED_FOR_APPROVAL);
    // Nothing of the call that waited is in the message.
    expect(failure!.message).not.toContain("other@example.test");
    expect(failure!.toolCalls?.map((c) => c.toolName)).toEqual(["gws-mcp__gmail_search"]);
  });

  it("reads either sign of a waiting turn, and neither on a finished one", () => {
    expect(turnIsWaiting({ finishReason: "suspended" })).toBe(true);
    expect(turnIsWaiting({ finishReason: "stop", suspendPayload: { toolCallId: "c2" } })).toBe(true);
    for (const finished of [{ text: "done", finishReason: "stop" }, { text: "", finishReason: "tool-calls", suspendPayload: undefined }, { suspendPayload: null }, {}, null, undefined, "text"]) {
      expect(turnIsWaiting(finished)).toBe(false);
    }
  });
});
