import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import type { UIMessageChunk } from "ai";

/**
 * The route's own responsibilities, and only those.
 *
 * The agent loop is not one of them any more — history, tool calls, the pause
 * at a gated write and the resume after a decision all belong to the runtime,
 * and mocking the runtime to re-test them here would only assert that the mock
 * behaves like the mock. What is genuinely ours is the envelope: who the
 * caller is, whether they may spend a turn, what gets refunded when nothing
 * happened, what we count, and — critically — how much of the request body is
 * allowed to reach the runtime at all.
 *
 * The two claims that cannot honestly be made against a mock are made
 * elsewhere against real infrastructure: approval ownership in
 * `route.ownership.test.ts`, judged on an MCP server's execution log, and
 * prompt caching in `mastra/prompt-cache.test.ts`, judged on the bytes of the
 * outgoing provider request.
 */

const getSessionUserId = vi.fn();
vi.mock("@/lib/session", () => ({ getSessionUserId: () => getSessionUserId() }));

const getEnv = vi.fn();
vi.mock("@datatorag-mcp/config", () => ({ getEnv: () => getEnv() }));

import { FREE_MONTHLY_AGENT_RUNS as RUN_CAP, planLimits } from "@/gateway/billing/plans";
import {
  RunTokenCeilingError,
  RUN_CEILING_MESSAGE,
} from "@/mastra/run-token-budget";

const claimAgentRun = vi.fn();
const capExempt = vi.fn();
const refundAgentRun = vi.fn();
vi.mock("@/gateway/usage/period", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/usage/period")>()),
  claimAgentRun: (...args: unknown[]) => claimAgentRun(...args),
  capExempt: (...args: unknown[]) => capExempt(...args),
  refundAgentRun: (...args: unknown[]) => refundAgentRun(...args),
}));

/** SCRUM-251: the route reads the run's weighted total between steps. The
 * rest of the module (the ceiling error, its message) stays real. */
const runTokensUsed = vi.fn((_runId: string): number => 0);
const EMPTY_USAGE = { steps: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0, weighted: 0 };
const runUsage = vi.fn((_runId: string) => EMPTY_USAGE);
const runReasoningTokensUsed = vi.fn((_runId: string): number => 0);
vi.mock("@/mastra/run-token-budget", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/mastra/run-token-budget")>()),
  runTokensUsed: (runId: string) => runTokensUsed(runId),
  runUsage: (runId: string) => runUsage(runId),
  runReasoningTokensUsed: (runId: string) => runReasoningTokensUsed(runId),
}));

/** SCRUM-257: the accounting writer, called from the route and mocked here. */
const recordRunUsage = vi.fn(async (..._args: unknown[]) => {});
vi.mock("@/gateway/usage/run-usage", () => ({
  recordRunUsage: (...args: unknown[]) => recordRunUsage(...args),
}));

const trackPlaygroundMessage = vi.fn();
const trackPlaygroundCapHit = vi.fn();
const trackPlaygroundConfirm = vi.fn();
const trackPlaygroundRunCeilingHit = vi.fn();
const trackPlaygroundRunEnded = vi.fn();
const trackAgentRun = vi.fn();
const trackToolCall = vi.fn();
vi.mock("@/gateway/track", () => ({
  trackPlaygroundMessage: (...a: unknown[]) => trackPlaygroundMessage(...a),
  trackPlaygroundCapHit: (...a: unknown[]) => trackPlaygroundCapHit(...a),
  trackPlaygroundConfirm: (...a: unknown[]) => trackPlaygroundConfirm(...a),
  trackPlaygroundRunCeilingHit: (...a: unknown[]) =>
    trackPlaygroundRunCeilingHit(...a),
  trackAgentRun: (...a: unknown[]) => trackAgentRun(...a),
  trackPlaygroundRunEnded: (...a: unknown[]) => trackPlaygroundRunEnded(...a),
  trackToolCall: (...a: unknown[]) => trackToolCall(...a),
}));

/** The route reads users.plan for the plan-aware run allowance (SCRUM-84);
 * the db mock answers exactly that select chain and nothing else. The
 * reference to `planRows` stays inside an arrow, same deferral as every
 * other hoisted mock in this file. */
const planRows = vi.fn();
vi.mock("@/lib/db", () => {
  const chain = {
    select: () => ({
      from: () => ({ where: () => ({ limit: async () => planRows() }) }),
    }),
  };
  return { db: chain, getDb: () => chain };
});

/** SCRUM-240: the run message carries the user's accounts, and the route
 * recomputes it from the same rows. Empty by default so the existing
 * skill-run cases keep building the message with no accounts. */
const listConnectedAccounts = vi.fn(async (..._args: unknown[]): Promise<unknown[]> => []);
vi.mock("@/gateway/connected-accounts", () => ({
  listConnectedAccounts: (...args: unknown[]) => listConnectedAccounts(...args),
}));

/** A restricted service's account is in a run message only for a user
 * entitled to it; the role read is mocked, staff only when a test says so. */
const isAdmin = vi.fn(async (..._args: unknown[]) => false);
vi.mock("@/gateway/admin", () => ({ isAdmin: (...args: unknown[]) => isAdmin(...args) }));
/** A user's own skills, one per way a skill's text can end. */
const OWN_SKILLS = vi.hoisted(() => ({
  file: "---\nname: my-skill\ndescription: What this skill does, in one line.\n---\n\n# My skill\n\n1. ...",
  endings: {
    "own-one-line-break": "\n",
    "own-several-line-breaks": "\n\n\n",
    "own-spaces": "   ",
    "own-tab-and-crlf": " \t\r\n",
    "own-no-whitespace": "",
  } as Record<string, string>,
}));
/** One user skill that needs Slack, and the user's own skills, beside the
 * real catalogue. */
vi.mock("@/lib/skills", async (orig) => {
  const real = await orig<typeof import("@/lib/skills")>();
  const slackSkill = { ...real.readSkillFiles()[0], slug: "slack-digest", title: "Slack digest", tools: ["slack_channels_list"] };
  const ownSkill = (slug: string) =>
    Object.hasOwn(OWN_SKILLS.endings, slug)
      ? { ...real.readSkillFiles()[0], slug, title: "My skill", layer: "yours" as const, skillSource: OWN_SKILLS.file + OWN_SKILLS.endings[slug] }
      : null;
  return {
    ...real,
    getSkillBySlug: async (slug: string, viewer: string | null) =>
      slug === "slack-digest" ? slackSkill : (ownSkill(slug) ?? real.getSkillBySlug(slug, viewer)),
  };
});

const userOwnsThread = vi.fn();
vi.mock("@/gateway/playground/threads", () => ({
  userOwnsThread: (...args: unknown[]) => userOwnsThread(...args),
  setThreadTitleIfEmpty: async () => {},
}));

vi.mock("@/mastra", () => ({
  getMastra: () => ({ mastra: true }),
  DATATORAG_AGENT_ID: "datatorag-playground",
}));

// The route only needs the context builder from the client module (SCRUM-188
// removed credential loading); the real builder is cheap and side-effect-free.

const handleChatStream = vi.fn();
vi.mock("@mastra/ai-sdk", () => ({
  handleChatStream: (...args: unknown[]) => handleChatStream(...args),
}));

import { MAX_APPROVAL_ANSWERS, MAX_APPROVAL_ID_LENGTH, MAX_NEW_APPROVAL_ANSWERS, mintRunId } from "@/gateway/playground/run-ownership";
import {
  APPROVED_CALL_RUNS_KEY,
  APPROVED_CALLS_KEY,
  DECLINED_CALLS_KEY,
  NEVER_STEPS_ALLOWED_KEY,
  POLICY_CONTEXT_DEFAULTS,
  SKILL_RUN_ATTENDED_KEY,
  SKILL_RUN_CONTEXT_KEY,
  USER_ID_CONTEXT_KEY,
} from "@/mastra/mcp/client";
import { RUN_ID_CONTEXT_KEY } from "@/mastra/llm-usage";
import { getSkillBySlug, readSkillFiles, runAccountsFrom, skillContinueMessage, skillRunMessage } from "@/lib/skills";
import { CHAT_MAX_STEPS, SKILL_RUN_MAX_STEPS } from "@/mastra/run-steps";
import {
  APPROVAL_ROOM_FULL_ERROR, NO_NEW_ANSWER_ERROR, RUN_ID_HEADER, THREAD_ID_HEADER, TOO_MANY_ANSWERS_ERROR, TOO_MANY_ANSWER_REQUESTS_ERROR,
} from "@/gateway/playground/quota-headers";
import {
  MAX_ANSWER_REQUESTS_IN_FLIGHT, MAX_HELD_ANSWERS, RUN_REGISTRY_TTL_MS, answerRequestStarted, approvalAnswered, resetRunRegistry, runStatus, takeApproval, wasApprovalAnswered,
} from "@/gateway/playground/run-registry";
import { ownsRunId } from "@/gateway/playground/run-ownership";
import { STOP_REASON } from "@/mastra/user-stop";
import { KEEPALIVE_INTERVAL_MS } from "./keepalive";
import { RUN_SOFT_CEILING, SKILL_RUN_EFFORT } from "@/gateway/billing/plans";
import { CHAT_RUN_TIMEOUT_MS, SKILL_RUN_TIMEOUT_MS } from "@/mastra/run-timeout";
import { MAX_CHAT_BODY_BYTES, MAX_CHAT_MESSAGES } from "./read-body";
import { POST } from "./route";

const USER = "user-1";

function post(body: unknown, init?: { signal?: AbortSignal }): NextRequest {
  return new NextRequest("http://localhost/api/playground/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: init?.signal,
  });
}

function chunkStream(chunks: UIMessageChunk[]): ReadableStream<UIMessageChunk> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

/** Emits what it is given, then dies — a provider failing mid-turn.
 *
 * Pull-based, and it has to be: `controller.error()` resets the queue, so
 * enqueueing everything up front and then erroring in `start` delivers NOTHING
 * and silently turns every "content was already delivered" case into "nothing
 * was delivered". Handing chunks out one read at a time is both the honest
 * model of a real stream and the only shape in which these tests mean what
 * they say. */
function failingStream(before: UIMessageChunk[]): ReadableStream<UIMessageChunk> {
  let index = 0;
  return new ReadableStream({
    pull(controller) {
      if (index < before.length) {
        controller.enqueue(before[index++]!);
        return;
      }
      controller.error(new Error("provider exploded"));
    },
  });
}

async function drain(response: Response): Promise<Array<Record<string, unknown>>> {
  const text = await response.text();
  return text
    .split("\n")
    .filter((line) => line.startsWith("data: ") && !line.includes("[DONE]"))
    .map((line) => JSON.parse(line.slice(6)) as Record<string, unknown>);
}

const USER_TURN = [{ id: "u1", role: "user", parts: [{ type: "text", text: "hi" }] }];

/** An approval decision as a client sends one: inline on the trailing
 * assistant message, carrying a run id this process really minted. */
function approvalTurn(ownerId: string) {
  return [
    ...USER_TURN,
    {
      id: "a1",
      role: "assistant",
      parts: [
        {
          type: "tool-gws-mcp__docs_create",
          toolCallId: "call-1",
          state: "approval-responded",
          input: {},
          approval: { id: `${mintRunId(ownerId)}::call-1`, approved: true },
        },
      ],
    },
  ];
}

/** The `params` the route handed the runtime on the most recent call. */
function lastParams(): Record<string, unknown> {
  const call = handleChatStream.mock.calls.at(-1)?.[0] as { params: Record<string, unknown> };
  return call.params;
}

beforeEach(() => {
  vi.clearAllMocks();
  runTokensUsed.mockReturnValue(0);
  runUsage.mockReturnValue(EMPTY_USAGE);
  runReasoningTokensUsed.mockReturnValue(0);
  getSessionUserId.mockResolvedValue(USER);
  getEnv.mockReturnValue({
    ANTHROPIC_API_KEY: "test-key",
    PLAYGROUND_MODEL: "claude-haiku-4-5",
    PLAYGROUND_MESSAGE_CAP: 20,
  });
  claimAgentRun.mockResolvedValue({ ok: true, used: 1, remaining: 24 });
  capExempt.mockResolvedValue(false);
  planRows.mockResolvedValue([{ plan: "free" }]);
  refundAgentRun.mockResolvedValue(undefined);
  handleChatStream.mockResolvedValue(chunkStream([{ type: "start" }, { type: "finish" }]));
  userOwnsThread.mockResolvedValue(true);
});


describe("resuming a conversation someone else owns", () => {
  // The by-check half of ownership, on the WRITE path. Without this the only
  // thing stopping a foreign thread being seeded into a model call and
  // appended to is a line with no test behind it: deleting that line left
  // the whole suite green.
  it("404s, and never reaches the model or the run claim", async () => {
    userOwnsThread.mockResolvedValue(false);
    const response = await POST(
      post({ messages: USER_TURN, threadId: "someone-elses-thread" })
    );
    expect(response.status).toBe(404);
    expect(handleChatStream, "a foreign thread reached the model").not.toHaveBeenCalled();
    expect(claimAgentRun, "a foreign thread spent a run").not.toHaveBeenCalled();
  });

  it("answers a foreign thread exactly as it would an unknown one", async () => {
    // Any difference makes this endpoint an oracle for whether a given
    // conversation exists on someone else's account, which is the property the
    // read routes are careful to avoid.
    userOwnsThread.mockResolvedValue(false);
    const foreign = await POST(post({ messages: USER_TURN, threadId: "theirs" }));
    const missing = await POST(post({ messages: USER_TURN, threadId: "never-existed" }));
    expect(foreign.status).toBe(missing.status);
    expect(await foreign.text()).toBe(await missing.text());
  });

  it("proceeds normally for a thread the user does own", async () => {
    userOwnsThread.mockResolvedValue(true);
    const response = await POST(post({ messages: USER_TURN, threadId: "mine" }));
    expect(response.status).toBe(200);
    expect(handleChatStream).toHaveBeenCalled();
  });

  it("meters a resumed turn exactly like a fresh one", async () => {
    userOwnsThread.mockResolvedValue(true);
    await POST(post({ messages: USER_TURN, threadId: "mine" }));
    const resumed = claimAgentRun.mock.calls.length;
    claimAgentRun.mockClear();
    await POST(post({ messages: USER_TURN }));
    expect(claimAgentRun.mock.calls.length).toBe(resumed);
  });
});

describe("POST /api/playground/chat — guards", () => {
  it("401s with no session", async () => {
    getSessionUserId.mockResolvedValue(null);
    expect((await POST(post({ messages: USER_TURN }))).status).toBe(401);
  });

  it("403s when no model is configured", async () => {
    getEnv.mockReturnValue({ ANTHROPIC_API_KEY: "", PLAYGROUND_MESSAGE_CAP: 20 });
    const response = await POST(post({ messages: USER_TURN }));

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "playground_disabled" });
    // Nothing charged for a turn that could never have run.
    expect(claimAgentRun).not.toHaveBeenCalled();
  });

  it("400s on a body with no usable messages", async () => {
    for (const body of [{}, { messages: [] }, { messages: "nope" }]) {
      expect((await POST(post(body))).status).toBe(400);
    }
    expect(handleChatStream).not.toHaveBeenCalled();
  });

  it("400s on unparseable JSON", async () => {
    const request = new NextRequest("http://localhost/api/playground/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{ not json",
    });
    expect((await POST(request)).status).toBe(400);
  });
});

describe("POST /api/playground/chat — the turn cap", () => {
  it("429s with cap_exceeded when the claim fails, and records the hit", async () => {
    claimAgentRun.mockResolvedValue({ ok: false, used: RUN_CAP });
    const response = await POST(post({ messages: USER_TURN }));

    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ error: "cap_exceeded", cap: RUN_CAP });
    expect(trackPlaygroundCapHit).toHaveBeenCalledWith(expect.anything(), USER);
    expect(handleChatStream).not.toHaveBeenCalled();
  });

  it("counts an internal account's run but never refuses it", async () => {
    // Dogfooding is the only sustained use this surface has, so a live
    // allowance would interrupt our own testing long before it met a
    // customer. Counted, not capped: the counter still has to move or the
    // allowance stops being readable for the people using it most.
    capExempt.mockResolvedValue(true);
    claimAgentRun.mockResolvedValue({ ok: true, used: 900, remaining: null });
    const response = await POST(post({ messages: USER_TURN }));

    expect(claimAgentRun).toHaveBeenCalledWith(expect.anything(), USER, null);
    // No paywall headers, because there is no wall to report.
    expect(response.headers.get("x-playground-runs-cap")).toBeNull();
    expect(response.headers.get("x-playground-runs-remaining")).toBeNull();
    await drain(response);
  });

  it("claims and counts one message on a fresh turn", async () => {
    await drain(await POST(post({ messages: USER_TURN })));

    expect(claimAgentRun).toHaveBeenCalledWith(expect.anything(), USER, RUN_CAP);
    expect(trackPlaygroundMessage).toHaveBeenCalledWith(expect.anything(), USER);
  });

  /* SCRUM-223: a skill run names its skill in the body, validated against the
   * catalogue, so the run event carries the slug and the trigger. A slug the
   * catalogue does not know is dropped, never echoed: the event must not be
   * able to claim a skill that does not exist. */
  it("stamps a valid skill slug and its trigger on the run event when the turn IS the skill's run message", async () => {
    const skill = readSkillFiles().find((s) => s.slug === "morning-brief")!;
    const turn = [{ id: "u1", role: "user", parts: [{ type: "text", text: skillRunMessage(skill) }] }];
    await drain(
      await POST(post({ messages: turn, skill: "morning-brief", skillTrigger: "manual" }))
    );
    expect(trackAgentRun).toHaveBeenCalledWith(
      expect.anything(),
      USER,
      expect.objectContaining({ skill: "morning-brief", trigger: "manual" })
    );
  });

  it("recognises the message built with the user's own accounts, and not one built with others (SCRUM-240)", async () => {
    const skill = readSkillFiles().find((s) => s.slug === "morning-brief")!;
    const rows = [
      { connectorType: "google-workspace", accountEmail: "a@example.com", isDefault: true },
      { connectorType: "google-workspace", accountEmail: "b@example.com", isDefault: false },
    ];
    listConnectedAccounts.mockResolvedValue(rows);
    const mine = skillRunMessage(skill, runAccountsFrom(rows));
    await drain(
      await POST(post({ messages: [{ id: "u1", role: "user", parts: [{ type: "text", text: mine }] }], skill: "morning-brief", skillTrigger: "manual" }))
    );
    expect(trackAgentRun).toHaveBeenLastCalledWith(
      expect.anything(),
      USER,
      expect.objectContaining({ skill: "morning-brief", trigger: "manual" })
    );

    const theirs = skillRunMessage(skill, runAccountsFrom([rows[0]!]));
    await drain(
      await POST(post({ messages: [{ id: "u2", role: "user", parts: [{ type: "text", text: theirs }] }], skill: "morning-brief", skillTrigger: "manual" }))
    );
    expect(trackAgentRun).toHaveBeenLastCalledWith(
      expect.anything(),
      USER,
      expect.objectContaining({ skill: null })
    );
    listConnectedAccounts.mockResolvedValue([]);
  });

  it("recognises a run message that names no restricted account for a user who is not staff, and one that does for staff", async () => {
    const skill = { ...readSkillFiles()[0]!, slug: "slack-digest", title: "Slack digest", tools: ["slack_channels_list"] };
    const rows = [
      { connectorType: "google-workspace", accountEmail: "a@example.com", isDefault: true },
      { connectorType: "slack", accountEmail: "slack-a@example.com", isDefault: true },
    ];
    listConnectedAccounts.mockResolvedValue(rows);
    const withSlack = skillRunMessage(skill, runAccountsFrom(rows));
    const withoutSlack = skillRunMessage(skill, runAccountsFrom([rows[0]!]));
    const send = async (text: string) =>
      drain(await POST(post({ messages: [{ id: "u1", role: "user", parts: [{ type: "text", text }] }], skill: "slack-digest", skillTrigger: "manual" })));

    isAdmin.mockResolvedValue(false);
    await send(withoutSlack);
    expect(trackAgentRun).toHaveBeenLastCalledWith(expect.anything(), USER, expect.objectContaining({ skill: "slack-digest" }));
    await send(withSlack);
    expect(trackAgentRun).toHaveBeenLastCalledWith(expect.anything(), USER, expect.objectContaining({ skill: null }));

    isAdmin.mockResolvedValue(true);
    await send(withSlack);
    expect(trackAgentRun).toHaveBeenLastCalledWith(expect.anything(), USER, expect.objectContaining({ skill: "slack-digest" }));
    isAdmin.mockResolvedValue(false);
    listConnectedAccounts.mockResolvedValue([]);
  });

  it("the exact text beside a NON-TEXT part is an ordinary turn too", async () => {
    const skill = readSkillFiles().find((s) => s.slug === "morning-brief")!;
    const turn = [
      {
        id: "u1",
        role: "user",
        parts: [
          { type: "text", text: skillRunMessage(skill) },
          { type: "file", mediaType: "text/plain", url: "data:text/plain;base64,aGk=" },
        ],
      },
    ];
    await drain(await POST(post({ messages: turn, skill: "morning-brief", skillTrigger: "manual" })));
    expect(trackAgentRun).toHaveBeenCalledWith(
      expect.anything(),
      USER,
      expect.objectContaining({ skill: null })
    );
  });

  it("a valid slug beside ARBITRARY text is an ordinary turn: no skill, no trigger", async () => {
    // The no-gates policy is scoped to the catalogue's own run message. A
    // caller naming a real skill next to text of their own gets the gated
    // turn everyone gets.
    await drain(
      await POST(post({ messages: USER_TURN, skill: "morning-brief", skillTrigger: "manual" }))
    );
    expect(trackAgentRun).toHaveBeenCalledWith(
      expect.anything(),
      USER,
      expect.objectContaining({ skill: null })
    );
  });

  describe("a user's own skill, sent as the page sends it", () => {
    // A user of this block's own: the dashboard limiter counts requests per
    // user.
    const OWNER = "user-own-skills";
    beforeEach(() => {
      getSessionUserId.mockResolvedValue(OWNER);
    });

    /** The page trims the text it sends. */
    const asThePageSends = (text: string) => [{ id: "u1", role: "user", parts: [{ type: "text", text: text.trim() }] }];
    const context = () => lastParams().requestContext as { get: (k: string) => unknown };

    it.each([
      ["one line break", "own-one-line-break"],
      ["several line breaks", "own-several-line-breaks"],
      ["spaces", "own-spaces"],
      ["a mix with a tab and a carriage return", "own-tab-and-crlf"],
      ["no whitespace", "own-no-whitespace"],
    ])("is a skill run when the skill's text ends in %s", async (_label, slug) => {
      const skill = (await getSkillBySlug(slug, OWNER))!;
      expect(skill.skillSource).toBe(OWN_SKILLS.file + OWN_SKILLS.endings[slug]);
      await drain(
        await POST(post({ messages: asThePageSends(skillRunMessage(skill)), skill: slug, skillTrigger: "manual" }))
      );
      expect(trackAgentRun).toHaveBeenLastCalledWith(
        expect.anything(),
        OWNER,
        expect.objectContaining({ skill: slug, trigger: "manual" })
      );
      expect(context().get(SKILL_RUN_CONTEXT_KEY)).toBe(slug);
      expect(lastParams().maxSteps).toBe(SKILL_RUN_MAX_STEPS);
    });

    it("the run message with one more word after it is an ordinary turn, for a published skill and for the user's own", async () => {
      for (const slug of ["morning-brief", "own-one-line-break", "own-no-whitespace"]) {
        const skill = (await getSkillBySlug(slug, OWNER))!;
        await drain(
          await POST(post({ messages: asThePageSends(`${skillRunMessage(skill)} please`), skill: slug, skillTrigger: "manual" }))
        );
        expect(trackAgentRun, slug).toHaveBeenLastCalledWith(
          expect.anything(),
          OWNER,
          expect.objectContaining({ skill: null })
        );
        expect(context().get(SKILL_RUN_CONTEXT_KEY), slug).toBeNull();
        expect(lastParams().maxSteps, slug).toBe(CHAT_MAX_STEPS);
      }
    });
  });

  it("drops an unknown skill slug and a foreign trigger value", async () => {
    await drain(
      await POST(post({ messages: USER_TURN, skill: "no-such-skill", skillTrigger: "cron" }))
    );
    expect(trackAgentRun).toHaveBeenCalledWith(
      expect.anything(),
      USER,
      expect.objectContaining({ skill: null })
    );
    const props = trackAgentRun.mock.calls[0]![2] as Record<string, unknown>;
    expect(props.trigger).toBeUndefined();
  });

  it("the run allowance is PLAN-AWARE — Pro claims against the allowance Pro paid for", async () => {
    // This REVERSES the earlier plan-independent pin, on the terms that pin
    // itself set: it existed to make a per-plan allowance "a decision, not a
    // drift", and the decision has now been made (SCRUM-84, ruled with a
    // measured per-run token ceiling bounding the cost). The route reads
    // users.plan and claims against planLimits(plan).agentRuns; the era of a
    // paying subscriber hitting the free wall is what this test now forbids.
    planRows.mockResolvedValue([{ plan: "pro" }]);
    await drain(await POST(post({ messages: USER_TURN })));
    expect(claimAgentRun).toHaveBeenCalledWith(
      expect.anything(),
      USER,
      planLimits("pro").agentRuns
    );
    expect(planLimits("pro").agentRuns).toBeGreaterThan(RUN_CAP);
  });

  it("a free user still claims against the free allowance", async () => {
    planRows.mockResolvedValue([{ plan: "free" }]);
    await drain(await POST(post({ messages: USER_TURN })));
    expect(claimAgentRun).toHaveBeenCalledWith(expect.anything(), USER, RUN_CAP);
  });

  it("an unknown plan value falls to the free allowance, and a missing row does too", async () => {
    // Least privilege, matching planLimits' own default branch: a plan value
    // this build does not know must never claim like Pro.
    planRows.mockResolvedValue([{ plan: "plan-from-the-future" }]);
    await drain(await POST(post({ messages: USER_TURN })));
    expect(claimAgentRun).toHaveBeenCalledWith(expect.anything(), USER, RUN_CAP);

    planRows.mockResolvedValue([]);
    await drain(await POST(post({ messages: USER_TURN })));
    expect(claimAgentRun).toHaveBeenLastCalledWith(
      expect.anything(),
      USER,
      RUN_CAP
    );
  });

  it("a run stopped at the token ceiling reads as a product state, not a generic error", async () => {
    // The ceiling refuses the NEXT model call mid-run (SCRUM-84); by then the
    // stream is live, so the refusal surfaces through the failure tap. The
    // user must read the ceiling message, not the generic error line — a run
    // dying silently at a token limit looks like a product bug. And the
    // claim STANDS: the run really spent its budget, so no refund.
    let sent = 0;
    handleChatStream.mockResolvedValue(
      new ReadableStream<UIMessageChunk>({
        pull(controller) {
          if (sent === 0) {
            sent++;
            controller.enqueue({ type: "text-delta", id: "t1", delta: "partial" } as UIMessageChunk);
            return;
          }
          controller.error(new RunTokenCeilingError(150_000));
        },
      })
    );

    const chunks = await drain(await POST(post({ messages: USER_TURN })));
    const errorChunk = chunks.find((c) => c.type === "error");
    expect(errorChunk?.errorText).toBe(RUN_CEILING_MESSAGE);
    expect(trackPlaygroundRunCeilingHit).toHaveBeenCalledWith(
      expect.anything(),
      USER,
      expect.objectContaining({ reason: "hard" })
    );
    expect(refundAgentRun).not.toHaveBeenCalled();
  });

  it("reports the runs left on the response of the turn that spent one", async () => {
    claimAgentRun.mockResolvedValue({ ok: true, used: RUN_CAP - 3, remaining: 3 });
    const response = await POST(post({ messages: USER_TURN }));

    expect(response.headers.get("x-playground-runs-remaining")).toBe("3");
    expect(response.headers.get("x-playground-runs-cap")).toBe(String(RUN_CAP));
    await drain(response);
  });

  it("reports the quota even when the turn suspends and never emits `finish`", async () => {
    // The reason this is a HEADER and not part of the finish payload: a turn
    // gated on a write stops at the approval request, so a stream that legally
    // never finishes must still be able to say the user is out of runs.
    claimAgentRun.mockResolvedValue({ ok: true, used: RUN_CAP, remaining: 0 });
    handleChatStream.mockResolvedValue(
      chunkStream([
        { type: "start" },
        { type: "tool-input-available", toolCallId: "call-1", toolName: "gws-mcp__docs_create", input: {} },
        { type: "tool-approval-request", toolCallId: "call-1", approvalId: "run::call-1" },
      ])
    );
    const response = await POST(post({ messages: USER_TURN }));

    expect(response.headers.get("x-playground-runs-remaining")).toBe("0");
    const chunks = await drain(response);
    expect(chunks.some((c) => c.type === "finish")).toBe(false);
  });

  it("reports no quota on an approval decision, which spends nothing", async () => {
    const response = await POST(post({ messages: approvalTurn(USER) }));

    expect(response.headers.get("x-playground-runs-remaining")).toBeNull();
    expect(response.headers.get("x-playground-runs-cap")).toBeNull();
    await drain(response);
  });

  it("claims nothing on an approval decision — it continues a paid turn", async () => {
    await drain(await POST(post({ messages: approvalTurn(USER) })));

    expect(claimAgentRun).not.toHaveBeenCalled();
    expect(trackPlaygroundConfirm).toHaveBeenCalledWith(expect.anything(), USER, "approved", 1);
  });

  it("records a decision of 'denied' when nothing in the batch was approved", async () => {
    const messages = approvalTurn(USER);
    (messages[1] as { parts: Array<{ approval: { approved: boolean } }> }).parts[0]!
      .approval.approved = false;
    await drain(await POST(post({ messages })));

    expect(trackPlaygroundConfirm).toHaveBeenCalledWith(expect.anything(), USER, "denied", 1);
  });
});

describe("POST /api/playground/chat — refunds", () => {
  it("refunds when the turn dies before it produced anything", async () => {
    handleChatStream.mockRejectedValue(new Error("nope"));
    const response = await POST(post({ messages: USER_TURN }));

    expect(response.status).toBe(500);
    expect(refundAgentRun).toHaveBeenCalledWith(expect.anything(), USER);
  });

  it("refunds when the stream fails having delivered only bookkeeping", async () => {
    // `start` is enqueued before the model is even called, so a turn that
    // fails right after it has produced nothing the user can see.
    handleChatStream.mockResolvedValue(failingStream([{ type: "start" }]));
    const chunks = await drain(await POST(post({ messages: USER_TURN })));

    expect(chunks.some((c) => c.type === "error")).toBe(true);
    expect(refundAgentRun).toHaveBeenCalledWith(expect.anything(), USER);
  });

  it("does NOT refund once real content has reached the client", async () => {
    handleChatStream.mockResolvedValue(
      failingStream([
        { type: "start" },
        { type: "text-start", id: "t0" },
        { type: "text-delta", id: "t0", delta: "partial answer" },
      ])
    );
    await drain(await POST(post({ messages: USER_TURN })));

    // The tokens were really spent. A failure afterwards is not a reason to
    // hand the turn back.
    expect(refundAgentRun).not.toHaveBeenCalled();
  });

  it("does NOT refund an aborted request, however early it died", async () => {
    const controller = new AbortController();
    controller.abort();
    handleChatStream.mockResolvedValue(failingStream([{ type: "start" }]));
    await drain(await POST(post({ messages: USER_TURN }, { signal: controller.signal })));

    // Otherwise "POST a large history, abort at once" is a free loop: real
    // provider input tokens burned while the cap never moves.
    expect(refundAgentRun).not.toHaveBeenCalled();
  });

  it("never refunds on an approval decision — no claim was made to undo", async () => {
    handleChatStream.mockRejectedValue(new Error("nope"));
    await POST(post({ messages: approvalTurn(USER) }));

    expect(refundAgentRun).not.toHaveBeenCalled();
  });
});

describe("POST /api/playground/chat — metering taps", () => {
  it("does NOT meter tool calls from the route", async () => {
    // Metering moved to the tool's own execute wrapper (mastra/mcp/client.ts),
    // which can see the connector, the account and the real duration. This
    // vantage point cannot, and it produced rows that were permanently null
    // and zero in a customer-facing table.
    //
    // The assertion is that the route stays out of it: re-adding a tap here
    // would not replace that metering, it would DOUBLE it, and a double count
    // is invisible in aggregate until someone reconciles a bill.
    handleChatStream.mockResolvedValue(
      chunkStream([
        { type: "start" },
        { type: "tool-input-available", toolCallId: "c1", toolName: "gws-mcp__docs_get", input: {} },
        { type: "tool-output-available", toolCallId: "c1", output: "ok" },
        { type: "finish" },
      ])
    );
    await drain(await POST(post({ messages: USER_TURN })));

    expect(trackToolCall).not.toHaveBeenCalled();
  });

  it("still records that a gated write was shown to the user", async () => {
    handleChatStream.mockResolvedValue(
      chunkStream([
        { type: "start" },
        {
          type: "tool-input-available",
          toolCallId: "c1",
          toolName: "gws-mcp__docs_create",
          input: {},
        },
        { type: "tool-approval-request", approvalId: "r::c1", toolCallId: "c1" },
      ])
    );
    await drain(await POST(post({ messages: USER_TURN })));

    // A declined write never executes, so it is never metered — that property
    // now holds by construction rather than by this tap being careful.
    expect(trackToolCall).not.toHaveBeenCalled();
    expect(trackPlaygroundConfirm).toHaveBeenCalledWith(expect.anything(), USER, "shown", 1);
  });
});

describe("POST /api/playground/chat — what reaches the runtime", () => {
  it("streams back a UI message stream on the happy path", async () => {
    const response = await POST(post({ messages: USER_TURN }));

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect(await drain(response)).toEqual([{ type: "start" }, { type: "finish" }]);
  });

  it("names the agent and the runtime's v6 output protocol", async () => {
    await drain(await POST(post({ messages: USER_TURN })));
    const call = handleChatStream.mock.calls[0]![0] as Record<string, unknown>;

    expect(call.agentId).toBe("datatorag-playground");
    // NOT the app's SDK version — the runtime's emitter. v6 is what carries a
    // native approval part; v5 silently falls back to a custom data part.
    expect(call.version).toBe("v6");
  });

  it("carries the caller's identity, and ONLY identity, in params (SCRUM-188)", async () => {
    await drain(await POST(post({ messages: USER_TURN })));
    const context = lastParams().requestContext as { get: (k: string) => unknown };

    expect(context.get(USER_ID_CONTEXT_KEY)).toBe(USER);
    // No per-plugin tokens, accounts, or scopes on the context any more: the
    // agent is an in-process client of our own MCP, which resolves all of
    // that per call. A credential on this context would be a second path.
    expect(context.get("userToken:gws-mcp")).toBeUndefined();
    expect(context.get("userAccount:gws-mcp")).toBeUndefined();
    expect(context.get("userScopes:gws-mcp")).toBeUndefined();
  });

  it("names the thread on every turn's response, so the client can route a connect back into it", async () => {
    const response = await POST(post({ messages: USER_TURN, id: "conv-1" }));
    const threadHeader = response.headers.get("x-playground-thread-id");
    // The value is the server-derived thread id — opaque to this test, but it
    // must exist on the FIRST turn of a new conversation, which is exactly
    // when the client cannot compute it.
    expect(threadHeader).toBeTruthy();
    await drain(response);
  });

  it("mints a run id for a fresh turn and none for an approval decision", async () => {
    await drain(await POST(post({ messages: USER_TURN })));
    expect(typeof lastParams().runId).toBe("string");

    // On a decision the runtime takes the run id off the approval itself.
    await drain(await POST(post({ messages: approvalTurn(USER) })));
    expect(lastParams().runId).toBeUndefined();
  });

  it("never forwards a client-supplied runId or resumeData", async () => {
    await drain(
      await POST(
        post({ messages: USER_TURN, runId: "attacker-run-id", resumeData: { approved: true } })
      )
    );
    const params = lastParams();

    // Both are direct resume primitives on the runtime's API. The route
    // constructs its own or sends neither; it never relays the body's.
    expect(params.runId).not.toBe("attacker-run-id");
    expect(params.resumeData).toBeUndefined();
  });

  it("namespaces the conversation thread by user, so an id cannot cross accounts", async () => {
    await drain(await POST(post({ messages: USER_TURN, id: "shared-chat-id" })));
    const asUserOne = (lastParams().memory as { thread: string }).thread;

    getSessionUserId.mockResolvedValue("user-2");
    await drain(await POST(post({ messages: USER_TURN, id: "shared-chat-id" })));
    const memory = lastParams().memory as { thread: string; resource: string };

    expect(memory.resource).toBe("user-2");
    // Same conversation id from the browser, two different threads.
    expect(memory.thread).not.toBe(asUserOne);
  });

  it("rejects an approval whose run id belongs to somebody else", async () => {
    const response = await POST(post({ messages: approvalTurn("someone-else") }));

    expect(response.status).toBe(403);
    // The runtime is never handed the request at all — the refusal lands
    // before anything that could resume.
    expect(handleChatStream).not.toHaveBeenCalled();
  });
});

/* SCRUM-234: the step budget is ours, and no cap ends a turn silently. The
 * runtime's default was five model calls per turn, which ended a real
 * morning brief after eight tool calls with no notice at all. */
describe("step budget and the stop notice (SCRUM-234)", () => {
  const TOOL_STEP = (id: string): UIMessageChunk[] => [
    { type: "start-step" },
    { type: "tool-input-start", toolCallId: id, toolName: "gws-mcp__gmail_search" },
    { type: "tool-input-available", toolCallId: id, toolName: "gws-mcp__gmail_search", input: {} },
    { type: "tool-output-available", toolCallId: id, output: { messages: [] } },
    { type: "finish-step" },
  ];

  function skillTurn() {
    const skill = readSkillFiles().find((s) => s.slug === "morning-brief")!;
    return [{ id: "u1", role: "user", parts: [{ type: "text", text: skillRunMessage(skill) }] }];
  }

  /** Emits what it is given, then fails with the given error. */
  function failingWith(before: UIMessageChunk[], err: Error): ReadableStream<UIMessageChunk> {
    let index = 0;
    return new ReadableStream({
      pull(controller) {
        if (index < before.length) {
          controller.enqueue(before[index++]!);
          return;
        }
        controller.error(err);
      },
    });
  }

  it("passes the skill step budget for a skill turn and the chat budget otherwise", async () => {
    await drain(await POST(post({ messages: skillTurn(), skill: "morning-brief", skillTrigger: "manual" })));
    expect(lastParams().maxSteps).toBe(SKILL_RUN_MAX_STEPS);
    await drain(await POST(post({ messages: USER_TURN })));
    expect(lastParams().maxSteps).toBe(CHAT_MAX_STEPS);
    expect(SKILL_RUN_MAX_STEPS).toBeGreaterThan(CHAT_MAX_STEPS);
  });

  it("a turn that ends right after a tool result carries a run-stopped part before the finish", async () => {
    handleChatStream.mockResolvedValue(
      chunkStream([
        { type: "start" },
        ...TOOL_STEP("call-1"),
        ...TOOL_STEP("call-2"),
        { type: "finish", finishReason: "tool-calls" } as UIMessageChunk,
      ])
    );
    const chunks = await drain(
      await POST(post({ messages: skillTurn(), skill: "morning-brief", skillTrigger: "manual" }))
    );
    const stopped = chunks.findIndex((c) => c.type === "data-run-stopped");
    const finish = chunks.findIndex((c) => c.type === "finish");
    expect(stopped).toBeGreaterThan(-1);
    expect(stopped).toBeLessThan(finish);
    expect(chunks[stopped]!.data).toEqual({
      limit: "steps",
      steps: 2,
      cap: SKILL_RUN_MAX_STEPS,
      skill: "morning-brief",
    });
  });

  it("a turn that ends with prose carries no run-stopped part", async () => {
    handleChatStream.mockResolvedValue(
      chunkStream([
        { type: "start" },
        ...TOOL_STEP("call-1"),
        { type: "start-step" },
        { type: "text-start", id: "t1" },
        { type: "text-delta", id: "t1", delta: "Done. Here is the brief." },
        { type: "text-end", id: "t1" },
        { type: "finish-step" },
        { type: "finish", finishReason: "stop" } as UIMessageChunk,
      ])
    );
    const chunks = await drain(await POST(post({ messages: USER_TURN })));
    expect(chunks.some((c) => c.type === "data-run-stopped")).toBe(false);
  });

  it("a turn that stops for an approval carries no run-stopped part: the confirm card is its notice", async () => {
    handleChatStream.mockResolvedValue(
      chunkStream([
        { type: "start" },
        ...TOOL_STEP("call-1"),
        { type: "start-step" },
        { type: "tool-input-start", toolCallId: "call-2", toolName: "gws-mcp__docs_create" },
        { type: "tool-input-available", toolCallId: "call-2", toolName: "gws-mcp__docs_create", input: {} },
        { type: "tool-approval-request", toolCallId: "call-2", approvalId: "approval-1" },
        { type: "finish", finishReason: "tool-calls" } as UIMessageChunk,
      ])
    );
    const chunks = await drain(await POST(post({ messages: USER_TURN })));
    expect(chunks.some((c) => c.type === "data-run-stopped")).toBe(false);
  });

  /** What the runtime really does with a thrown error (SCRUM-243): the AI SDK
   * catches it inside the stream it builds, asks the route's `onError` for the
   * text, and enqueues an ordinary `error` chunk. The stream never rejects, so
   * a route that only watches for a rejection sees the ceiling as one more
   * chunk on the pass-through path and injects nothing. */
  function endingInBand(before: UIMessageChunk[], err: Error) {
    return async (opts: { onError: (err: unknown) => string }) =>
      new ReadableStream<UIMessageChunk>({
        start(controller) {
          for (const chunk of before) controller.enqueue(chunk);
          controller.enqueue({ type: "error", errorText: opts.onError(err) });
          controller.close();
        },
      });
  }

  it("the size ceiling arriving as an in-band error chunk carries a run-stopped part of the size kind before it", async () => {
    handleChatStream.mockImplementation(
      endingInBand([{ type: "start" }, ...TOOL_STEP("call-1")], new RunTokenCeilingError(150_000))
    );
    const chunks = await drain(
      await POST(post({ messages: skillTurn(), skill: "morning-brief", skillTrigger: "manual" }))
    );
    const stopped = chunks.findIndex((c) => c.type === "data-run-stopped");
    const error = chunks.findIndex((c) => c.type === "error");
    expect(stopped).toBeGreaterThan(-1);
    expect(stopped).toBeLessThan(error);
    expect(chunks[stopped]!.data).toEqual({ limit: "size", steps: 1, cap: null, skill: "morning-brief" });
    expect(chunks[error]!.errorText).toBe(RUN_CEILING_MESSAGE);
    // One notice, whichever path delivered the error.
    expect(chunks.filter((c) => c.type === "data-run-stopped")).toHaveLength(1);
  });

  it("an in-band error that is not the ceiling carries no stop card", async () => {
    handleChatStream.mockImplementation(
      endingInBand([{ type: "start" }, ...TOOL_STEP("call-1")], new Error("upstream 502"))
    );
    const chunks = await drain(
      await POST(post({ messages: skillTurn(), skill: "morning-brief", skillTrigger: "manual" }))
    );
    expect(chunks.some((c) => c.type === "data-run-stopped")).toBe(false);
    expect(chunks.find((c) => c.type === "error")?.errorText).not.toBe(RUN_CEILING_MESSAGE);
  });

  it("a stream that rejects with the ceiling still carries the size-kind part exactly once", async () => {
    handleChatStream.mockResolvedValue(
      failingWith([{ type: "start" }, ...TOOL_STEP("call-1")], new RunTokenCeilingError(150_000))
    );
    const chunks = await drain(
      await POST(post({ messages: skillTurn(), skill: "morning-brief", skillTrigger: "manual" }))
    );
    const stopped = chunks.findIndex((c) => c.type === "data-run-stopped");
    const error = chunks.findIndex((c) => c.type === "error");
    expect(stopped).toBeGreaterThan(-1);
    expect(stopped).toBeLessThan(error);
    expect(chunks.filter((c) => c.type === "data-run-stopped")).toHaveLength(1);
  });

  it("the continuation message beside a valid slug is a skill run, so Continue keeps the no-gates policy", async () => {
    const turn = [{ id: "u1", role: "user", parts: [{ type: "text", text: skillContinueMessage("morning-brief") }] }];
    await drain(await POST(post({ messages: turn, skill: "morning-brief", skillTrigger: "manual" })));
    expect(trackAgentRun).toHaveBeenLastCalledWith(
      expect.anything(),
      USER,
      expect.objectContaining({ skill: "morning-brief", trigger: "manual" })
    );
    expect(lastParams().maxSteps).toBe(SKILL_RUN_MAX_STEPS);
  });
});

/* SCRUM-242: the route appends the clock to a recognised skill run with the
 * browser's zone and the server's time. The match stays byte for byte on the
 * text the client sent; the clock is added after it, never part of it. */
describe("the run clock (SCRUM-242)", () => {
  function skillTurn() {
    const skill = readSkillFiles().find((s) => s.slug === "morning-brief")!;
    return [{ id: "u1", role: "user", parts: [{ type: "text", text: skillRunMessage(skill) }] }];
  }
  const lastText = () => {
    const messages = lastParams().messages as Array<{ parts: Array<{ text: string }> }>;
    return messages[messages.length - 1]!.parts.map((p) => p.text).join("");
  };

  it("hands the runtime the run message ending with the clock line in the browser's zone", async () => {
    const before = Date.now();
    await drain(
      await POST(post({ messages: skillTurn(), skill: "morning-brief", skillTrigger: "manual", zone: "America/Los_Angeles" }))
    );
    const text = lastText();
    const skill = readSkillFiles().find((s) => s.slug === "morning-brief")!;
    expect(text.startsWith(skillRunMessage(skill))).toBe(true);
    const m = text.match(/\n\nRun started (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)\. The user's time zone is America\/Los_Angeles, where it is /);
    expect(m).not.toBeNull();
    const started = Date.parse(m![1]!);
    expect(started).toBeGreaterThanOrEqual(Math.floor(before / 1000) * 1000);
    expect(started).toBeLessThanOrEqual(Date.now());
    // Still a skill run: the step budget and the attribution are the skill's.
    expect(lastParams().maxSteps).toBe(SKILL_RUN_MAX_STEPS);
  });

  it("falls back to the unknown-zone line when the zone is not an IANA name", async () => {
    await drain(
      await POST(post({ messages: skillTurn(), skill: "morning-brief", skillTrigger: "manual", zone: "Mars/Olympus" }))
    );
    expect(lastText()).toMatch(/Run started .* time zone is not known/);
    expect(lastText()).not.toContain("Mars/Olympus");
  });

  it("appends the clock when no zone is sent at all", async () => {
    await drain(await POST(post({ messages: skillTurn(), skill: "morning-brief", skillTrigger: "manual" })));
    expect(lastText()).toMatch(/Run started .* time zone is not known/);
  });

  it("leaves an ordinary turn untouched even when a zone is sent", async () => {
    await drain(await POST(post({ messages: USER_TURN, zone: "America/Los_Angeles" })));
    expect(lastText()).toBe("hi");
  });
});

/* SCRUM-254: bytes keep flowing while a step thinks, and a viewer who leaves
 * does not end the run or lose the record of how it ended. */
describe("keepalive and the run after the viewer left (SCRUM-254)", () => {
  const TOOL_STEP = (id: string): UIMessageChunk[] => [
    { type: "start-step" },
    { type: "tool-input-start", toolCallId: id, toolName: "gws-mcp__gmail_search" },
    { type: "tool-input-available", toolCallId: id, toolName: "gws-mcp__gmail_search", input: {} },
    { type: "tool-output-available", toolCallId: id, output: { messages: [] } },
    { type: "finish-step" },
  ];

  function skillTurn() {
    const skill = readSkillFiles().find((s) => s.slug === "morning-brief")!;
    return [{ id: "u1", role: "user", parts: [{ type: "text", text: skillRunMessage(skill) }] }];
  }

  /** A runtime whose second half waits on the test, and which counts how far
   * it was read: the drain after a disconnect is asserted on that count. */
  function gatedSource(first: UIMessageChunk[], rest: UIMessageChunk[]) {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const all = [...first, ...rest];
    let index = 0;
    const source = new ReadableStream<UIMessageChunk>({
      async pull(controller) {
        if (index === first.length) await gate;
        if (index < all.length) {
          controller.enqueue(all[index++]!);
          return;
        }
        controller.close();
      },
    });
    return { source, release, read: () => index, total: all.length };
  }

  const PROSE_END: UIMessageChunk[] = [
    { type: "start-step" },
    { type: "text-start", id: "t1" },
    { type: "text-delta", id: "t1", delta: "Here is the brief." },
    { type: "text-end", id: "t1" },
    { type: "finish-step" },
    { type: "finish", finishReason: "stop" } as UIMessageChunk,
  ];

  beforeEach(() => {
    resetRunRegistry();
  });

  it("emits a transient keepalive while the runtime is silent, and none once it has spoken again", async () => {
    vi.useFakeTimers();
    try {
      const { source, release } = gatedSource([{ type: "start" }, { type: "start-step" }], PROSE_END.slice(1));
      handleChatStream.mockResolvedValue(source);
      const res = await POST(post({ messages: USER_TURN }));
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let text = "";
      const pump = (async () => {
        for (;;) {
          const r = await reader.read();
          if (r.done) return;
          text += decoder.decode(r.value, { stream: true });
        }
      })();
      await vi.advanceTimersByTimeAsync(KEEPALIVE_INTERVAL_MS * 2 + 10);
      expect(text).toContain('"type":"data-keepalive"');
      expect(text).toContain('"transient":true');
      const before = (text.match(/data-keepalive/g) ?? []).length;
      expect(before).toBeGreaterThanOrEqual(2);
      release();
      await vi.advanceTimersByTimeAsync(10);
      await pump;
      expect((text.match(/data-keepalive/g) ?? []).length).toBe(before);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a viewer who leaves mid-step does not stop the run: the runtime is read to the end and the record says completed", async () => {
    const { source, release, read, total } = gatedSource(
      [{ type: "start" }, ...TOOL_STEP("call-1")],
      [...TOOL_STEP("call-2"), ...PROSE_END]
    );
    handleChatStream.mockResolvedValue(source);
    const res = await POST(post({ messages: skillTurn(), skill: "morning-brief", skillTrigger: "manual" }));
    const threadId = res.headers.get(THREAD_ID_HEADER)!;
    expect(runStatus(threadId)).toMatchObject({ skill: "morning-brief", cap: SKILL_RUN_MAX_STEPS, state: "running" });

    // Read one frame, then leave, the way a dropped connection cancels the body.
    const reader = res.body!.getReader();
    await reader.read();
    await reader.cancel("connection dropped");
    expect(runStatus(threadId)).toMatchObject({ state: "running" });

    release();
    await vi.waitFor(() => expect(read()).toBe(total));
    await vi.waitFor(() => expect(runStatus(threadId)).toMatchObject({ state: "completed", steps: 3 }));
  });

  it("a run that stops at its size limit after the viewer left records the limit", async () => {
    const { source, release, read, total } = gatedSource(
      [{ type: "start" }, ...TOOL_STEP("call-1")],
      [...TOOL_STEP("call-2"), { type: "error", errorText: RUN_CEILING_MESSAGE } as UIMessageChunk]
    );
    handleChatStream.mockImplementation(async (opts: { onError: (e: unknown) => string }) => {
      // The runtime asks the route's hook for the text and hands on an error chunk.
      opts.onError(new RunTokenCeilingError(150_000));
      return source;
    });
    const res = await POST(post({ messages: skillTurn(), skill: "morning-brief", skillTrigger: "manual" }));
    const threadId = res.headers.get(THREAD_ID_HEADER)!;
    const reader = res.body!.getReader();
    await reader.read();
    await reader.cancel("connection dropped");
    release();
    await vi.waitFor(() => expect(read()).toBe(total));
    await vi.waitFor(() => expect(runStatus(threadId)).toMatchObject({ state: "stopped", limit: "size", steps: 2 }));
  });

  it("with the viewer attached, the record follows the stream: stopped at the step cap, or completed", async () => {
    handleChatStream.mockResolvedValue(
      chunkStream([{ type: "start" }, ...TOOL_STEP("call-1"), ...TOOL_STEP("call-2"), { type: "finish", finishReason: "tool-calls" } as UIMessageChunk])
    );
    const res = await POST(post({ messages: skillTurn(), skill: "morning-brief", skillTrigger: "manual" }));
    const threadId = res.headers.get(THREAD_ID_HEADER)!;
    await drain(res);
    expect(runStatus(threadId)).toMatchObject({ state: "stopped", limit: "steps", steps: 2 });

    handleChatStream.mockResolvedValue(chunkStream([{ type: "start" }, ...PROSE_END]));
    const res2 = await POST(post({ messages: USER_TURN }));
    await drain(res2);
    expect(runStatus(res2.headers.get(THREAD_ID_HEADER)!)).toMatchObject({ state: "completed", steps: 1, skill: null, cap: CHAT_MAX_STEPS });
  });

  it("a runtime that dies mid-run records failed", async () => {
    handleChatStream.mockResolvedValue(failingStream([{ type: "start" }, ...TOOL_STEP("call-1")]));
    const res = await POST(post({ messages: USER_TURN }));
    await drain(res);
    expect(runStatus(res.headers.get(THREAD_ID_HEADER)!)).toMatchObject({ state: "failed", steps: 1 });
  });
});

/* SCRUM-248: a skill-seeded turn bounds its thinking per step; ordinary chat
 * keeps today's shape. */
describe("the thinking effort on a skill run (SCRUM-248)", () => {
  function skillTurn() {
    const skill = readSkillFiles().find((s) => s.slug === "morning-brief")!;
    return [{ id: "u1", role: "user", parts: [{ type: "text", text: skillRunMessage(skill) }] }];
  }

  it("a skill run's generation options carry adaptive thinking at the skill run effort", async () => {
    await drain(await POST(post({ messages: skillTurn(), skill: "morning-brief", skillTrigger: "manual" })));
    expect(lastParams().providerOptions).toEqual({
      anthropic: { thinking: { type: "adaptive" }, effort: SKILL_RUN_EFFORT },
    });
  });

  it("a chat turn's generation options carry no thinking setting at all", async () => {
    await drain(await POST(post({ messages: USER_TURN })));
    expect(lastParams().providerOptions).toBeUndefined();
  });

  it("a valid slug beside arbitrary text is a chat turn here too: no effort", async () => {
    await drain(await POST(post({ messages: USER_TURN, skill: "morning-brief" })));
    expect(lastParams().providerOptions).toBeUndefined();
  });
});

/* SCRUM-251: the soft ceiling is reported with its reason and the weighted
 * totals either side of the step that crossed it; the hard stop reports the
 * same two numbers. */
describe("the soft ceiling event (SCRUM-251)", () => {
  const TOOL_STEP = (id: string): UIMessageChunk[] => [
    { type: "start-step" },
    { type: "tool-input-start", toolCallId: id, toolName: "gws-mcp__gmail_search" },
    { type: "tool-input-available", toolCallId: id, toolName: "gws-mcp__gmail_search", input: {} },
    { type: "tool-output-available", toolCallId: id, output: { messages: [] } },
    { type: "finish-step" },
  ];
  const PROSE_END: UIMessageChunk[] = [
    { type: "start-step" },
    { type: "text-start", id: "t1" },
    { type: "text-delta", id: "t1", delta: "Sent." },
    { type: "text-end", id: "t1" },
    { type: "finish-step" },
    { type: "finish", finishReason: "stop" } as UIMessageChunk,
  ];
  function skillTurn() {
    const skill = readSkillFiles().find((s) => s.slug === "morning-brief")!;
    return [{ id: "u1", role: "user", parts: [{ type: "text", text: skillRunMessage(skill) }] }];
  }
  /** The accumulator as the route reads it at each step start: the value
   * reported at step n is the total after step n-1. */
  function totalsByStep(values: number[]) {
    let call = 0;
    runTokensUsed.mockImplementation(() => values[Math.min(call++, values.length - 1)] ?? 0);
  }

  it("a skill run crossing the line between two steps emits soft, once, with the totals either side", async () => {
    // Step 1 starts at 0; step 2 starts with 100k on the clock; step 3 with 130k.
    totalsByStep([0, 100_000, 130_000, 130_000]);
    handleChatStream.mockResolvedValue(
      chunkStream([{ type: "start" }, ...TOOL_STEP("c1"), ...TOOL_STEP("c2"), ...PROSE_END])
    );
    await drain(await POST(post({ messages: skillTurn(), skill: "morning-brief", skillTrigger: "manual" })));
    const soft = trackPlaygroundRunCeilingHit.mock.calls.filter((c) => (c[2] as { reason?: string })?.reason === "soft");
    expect(soft).toHaveLength(1);
    expect(soft[0]![2]).toMatchObject({
      reason: "soft",
      pre_step_weighted: 100_000,
      post_step_weighted: 130_000,
      skill: "morning-brief",
    });
    expect(130_000).toBeGreaterThanOrEqual(RUN_SOFT_CEILING);
    expect(100_000).toBeLessThan(RUN_SOFT_CEILING);
  });

  it("a skill run that stays under the line emits nothing", async () => {
    totalsByStep([0, 50_000, 90_000, 120_000]);
    handleChatStream.mockResolvedValue(
      chunkStream([{ type: "start" }, ...TOOL_STEP("c1"), ...TOOL_STEP("c2"), ...PROSE_END])
    );
    await drain(await POST(post({ messages: skillTurn(), skill: "morning-brief", skillTrigger: "manual" })));
    expect(trackPlaygroundRunCeilingHit).not.toHaveBeenCalled();
  });

  it("a chat turn crossing the line emits nothing: the closing instruction is a skill run's", async () => {
    totalsByStep([0, 100_000, 130_000, 130_000]);
    handleChatStream.mockResolvedValue(
      chunkStream([{ type: "start" }, ...TOOL_STEP("c1"), ...TOOL_STEP("c2"), ...PROSE_END])
    );
    await drain(await POST(post({ messages: USER_TURN })));
    expect(trackPlaygroundRunCeilingHit).not.toHaveBeenCalled();
  });

  it("the hard stop reports hard with the totals either side of the step that crossed", async () => {
    totalsByStep([0, 100_000, 130_000, 160_000, 160_000]);
    // The runtime asks the route's hook for the text when the ceiling
    // refuses the NEXT call, i.e. after the steps have streamed: the hook is
    // called as the error chunk is reached, not up front.
    handleChatStream.mockImplementation(async (opts: { onError: (e: unknown) => string }) => {
      const before: UIMessageChunk[] = [{ type: "start" }, ...TOOL_STEP("c1"), ...TOOL_STEP("c2"), ...TOOL_STEP("c3")];
      let index = 0;
      return new ReadableStream<UIMessageChunk>({
        pull(controller) {
          if (index < before.length) {
            controller.enqueue(before[index++]!);
            return;
          }
          if (index === before.length) {
            index++;
            const errorText = opts.onError(new RunTokenCeilingError(160_000));
            controller.enqueue({ type: "error", errorText } as UIMessageChunk);
            return;
          }
          controller.close();
        },
      });
    });
    await drain(await POST(post({ messages: skillTurn(), skill: "morning-brief", skillTrigger: "manual" })));
    const hard = trackPlaygroundRunCeilingHit.mock.calls.filter((c) => (c[2] as { reason?: string })?.reason === "hard");
    expect(hard).toHaveLength(1);
    expect(hard[0]![2]).toMatchObject({ reason: "hard", pre_step_weighted: 130_000, post_step_weighted: 160_000 });
    // The soft crossing on the way is reported too, once.
    const soft = trackPlaygroundRunCeilingHit.mock.calls.filter((c) => (c[2] as { reason?: string })?.reason === "soft");
    expect(soft).toHaveLength(1);
  });
});

/* SCRUM-257: the run's accounting row is written from the accumulator after
 * every step and at the end, and the thread gets one summary line. */
describe("run cost accounting (SCRUM-257)", () => {
  const TOOL_STEP = (id: string): UIMessageChunk[] => [
    { type: "start-step" },
    { type: "tool-input-start", toolCallId: id, toolName: "gws-mcp__gmail_search" },
    { type: "tool-input-available", toolCallId: id, toolName: "gws-mcp__gmail_search", input: {} },
    { type: "tool-output-available", toolCallId: id, output: { messages: [] } },
    { type: "finish-step" },
  ];
  const PROSE_END: UIMessageChunk[] = [
    { type: "start-step" },
    { type: "text-start", id: "t1" },
    { type: "text-delta", id: "t1", delta: "Sent." },
    { type: "text-end", id: "t1" },
    { type: "finish-step" },
    { type: "finish", finishReason: "stop" } as UIMessageChunk,
  ];
  function skillTurn() {
    const skill = readSkillFiles().find((s) => s.slug === "morning-brief")!;
    return [{ id: "u1", role: "user", parts: [{ type: "text", text: skillRunMessage(skill) }] }];
  }
  const USAGE = { steps: 3, input: 14, cacheRead: 100_000, cacheWrite: 50_000, output: 20_000, reasoning: 15_000, weighted: 80_000 };

  it("writes the row after each step past the first and once more at the end, with the end time only on the last", async () => {
    // At the first step's start nothing has been spent yet; from the second
    // start on, the previous step's usage is in.
    runUsage.mockReturnValueOnce(EMPTY_USAGE).mockReturnValue(USAGE);
    handleChatStream.mockResolvedValue(chunkStream([{ type: "start" }, ...TOOL_STEP("c1"), ...TOOL_STEP("c2"), ...PROSE_END]));
    const res = await POST(post({ messages: skillTurn(), skill: "morning-brief", skillTrigger: "manual" }));
    const threadId = res.headers.get(THREAD_ID_HEADER)!;
    await drain(res);
    await vi.waitFor(() => expect(recordRunUsage).toHaveBeenCalledTimes(3));
    const rows = recordRunUsage.mock.calls.map((c) => c[1] as { runId: string; threadId: string; skill: string | null; model: string; endedAt: Date | null });
    for (const row of rows) {
      expect(row).toMatchObject({ threadId, skill: "morning-brief", model: "claude-haiku-4-5" });
      expect(row.runId).toBeTruthy();
    }
    expect(rows[0]!.endedAt).toBeNull();
    expect(rows[1]!.endedAt).toBeNull();
    expect(rows[2]!.endedAt).toBeInstanceOf(Date);
    expect(recordRunUsage.mock.calls[2]![2]).toEqual(USAGE);
  });

  it("puts one summary line in the thread before the finish, with the steps, tokens and cost", async () => {
    runUsage.mockReturnValue(USAGE);
    handleChatStream.mockResolvedValue(chunkStream([{ type: "start" }, ...TOOL_STEP("c1"), ...PROSE_END]));
    const chunks = await drain(await POST(post({ messages: USER_TURN })));
    const summary = chunks.findIndex((c) => c.type === "data-run-summary");
    const finish = chunks.findIndex((c) => c.type === "finish");
    expect(summary).toBeGreaterThan(-1);
    expect(summary).toBeLessThan(finish);
    expect(chunks[summary]!.data).toMatchObject({ steps: 3, weightedTokens: 80_000, model: "claude-haiku-4-5" });
    expect(typeof (chunks[summary]!.data as { costUsd: unknown }).costUsd).toBe("number");
    expect(chunks.filter((c) => c.type === "data-run-summary")).toHaveLength(1);
  });

  it("a run that produced no usage gets no summary line and no row", async () => {
    handleChatStream.mockResolvedValue(chunkStream([{ type: "start" }, { type: "finish", finishReason: "stop" } as UIMessageChunk]));
    const chunks = await drain(await POST(post({ messages: USER_TURN })));
    expect(chunks.some((c) => c.type === "data-run-summary")).toBe(false);
    expect(recordRunUsage).not.toHaveBeenCalled();
  });

  it("an approval decision writes against the run it resumes, not a new one", async () => {
    runUsage.mockReturnValue(USAGE);
    handleChatStream.mockResolvedValue(chunkStream([{ type: "start" }, ...TOOL_STEP("c1"), ...PROSE_END]));
    const turn = approvalTurn(USER);
    const approvalId = (turn[1] as { parts: Array<{ approval: { id: string } }> }).parts[0]!.approval.id;
    const resumedRunId = approvalId.split("::")[0]!;
    await drain(await POST(post({ messages: turn })));
    await vi.waitFor(() => expect(recordRunUsage).toHaveBeenCalled());
    const row = recordRunUsage.mock.calls.at(-1)![1] as { runId: string };
    expect(row.runId).toBe(resumedRunId);
  });
});

/* SCRUM-258: the user's Stop ends the run at the next step boundary and the
 * thread says the user stopped it; a dropped connection keeps SCRUM-254's
 * behaviour, which the cases above already pin. */
describe("the user's stop (SCRUM-258)", () => {
  const TOOL_STEP = (id: string): UIMessageChunk[] => [
    { type: "start-step" },
    { type: "tool-input-start", toolCallId: id, toolName: "gws-mcp__gmail_search" },
    { type: "tool-input-available", toolCallId: id, toolName: "gws-mcp__gmail_search", input: {} },
    { type: "tool-output-available", toolCallId: id, output: { messages: [] } },
    { type: "finish-step" },
  ];
  function skillTurn() {
    const skill = readSkillFiles().find((s) => s.slug === "morning-brief")!;
    return [{ id: "u1", role: "user", parts: [{ type: "text", text: skillRunMessage(skill) }] }];
  }
  /** What the runtime emits when the step processor aborts: the in-flight
   * step's tool results, then a tripwire data part, then a finish. */
  const STOPPED_BY_USER: UIMessageChunk[] = [
    { type: "start" },
    ...TOOL_STEP("c1"),
    ...TOOL_STEP("c2"),
    { type: "data-tripwire", data: { reason: STOP_REASON, retry: false, processorId: "user-stop" } } as UIMessageChunk,
    { type: "finish", finishReason: "other" } as UIMessageChunk,
  ];

  it("tells the client its run id on every turn, so Stop can name it", async () => {
    const res = await POST(post({ messages: skillTurn(), skill: "morning-brief", skillTrigger: "manual" }));
    const runId = res.headers.get(RUN_ID_HEADER);
    expect(runId).toBeTruthy();
    expect(ownsRunId(USER, runId!)).toBe(true);
    expect(lastParams().runId).toBe(runId);
  });

  it("a run the user stopped carries the user card before the finish, and never the step-cap card", async () => {
    handleChatStream.mockResolvedValue(chunkStream(STOPPED_BY_USER));
    const res = await POST(post({ messages: skillTurn(), skill: "morning-brief", skillTrigger: "manual" }));
    const threadId = res.headers.get(THREAD_ID_HEADER)!;
    const chunks = await drain(res);
    const cards = chunks.filter((c) => c.type === "data-run-stopped");
    expect(cards).toHaveLength(1);
    expect(cards[0]!.data).toEqual({ limit: "user", steps: 2, cap: null, skill: "morning-brief" });
    expect(chunks.findIndex((c) => c.type === "data-run-stopped")).toBeLessThan(chunks.findIndex((c) => c.type === "finish"));
    expect(runStatus(threadId)).toMatchObject({ state: "stopped", limit: "user", steps: 2 });
    expect(trackPlaygroundRunCeilingHit).not.toHaveBeenCalled();
  });

  it("a stop that lands after the viewer left is still recorded as the user's", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const before: UIMessageChunk[] = [{ type: "start" }, ...TOOL_STEP("c1")];
    const after = STOPPED_BY_USER.slice(before.length);
    let index = 0;
    const all = [...before, ...after];
    handleChatStream.mockResolvedValue(new ReadableStream<UIMessageChunk>({
      async pull(controller) {
        if (index === before.length) await gate;
        if (index < all.length) { controller.enqueue(all[index++]!); return; }
        controller.close();
      },
    }));
    const res = await POST(post({ messages: skillTurn(), skill: "morning-brief", skillTrigger: "manual" }));
    const threadId = res.headers.get(THREAD_ID_HEADER)!;
    const reader = res.body!.getReader();
    await reader.read();
    await reader.cancel("connection dropped");
    release();
    await vi.waitFor(() => expect(runStatus(threadId)).toMatchObject({ state: "stopped", limit: "user", steps: 2 }));
  });
});

/* SCRUM-255: one event says how a run ended, with the weighted totals either
 * side of its last step and the thinking total. Six shapes, one each. */
describe("the run-ended event (SCRUM-255)", () => {
  const TOOL_STEP = (id: string): UIMessageChunk[] => [
    { type: "start-step" },
    { type: "tool-input-start", toolCallId: id, toolName: "gws-mcp__gmail_search" },
    { type: "tool-input-available", toolCallId: id, toolName: "gws-mcp__gmail_search", input: {} },
    { type: "tool-output-available", toolCallId: id, output: { messages: [] } },
    { type: "finish-step" },
  ];
  const PROSE_END: UIMessageChunk[] = [
    { type: "start-step" },
    { type: "text-start", id: "t1" },
    { type: "text-delta", id: "t1", delta: "Sent." },
    { type: "text-end", id: "t1" },
    { type: "finish-step" },
    { type: "finish", finishReason: "stop" } as UIMessageChunk,
  ];
  function skillTurn() {
    const skill = readSkillFiles().find((s) => s.slug === "morning-brief")!;
    return [{ id: "u1", role: "user", parts: [{ type: "text", text: skillRunMessage(skill) }] }];
  }
  function totalsByStep(values: number[]) {
    let call = 0;
    runTokensUsed.mockImplementation(() => values[Math.min(call++, values.length - 1)] ?? 0);
  }
  const ended = () => {
    expect(trackPlaygroundRunEnded).toHaveBeenCalledTimes(1);
    return trackPlaygroundRunEnded.mock.calls[0]![2] as Record<string, unknown>;
  };

  it("completed: a skill run that ends in prose, with steps, the totals and the thinking total", async () => {
    totalsByStep([0, 30_000, 45_000, 45_000]);
    runReasoningTokensUsed.mockReturnValue(12_345);
    handleChatStream.mockResolvedValue(chunkStream([{ type: "start" }, ...TOOL_STEP("c1"), ...PROSE_END]));
    await drain(await POST(post({ messages: skillTurn(), skill: "morning-brief", skillTrigger: "manual" })));
    const e = ended();
    expect(e).toMatchObject({ reason: "completed", skill: "morning-brief", steps: 2, viewer_left: false, thinking_tokens: 12_345 });
    expect(e.pre_step_weighted).toBe(30_000);
    expect(e.post_step_weighted).toBe(45_000);
    expect(typeof e.run_id).toBe("string");
  });

  it("soft_ceiling: a run that crossed the closing line and then finished", async () => {
    totalsByStep([0, 100_000, 130_000, 140_000]);
    handleChatStream.mockResolvedValue(chunkStream([{ type: "start" }, ...TOOL_STEP("c1"), ...TOOL_STEP("c2"), ...PROSE_END]));
    await drain(await POST(post({ messages: skillTurn(), skill: "morning-brief", skillTrigger: "manual" })));
    expect(ended()).toMatchObject({ reason: "soft_ceiling", steps: 3 });
  });

  it("hard_ceiling: the ceiling refused the next call", async () => {
    totalsByStep([0, 100_000, 160_000, 160_000]);
    handleChatStream.mockImplementation(async (opts: { onError: (e: unknown) => string }) => {
      const before: UIMessageChunk[] = [{ type: "start" }, ...TOOL_STEP("c1"), ...TOOL_STEP("c2")];
      let index = 0;
      return new ReadableStream<UIMessageChunk>({
        pull(controller) {
          if (index < before.length) { controller.enqueue(before[index++]!); return; }
          if (index === before.length) { index++; controller.enqueue({ type: "error", errorText: opts.onError(new RunTokenCeilingError(160_000)) } as UIMessageChunk); return; }
          controller.close();
        },
      });
    });
    await drain(await POST(post({ messages: skillTurn(), skill: "morning-brief", skillTrigger: "manual" })));
    expect(ended()).toMatchObject({ reason: "hard_ceiling", steps: 2, post_step_weighted: 160_000 });
  });

  it("step_budget: a turn that ends right after a tool result", async () => {
    handleChatStream.mockResolvedValue(chunkStream([{ type: "start" }, ...TOOL_STEP("c1"), { type: "finish", finishReason: "tool-calls" } as UIMessageChunk]));
    await drain(await POST(post({ messages: skillTurn(), skill: "morning-brief", skillTrigger: "manual" })));
    expect(ended()).toMatchObject({ reason: "step_budget", steps: 1 });
  });

  it("stopped_by_user: the processor's tripwire", async () => {
    handleChatStream.mockResolvedValue(chunkStream([
      { type: "start" }, ...TOOL_STEP("c1"),
      { type: "data-tripwire", data: { reason: STOP_REASON, retry: false, processorId: "user-stop" } } as UIMessageChunk,
      { type: "finish", finishReason: "other" } as UIMessageChunk,
    ]));
    await drain(await POST(post({ messages: skillTurn(), skill: "morning-brief", skillTrigger: "manual" })));
    expect(ended()).toMatchObject({ reason: "stopped_by_user", steps: 1 });
  });

  it("failed: the runtime died, and a chat turn carries a null skill", async () => {
    handleChatStream.mockResolvedValue(failingStream([{ type: "start" }, ...TOOL_STEP("c1")]));
    await drain(await POST(post({ messages: USER_TURN })));
    expect(ended()).toMatchObject({ reason: "failed", skill: null, steps: 1 });
  });

  it("viewer_left: a run that finished after the viewer disconnected says so, once", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const before: UIMessageChunk[] = [{ type: "start" }, ...TOOL_STEP("c1")];
    const all = [...before, ...PROSE_END];
    let index = 0;
    handleChatStream.mockResolvedValue(new ReadableStream<UIMessageChunk>({
      async pull(controller) {
        if (index === before.length) await gate;
        if (index < all.length) { controller.enqueue(all[index++]!); return; }
        controller.close();
      },
    }));
    const res = await POST(post({ messages: skillTurn(), skill: "morning-brief", skillTrigger: "manual" }));
    const reader = res.body!.getReader();
    await reader.read();
    await reader.cancel("connection dropped");
    release();
    await vi.waitFor(() => expect(trackPlaygroundRunEnded).toHaveBeenCalledTimes(1));
    expect(trackPlaygroundRunEnded.mock.calls[0]![2]).toMatchObject({ reason: "completed", viewer_left: true, steps: 2 });
  });
});

/* SCRUM-262: reasoning reaches the client. The runtime drops reasoning
 * chunks unless asked; the route asks, and forwards them as parts. What the
 * route stores about a run is behaviour only, so nothing here reaches the
 * usage table or an analytics event. */
describe("reasoning parts reach the client (SCRUM-262)", () => {
  it("asks the runtime for reasoning and forwards the deltas", async () => {
    handleChatStream.mockResolvedValue(chunkStream([
      { type: "start" },
      { type: "start-step" },
      { type: "reasoning-start", id: "r1" },
      { type: "reasoning-delta", id: "r1", delta: "weighing the two threads" },
      { type: "reasoning-end", id: "r1" },
      { type: "text-start", id: "t1" },
      { type: "text-delta", id: "t1", delta: "Two threads." },
      { type: "text-end", id: "t1" },
      { type: "finish-step" },
      { type: "finish", finishReason: "stop" } as UIMessageChunk,
    ]));
    const res = await POST(post({ messages: [{ id: "u1", role: "user", parts: [{ type: "text", text: "hi" }] }] }));
    expect(res.status).toBe(200);
    const body = await new Response(res.body).text();
    expect(body).toContain('"type":"reasoning-delta"');
    expect(body).toContain("weighing the two threads");
    const call = handleChatStream.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(call.sendReasoning).toBe(true);
  });
});

/* SCRUM-262: reasoning now travels to the client, and the refund gate must
 * not start counting it as an answer. A turn that thinks and then fails
 * before any text or tool output delivered nothing the user asked for. */
describe("the refund gate and reasoning (SCRUM-262)", () => {
  it("still refunds a turn that only reasoned before it died", async () => {
    handleChatStream.mockResolvedValue(
      failingStream([
        { type: "start" },
        { type: "start-step" },
        { type: "reasoning-start", id: "r0" },
        { type: "reasoning-delta", id: "r0", delta: "weighing the options" },
        { type: "reasoning-end", id: "r0" },
      ])
    );
    const chunks = await drain(await POST(post({ messages: USER_TURN })));
    expect(chunks.some((c) => c.type === "reasoning-delta")).toBe(true);
    expect(chunks.some((c) => c.type === "error")).toBe(true);
    expect(refundAgentRun).toHaveBeenCalledWith(expect.anything(), USER);
  });
});

describe("a posted conversation that is too large", () => {
  const turn = (text: string) => ({ id: "u", role: "user", parts: [{ type: "text", text }] });

  async function expectRefused(request: NextRequest) {
    const res = await POST(request);
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: "conversation_too_large" });
    expect(claimAgentRun).not.toHaveBeenCalled();
    expect(handleChatStream).not.toHaveBeenCalled();
  }

  it("refuses a body over the limit before a run is claimed", async () => {
    await expectRefused(post({ messages: [turn("x".repeat(MAX_CHAT_BODY_BYTES))] }));
  });

  it("counts bytes, not characters", async () => {
    await expectRefused(post({ messages: [turn("\u00e9".repeat(MAX_CHAT_BODY_BYTES / 2))] }));
  });

  it("stops reading at the limit when no length is declared", async () => {
    let sent = 0;
    const chunk = new Uint8Array(64 * 1024).fill(120);
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += chunk.byteLength;
        controller.enqueue(chunk);
        if (sent >= 4 * MAX_CHAT_BODY_BYTES) controller.close();
      },
    });
    const init = { method: "POST", body, duplex: "half" };
    await expectRefused(new NextRequest("http://localhost/api/playground/chat", init as never));
    expect(sent).toBeLessThan(MAX_CHAT_BODY_BYTES + 4 * chunk.byteLength);
  });

  it("refuses a history over the message limit, and takes one at it", async () => {
    await expectRefused(post({ messages: Array.from({ length: MAX_CHAT_MESSAGES + 1 }, () => turn("hi")) }));
    expect((await POST(post({ messages: Array.from({ length: MAX_CHAT_MESSAGES }, () => turn("hi")) }))).status).toBe(200);
  });

  it("takes a long conversation just under the byte limit", async () => {
    expect((await POST(post({ messages: [turn("x".repeat(MAX_CHAT_BODY_BYTES - 1_000))] }))).status).toBe(200);
  });

  it("still answers 400 to a body that is not JSON", async () => {
    const request = new NextRequest("http://localhost/api/playground/chat", { method: "POST", body: "{not json" });
    expect((await POST(request)).status).toBe(400);
  });
});

describe("a run that passes its time limit", () => {
  /** What the runtime sends when its signal fires (`run-timeout.test.ts`). */
  const timedOut = (before: UIMessageChunk[]) =>
    chunkStream([{ type: "start" }, { type: "start-step" }, ...before, { type: "abort" }, { type: "finish" }] as UIMessageChunk[]);
  const TOOL_RESULT = { type: "tool-output-available", toolCallId: "c1", output: {} } as UIMessageChunk;

  it("hands the runtime a signal set to the limit of its kind of run", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    await POST(post({ messages: USER_TURN }));
    expect(timeout).toHaveBeenLastCalledWith(CHAT_RUN_TIMEOUT_MS);
    expect(lastParams().abortSignal).toBe(timeout.mock.results.at(-1)!.value);

    const skill = readSkillFiles()[0]!;
    const parts = [{ type: "text", text: skillRunMessage(skill, runAccountsFrom([])) }];
    await POST(post({ messages: [{ id: "u1", role: "user", parts }], skill: skill.slug }));
    expect(timeout).toHaveBeenLastCalledWith(SKILL_RUN_TIMEOUT_MS);

    await POST(post({ messages: approvalTurn(USER) }));
    expect(lastParams().abortSignal).toBeInstanceOf(AbortSignal);
    timeout.mockRestore();
  });

  it("ends as failed with an error in the thread, not as completed", async () => {
    handleChatStream.mockResolvedValue(timedOut([{ type: "text-delta", id: "t", delta: "half" } as UIMessageChunk]));
    const res = await POST(post({ messages: USER_TURN }));
    const chunks = await drain(res);
    expect(chunks.filter((c) => c.type === "error")).toHaveLength(1);
    expect(chunks.some((c) => c.type === "abort")).toBe(false);
    expect(runStatus(res.headers.get(THREAD_ID_HEADER)!)?.state).toBe("failed");
    expect(trackPlaygroundRunEnded).toHaveBeenCalledTimes(1);
    expect(trackPlaygroundRunEnded.mock.calls[0]![2]).toMatchObject({ reason: "failed" });
    // Half an answer was delivered, so the run stays spent.
    expect(refundAgentRun).not.toHaveBeenCalled();
  });

  it("does not claim the step limit stopped it when the last thing was a tool result", async () => {
    handleChatStream.mockResolvedValue(timedOut([TOOL_RESULT]));
    const chunks = await drain(await POST(post({ messages: USER_TURN })));
    expect(chunks.some((c) => c.type === "data-run-stopped")).toBe(false);
    expect(chunks.some((c) => c.type === "error")).toBe(true);
  });

  it("gives the run back when nothing was delivered", async () => {
    handleChatStream.mockResolvedValue(timedOut([]));
    await drain(await POST(post({ messages: USER_TURN })));
    expect(refundAgentRun).toHaveBeenCalledTimes(1);
  });
});

/* The tools dispatch a gated call only for an approval this request
 * verified. The route is what verifies: it reads the answers in the posted
 * conversation, after the ownership gate, and puts the approved calls on the
 * request context. Nothing else in the body can add to them. */
describe("the approvals a request hands the tools", () => {
  const OWNER = "user-approving";
  const WRITE = "gws-mcp__docs_create";

  beforeEach(() => {
    resetRunRegistry();
    // A user of this block's own: the dashboard limiter counts requests per
    // user, and the rest of the file has spent most of the first user's.
    getSessionUserId.mockResolvedValue(OWNER);
    // Every request reads its own stream: a test here posts more than once.
    handleChatStream.mockImplementation(async () => chunkStream([{ type: "start" }, { type: "finish" }]));
  });

  /** One answered approval card, as the browser keeps it on the message. */
  function answered(runId: string, callId: string, approved: unknown = true) {
    return {
      type: `tool-${WRITE}`,
      toolCallId: callId,
      state: "approval-responded",
      input: { title: "draft" },
      approval: { id: `${runId}::${callId}`, approved },
    };
  }
  /** The conversation the browser posts once every card has an answer. */
  const answerTurn = (...parts: unknown[]) => [...USER_TURN, { id: "a1", role: "assistant", parts }];
  const approvedCalls = () =>
    (lastParams().requestContext as { get: (k: string) => unknown }).get(APPROVED_CALLS_KEY);
  const send = async (body: Record<string, unknown>) => drain(await POST(post(body)));

  it("a fresh turn hands none", async () => {
    await send({ messages: USER_TURN });
    expect(approvedCalls()).toEqual(new Set());
  });

  it("an answer hands the call the user approved, by the id its approval names", async () => {
    await send({ messages: answerTurn(answered(mintRunId(OWNER), "call-1")) });
    expect(approvedCalls()).toEqual(new Set(["call-1"]));
  });

  it("a denied answer approves nothing, and only an explicit yes approves", async () => {
    for (const approved of [false, "yes", "true", 1, null, [true]]) {
      await send({ messages: answerTurn(answered(mintRunId(OWNER), "call-1", approved)) });
      expect(approvedCalls(), String(approved)).toEqual(new Set());
    }
    // An answer that says neither yes nor no.
    const part = answered(mintRunId(OWNER), "call-1");
    await send({ messages: answerTurn({ ...part, approval: { id: part.approval.id } }) });
    expect(approvedCalls()).toEqual(new Set());
  });

  it("an answer on a part that names another call approves neither call: beside a real answer, and alone", async () => {
    const runId = mintRunId(OWNER);
    const misplaced = { ...answered(runId, "call-1"), toolCallId: "call-2" };
    await send({ messages: answerTurn(misplaced, answered(runId, "call-3")) });
    expect(approvedCalls()).toEqual(new Set(["call-3"]));

    // Alone it is no answer at all, so the request is a fresh turn: it is
    // counted, and it approves nothing.
    expect(claimAgentRun).not.toHaveBeenCalled();
    await send({ messages: answerTurn(misplaced) });
    expect(claimAgentRun).toHaveBeenCalledTimes(1);
    expect(approvedCalls()).toEqual(new Set());
  });

  it("two cards answered in one request: the approved call, and not the denied one", async () => {
    const runId = mintRunId(OWNER);
    await send({ messages: answerTurn(answered(runId, "call-1"), answered(runId, "call-2", false), answered(runId, "call-3")) });
    expect(approvedCalls()).toEqual(new Set(["call-1", "call-3"]));
  });

  it("nothing else in the body adds an approval", async () => {
    await send({
      messages: answerTurn(answered(mintRunId(OWNER), "call-1", false)),
      [APPROVED_CALLS_KEY]: ["call-1"],
      requestContext: { [APPROVED_CALLS_KEY]: ["call-1"] },
      approved: true,
    });
    expect(approvedCalls()).toEqual(new Set());
  });

  it("an answer for a run that is not the user's refuses the whole request, so it approves nothing", async () => {
    handleChatStream.mockClear();
    const response = await POST(
      post({ messages: answerTurn(answered(mintRunId(OWNER), "call-1"), answered(mintRunId("someone-else"), "call-2")) })
    );
    expect(response.status).toBe(403);
    expect(handleChatStream).not.toHaveBeenCalled();
  });

  it("an answer already handed to the runtime does not approve again", async () => {
    const first = answered(mintRunId(OWNER), "call-1");
    await send({ messages: answerTurn(first) });
    expect(approvedCalls()).toEqual(new Set(["call-1"]));

    // The same answer posted again approves nothing: the request is
    // answered here, and the runtime is handed nothing of it.
    handleChatStream.mockClear();
    const again = await POST(post({ messages: answerTurn(first) }));
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: NO_NEW_ANSWER_ERROR });
    expect(handleChatStream).not.toHaveBeenCalled();

    // Posted again beside a new answer, only the new one counts.
    await send({ messages: answerTurn(first, answered(mintRunId(OWNER), "call-2")) });
    expect(approvedCalls()).toEqual(new Set(["call-2"]));
  });

  it("an answer the runtime was never handed still counts the next time", async () => {
    const part = answered(mintRunId(OWNER), "call-1");
    handleChatStream.mockRejectedValueOnce(new Error("the runtime did not start"));
    expect((await POST(post({ messages: answerTurn(part) }))).status).toBe(500);

    await send({ messages: answerTurn(part) });
    expect(approvedCalls()).toEqual(new Set(["call-1"]));
  });

  it("an answer that names no call is not kept: the same approval on the right part still counts", async () => {
    const runId = mintRunId(OWNER);
    const misplaced = { ...answered(runId, "call-1"), toolCallId: "call-2" };
    await send({ messages: answerTurn(misplaced, answered(mintRunId(OWNER), "call-3")) });
    expect(approvedCalls()).toEqual(new Set(["call-3"]));
    expect(wasApprovalAnswered(`${runId}::call-1`)).toBe(false);

    await send({ messages: answerTurn(answered(runId, "call-1")) });
    expect(approvedCalls()).toEqual(new Set(["call-1"]));
    expect(wasApprovalAnswered(`${runId}::call-1`)).toBe(true);
  });

  it("an approval id longer than any this process issues refuses the whole request, as one that is not the user's does", async () => {
    const runId = mintRunId(OWNER);
    const callId = "c".repeat(MAX_APPROVAL_ID_LENGTH);
    const oversized = answered(runId, callId);
    expect(oversized.approval.id.length).toBeGreaterThan(MAX_APPROVAL_ID_LENGTH);
    handleChatStream.mockClear();

    const refused = await POST(post({ messages: answerTurn(answered(runId, "call-1"), oversized) }));
    const foreign = await POST(post({ messages: answerTurn(answered(mintRunId("someone-else"), "call-1")) }));

    expect(refused.status).toBe(403);
    expect(await refused.text()).toBe(await foreign.text());
    expect(handleChatStream).not.toHaveBeenCalled();
    // Nothing of the request was kept: not the long id, not the good one beside it.
    expect(wasApprovalAnswered(oversized.approval.id)).toBe(false);
    expect(wasApprovalAnswered(`${runId}::call-1`)).toBe(false);

    // An id at the limit is taken.
    const fits = answered(runId, "c".repeat(MAX_APPROVAL_ID_LENGTH - runId.length - 2));
    expect(fits.approval.id).toHaveLength(MAX_APPROVAL_ID_LENGTH);
    await send({ messages: answerTurn(fits) });
    expect(approvedCalls()).toEqual(new Set([fits.toolCallId]));
  });

  it("an answered card left in the history of a new turn approves nothing", async () => {
    const history = [...answerTurn(answered(mintRunId(OWNER), "call-1")), { id: "u2", role: "user", parts: [{ type: "text", text: "and now?" }] }];
    await send({ messages: history });
    expect(approvedCalls()).toEqual(new Set());
    // It was not handed to the runtime either, so it is not spent.
    await send({ messages: history.slice(0, 2) });
    expect(approvedCalls()).toEqual(new Set(["call-1"]));
  });

  it("a regenerate approves nothing", async () => {
    await send({ messages: answerTurn(answered(mintRunId(OWNER), "call-1")), trigger: "regenerate-message" });
    expect(approvedCalls()).toEqual(new Set());
    expect(declinedCalls()).toEqual(new Set());
  });

  /* The other half of the answers: the calls the user said no to. The tools
   * never dispatch one of those in this request, whatever else they decide. */
  const declinedCalls = () =>
    (lastParams().requestContext as { get: (k: string) => unknown }).get(DECLINED_CALLS_KEY);

  it("a fresh turn hands no declined call, and a yes declines nothing", async () => {
    await send({ messages: USER_TURN });
    expect(declinedCalls()).toEqual(new Set());
    await send({ messages: answerTurn(answered(mintRunId(OWNER), "call-1")) });
    expect(declinedCalls()).toEqual(new Set());
  });

  it("an answer hands the calls the user declined, beside the ones they approved", async () => {
    const runId = mintRunId(OWNER);
    await send({ messages: answerTurn(answered(runId, "call-1"), answered(runId, "call-2", false), answered(runId, "call-3", false)) });
    expect(approvedCalls()).toEqual(new Set(["call-1"]));
    expect(declinedCalls()).toEqual(new Set(["call-2", "call-3"]));
  });

  it("anything other than an explicit yes is a no", async () => {
    for (const approved of [false, "yes", "true", 1, null, [true]]) {
      await send({ messages: answerTurn(answered(mintRunId(OWNER), "call-1", approved)) });
      expect(declinedCalls(), String(approved)).toEqual(new Set(["call-1"]));
    }
  });

  it("an answer on a part that names another call declines neither call: beside a real answer, and alone", async () => {
    const runId = mintRunId(OWNER);
    const misplaced = { ...answered(runId, "call-1", false), toolCallId: "call-2" };
    await send({ messages: answerTurn(misplaced, answered(runId, "call-3")) });
    expect(declinedCalls()).toEqual(new Set());

    // Alone it is no answer at all, so the request is a fresh turn.
    await send({ messages: answerTurn(misplaced) });
    expect(declinedCalls()).toEqual(new Set());
  });

  it("a no stays a no: posted again with a later answer, the call is still declined", async () => {
    const no = answered(mintRunId(OWNER), "call-1", false);
    await send({ messages: answerTurn(no) });
    expect(declinedCalls()).toEqual(new Set(["call-1"]));
    await send({ messages: answerTurn(no, answered(mintRunId(OWNER), "call-2")) });
    expect(approvedCalls()).toEqual(new Set(["call-2"]));
    expect(declinedCalls()).toEqual(new Set(["call-1"]));
  });

  it("a declined card left in the history of a new turn declines nothing there: no call is resumed", async () => {
    const history = [...answerTurn(answered(mintRunId(OWNER), "call-1", false)), { id: "u2", role: "user", parts: [{ type: "text", text: "and now?" }] }];
    await send({ messages: history });
    expect(declinedCalls()).toEqual(new Set());
  });

  /* A step can hold several calls that each need a yes. The runtime asks
   * about them one after another and sends no result for the first until
   * the step is over, so the first card's answer comes back with the
   * second's. */
  describe("the answers a request hands the runtime", () => {
    const handedParts = () =>
      (lastParams().messages as Array<{ role: string; parts: Array<{ toolCallId?: string; state?: string }> }>)
        .filter((message) => message.role === "assistant")
        .flatMap((message) => message.parts.map((part) => [part.toolCallId, part.state]));

    it("one already handed on is not handed on again beside a new one", async () => {
      const runId = mintRunId(OWNER);
      const first = answerTurn(answered(runId, "call-1"));
      await send({ messages: first });
      expect(lastParams().messages).toEqual(first);

      const both = answerTurn(answered(runId, "call-1"), answered(runId, "call-2"));
      await send({ messages: both });
      expect(handedParts()).toEqual([
        ["call-1", "input-available"],
        ["call-2", "approval-responded"],
      ]);
      expect(approvedCalls()).toEqual(new Set(["call-2"]));
    });

    it("a declined one is taken out the same way", async () => {
      const runId = mintRunId(OWNER);
      await send({ messages: answerTurn(answered(runId, "call-1", false)) });
      await send({ messages: answerTurn(answered(runId, "call-1", false), answered(runId, "call-2")) });
      expect(handedParts()).toEqual([
        ["call-1", "input-available"],
        ["call-2", "approval-responded"],
      ]);
    });

    it("when every answer was handed on before, the runtime is handed nothing: the request is answered here, and it is not a new turn", async () => {
      const runId = mintRunId(OWNER);
      const both = answerTurn(answered(runId, "call-1"), answered(runId, "call-2", false));
      const first = await POST(post({ messages: both, id: "conv-again" }));
      await drain(first);
      const thread = first.headers.get(THREAD_ID_HEADER)!;
      const onRecord = runStatus(thread);
      for (const watched of [handleChatStream, claimAgentRun, trackPlaygroundMessage, trackPlaygroundConfirm, trackAgentRun, trackPlaygroundRunEnded]) watched.mockClear();

      const again = await POST(post({ messages: both, id: "conv-again" }));
      expect(again.status).toBe(409);
      expect(await again.json()).toEqual({ error: NO_NEW_ANSWER_ERROR });
      // Nothing of the request reached the runtime.
      expect(handleChatStream).not.toHaveBeenCalled();
      // Not a fresh turn: no run is claimed, started, named, or put on record.
      expect(claimAgentRun).not.toHaveBeenCalled();
      expect(trackPlaygroundMessage).not.toHaveBeenCalled();
      expect(trackAgentRun).not.toHaveBeenCalled();
      expect(again.headers.get(RUN_ID_HEADER)).toBeNull();
      expect(runStatus(thread)).toEqual(onRecord);
      // Nobody answered anything, and no run ended.
      expect(trackPlaygroundConfirm).not.toHaveBeenCalled();
      expect(trackPlaygroundRunEnded).not.toHaveBeenCalled();
      // The answers are on record as they were.
      expect(wasApprovalAnswered(`${runId}::call-1`)).toBe(true);
      expect(wasApprovalAnswered(`${runId}::call-2`)).toBe(true);
    });

    it("an answer on a part that is no tool call's own, beside answers handed on before, changes nothing: still answered here", async () => {
      const runId = mintRunId(OWNER);
      const both = [answered(runId, "call-1"), answered(runId, "call-2")];
      await send({ messages: answerTurn(...both) });
      handleChatStream.mockClear();
      claimAgentRun.mockClear();

      // An answer the runtime acts on none of is no answer for a request to take.
      const notActedOn = { ...answered(runId, "call-3"), type: "text", text: "sure" };
      const again = await POST(post({ messages: answerTurn(...both, notActedOn) }));
      expect(again.status).toBe(409);
      expect(handleChatStream).not.toHaveBeenCalled();
      expect(claimAgentRun).not.toHaveBeenCalled();
    });

    it("answers handed on before, left in the history of a new message, are no answer leg: the turn goes on", async () => {
      const runId = mintRunId(OWNER);
      const both = answerTurn(answered(runId, "call-1"), answered(runId, "call-2"));
      await send({ messages: both });
      claimAgentRun.mockClear();

      const response = await POST(post({ messages: [...both, { id: "u2", role: "user", parts: [{ type: "text", text: "and now?" }] }] }));
      await drain(response);
      expect(response.status).toBe(200);
      expect(claimAgentRun).toHaveBeenCalledTimes(1);
      expect(approvedCalls()).toEqual(new Set());
    });

    it("an approval that is not the user's beside answers handed on before is answered as it always was", async () => {
      const runId = mintRunId(OWNER);
      const mine = answered(runId, "call-1");
      await send({ messages: answerTurn(mine) });
      const response = await POST(post({ messages: answerTurn(mine, { ...answered(mintRunId("someone-else"), "call-2"), type: "text", text: "sure" }) }));
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: "approval_not_found" });
    });

    it("nothing else about the request changes: the same run, the same count, the same thread", async () => {
      const runId = mintRunId(OWNER);
      await send({ messages: answerTurn(answered(runId, "call-1")), id: "conv-step" });
      const thread = lastParams().memory;
      claimAgentRun.mockClear();
      await send({ messages: answerTurn(answered(runId, "call-1"), answered(runId, "call-2")), id: "conv-step" });
      expect(claimAgentRun).not.toHaveBeenCalled();
      expect(lastParams().runId).toBeUndefined();
      expect(lastParams().memory).toEqual(thread);
    });
  });

  /* The event that says what the person answered. An answered card can stay
   * on the page and come back beside later answers, and it was counted by
   * the request that took it. */
  describe("the event for the answers a request takes", () => {
    // A user of this block's own, for the limiter.
    const REPORTER = "user-reporting";
    /** The answer events sent since the last look: what was said, and of how many cards. */
    const reported = () => {
      const events = trackPlaygroundConfirm.mock.calls.map((call) => [call[1], call[2], call[3]]);
      trackPlaygroundConfirm.mockClear();
      return events;
    };
    beforeEach(() => {
      getSessionUserId.mockResolvedValue(REPORTER);
      trackPlaygroundConfirm.mockClear();
    });

    it("one card: approved, or declined, of one", async () => {
      await send({ messages: answerTurn(answered(mintRunId(REPORTER), "call-1")) });
      expect(reported()).toEqual([[REPORTER, "approved", 1]]);
      await send({ messages: answerTurn(answered(mintRunId(REPORTER), "call-2", false)) });
      expect(reported()).toEqual([[REPORTER, "denied", 1]]);
    });

    it("two cards of one step, approved and then declined: one approval, then one decline", async () => {
      const runId = mintRunId(REPORTER);
      await send({ messages: answerTurn(answered(runId, "call-1")) });
      expect(reported()).toEqual([[REPORTER, "approved", 1]]);
      // The first card is still answered on the page and is posted again.
      await send({ messages: answerTurn(answered(runId, "call-1"), answered(runId, "call-2", false)) });
      expect(reported()).toEqual([[REPORTER, "denied", 1]]);
    });

    it("three cards, answered one after another: each request reports the one it takes", async () => {
      const runId = mintRunId(REPORTER);
      const first = answered(runId, "call-1", false);
      const second = answered(runId, "call-2");
      await send({ messages: answerTurn(first) });
      await send({ messages: answerTurn(first, second) });
      await send({ messages: answerTurn(first, second, answered(runId, "call-3")) });
      expect(reported()).toEqual([
        [REPORTER, "denied", 1],
        [REPORTER, "approved", 1],
        [REPORTER, "approved", 1],
      ]);
    });

    it("several answers taken by one request: the approvals and the declines are counted apart", async () => {
      const runId = mintRunId(REPORTER);
      await send({ messages: answerTurn(answered(runId, "call-1"), answered(runId, "call-2", false), answered(runId, "call-3")) });
      expect(reported()).toEqual([
        [REPORTER, "approved", 2],
        [REPORTER, "denied", 1],
      ]);
    });

    it("an answer another request holds is not counted by a request that carries it too", async () => {
      const runId = mintRunId(REPORTER);
      const [held, fresh] = [answered(runId, "call-1"), answered(runId, "call-2", false)];
      const holder = takeApproval(held.approval.id, REPORTER).take!;
      await send({ messages: answerTurn(held, fresh) });
      expect(reported()).toEqual([[REPORTER, "denied", 1]]);
      holder.giveBack();
    });

    it("a request whose answers were all taken before reports nothing", async () => {
      const runId = mintRunId(REPORTER);
      const both = answerTurn(answered(runId, "call-1"), answered(runId, "call-2", false));
      await send({ messages: both });
      reported();
      expect((await POST(post({ messages: both }))).status).toBe(409);
      expect(reported()).toEqual([]);
    });
  });

  /* The run an answer leg belongs to: where its usage is written, and the
   * run the page's Stop names. */
  describe("the run an answer leg is counted against", () => {
    // A user of this block's own, for the limiter.
    const ANSWERER = "user-answering-runs";
    beforeEach(() => {
      getSessionUserId.mockResolvedValue(ANSWERER);
    });
    const runOf = async (messages: unknown[]) => {
      const response = await POST(post({ messages }));
      await drain(response);
      return {
        context: (lastParams().requestContext as { get: (k: string) => unknown }).get(RUN_ID_CONTEXT_KEY),
        header: response.headers.get(RUN_ID_HEADER),
      };
    };
    const laterTurn = (...parts: unknown[]) => [
      { id: "u2", role: "user", parts: [{ type: "text", text: "and now?" }] },
      { id: "a2", role: "assistant", parts },
    ];

    it("is the run the taken answer names, not the run of an older answer that sits first", async () => {
      const older = mintRunId(ANSWERER);
      const newer = mintRunId(ANSWERER);
      const old = answered(older, "call-1");
      expect(await runOf(answerTurn(old))).toEqual({ context: older, header: older });

      // The old card is still answered on its earlier message, and a new
      // run in the same conversation stops for a card of its own.
      const both = [...answerTurn(old), ...laterTurn(answered(newer, "call-2"))];
      expect(await runOf(both)).toEqual({ context: newer, header: newer });
    });

    it("is the first taken answer's run when the request takes several", async () => {
      const first = mintRunId(ANSWERER);
      const second = mintRunId(ANSWERER);
      expect(await runOf(answerTurn(answered(first, "call-1"), answered(second, "call-2")))).toEqual({ context: first, header: first });
    });

    it("is not the run of an answer another request holds, though it sits first", async () => {
      const older = mintRunId(ANSWERER);
      const newer = mintRunId(ANSWERER);
      const elsewhere = answered(older, "call-1");
      const holder = takeApproval(elsewhere.approval.id, ANSWERER).take!;
      expect(await runOf(answerTurn(elsewhere, answered(newer, "call-2")))).toEqual({ context: newer, header: newer });
      holder.giveBack();
    });
  });

  /* A user has at most so many requests that answer a card in flight at
   * once. An answer claims no run, so this is the bound it has. */
  describe("the answer requests one user has in flight", () => {
    // A user of this block's own, for the limiter.
    const BUSY = "user-answers-in-flight";
    /** Each response the runtime has open, ended by calling its entry. */
    let open: Array<() => void>;
    beforeEach(() => {
      getSessionUserId.mockResolvedValue(BUSY);
      open = [];
      handleChatStream.mockImplementation(
        async () =>
          new ReadableStream({
            start(controller) {
              controller.enqueue({ type: "start" });
              open.push(() => {
                controller.enqueue({ type: "finish" });
                controller.close();
              });
            },
          })
      );
    });
    const answer = (call: string) => POST(post({ messages: answerTurn(answered(mintRunId(BUSY), call)) }));
    const endOne = async (response: Response) => {
      open.shift()!();
      await drain(response);
    };
    /** As many answer requests as one user may have in flight, each open. */
    const fillPlaces = async (label: string) => {
      const inFlight = [];
      for (let i = 0; i < MAX_ANSWER_REQUESTS_IN_FLIGHT; i++) inFlight.push(await answer(`${label}-${i}`));
      expect(inFlight.map((response) => response.status)).toEqual(inFlight.map(() => 200));
      return inFlight;
    };

    it("one more than the bound is refused at once: nothing of it is taken, counted, or handed on, and the same answer is taken once a place is free", async () => {
      const inFlight = await fillPlaces("call");
      handleChatStream.mockClear();
      trackPlaygroundConfirm.mockClear();

      const extra = answered(mintRunId(BUSY), "call-extra");
      const refused = await POST(post({ messages: answerTurn(extra) }));
      expect(refused.status).toBe(429);
      expect(await refused.json()).toEqual({ error: TOO_MANY_ANSWER_REQUESTS_ERROR });
      expect(handleChatStream).not.toHaveBeenCalled();
      expect(trackPlaygroundConfirm).not.toHaveBeenCalled();
      expect(claimAgentRun).not.toHaveBeenCalled();
      expect(refused.headers.get(RUN_ID_HEADER)).toBeNull();
      // Neither on record nor held: the answer is free.
      expect(wasApprovalAnswered(extra.approval.id)).toBe(false);

      // One response ends, and the same answer is taken, and approves its call.
      await endOne(inFlight[0]!);
      const taken = await POST(post({ messages: answerTurn(extra) }));
      expect(taken.status).toBe(200);
      expect(approvedCalls()).toEqual(new Set(["call-extra"]));
    });

    it("a place is given up however the response ends: read to its end, left by its reader, or never started", async () => {
      /** Whether the user has a place free, asked without keeping one. */
      const placeFree = () => {
        const place = answerRequestStarted(BUSY);
        place?.();
        return place !== null;
      };
      const [first, second, ...others] = await fillPlaces("call");
      expect(placeFree()).toBe(false);
      // Read to its end.
      await endOne(first!);
      expect(placeFree()).toBe(true);
      const next = await answer("call-next");
      expect(next.status).toBe(200);

      // Left by its reader before its end: the place is held until the
      // runtime's stream has been read to its end.
      await second!.body!.cancel();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(placeFree()).toBe(false);
      open.shift()!();
      await vi.waitFor(() => expect(placeFree()).toBe(true));

      // The runtime never handed back a response.
      handleChatStream.mockRejectedValueOnce(new Error("the runtime did not start"));
      expect((await answer("call-never-started")).status).toBe(500);
      expect(placeFree()).toBe(true);

      // Every response still open ends, and every place is free again.
      for (const response of [...others, next]) await endOne(response);
      await fillPlaces("again");
    });

    it("a request the runtime took, whose response then cannot be made, gives its place up, and its answer goes on record", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      // One more such request than a user has places: each is answered for
      // what it is, never for a place.
      for (let i = 0; i < MAX_ANSWER_REQUESTS_IN_FLIGHT + 1; i++) {
        // The runtime hands back a stream that cannot be read.
        const unreadable = new ReadableStream({ start: (controller) => controller.close() });
        unreadable.getReader();
        handleChatStream.mockResolvedValueOnce(unreadable);
        const card = answered(mintRunId(BUSY), `call-unreadable-${i}`);
        const response = await POST(post({ messages: answerTurn(card) }));
        expect(response.status, String(i)).toBe(500);
        // The runtime was handed the answer, so it counts once: on record,
        // held by nothing.
        expect(takeApproval(card.approval.id, BUSY), String(i)).toEqual({ take: null, why: "on-record" });
      }
      error.mockRestore();
      // Every place is free.
      await fillPlaces("call");
    });

    it("a request with no answer left to take takes no place, and is answered the same whether or not a place is free", async () => {
      const stale = answerTurn(answered(mintRunId(BUSY), "call-stale"));
      await endOne(await POST(post({ messages: stale })));

      // With every place free: answered here, as often as it is posted.
      for (let i = 0; i < MAX_ANSWER_REQUESTS_IN_FLIGHT + 1; i++) {
        const again = await POST(post({ messages: stale }));
        expect(again.status, String(i)).toBe(409);
      }
      // None of those took a place: as many answers as the bound still go on.
      await fillPlaces("call");

      // With every place taken, it is answered as it was, not as one too many.
      const whileFull = await POST(post({ messages: stale }));
      expect(whileFull.status).toBe(409);
      expect(await whileFull.json()).toEqual({ error: NO_NEW_ANSWER_ERROR });
    });

    it("a request given no take gives its place up", async () => {
      // The user's own requests hold as many answers as a user may.
      const own = Array.from({ length: MAX_APPROVAL_ANSWERS }, (_, i) => takeApproval(`own::call-${i}`, BUSY).take!);
      const fresh = answerTurn(answered(mintRunId(BUSY), "call-fresh"));
      for (let i = 0; i < MAX_ANSWER_REQUESTS_IN_FLIGHT + 1; i++) {
        // Refused for want of room to hold its answer, never for a place.
        expect(await (await POST(post({ messages: fresh }))).json(), String(i)).toEqual({ error: APPROVAL_ROOM_FULL_ERROR });
      }
      // Every place is still free.
      for (const take of own) take.giveBack();
      await fillPlaces("call");
    });

    it("the bound is each user's own, and a new message is not an answer request", async () => {
      await fillPlaces("call");
      // A new message from the same person goes on.
      expect((await POST(post({ messages: USER_TURN }))).status).toBe(200);
      // And so does another person's answer.
      getSessionUserId.mockResolvedValue("user-answers-in-flight-too");
      expect((await POST(post({ messages: answerTurn(answered(mintRunId("user-answers-in-flight-too"), "call-1")) }))).status).toBe(200);
    });
  });

  /* A request that takes no answer because there was no room to hold one is
   * not a request whose answers were taken before. It is told to try again,
   * and its answers stay free. */
  describe("a request refused for want of room", () => {
    // A user of this block's own, for the limiter.
    const CROWDED = "user-no-room";
    let warn: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      getSessionUserId.mockResolvedValue(CROWDED);
      warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      for (const watched of [handleChatStream, trackPlaygroundConfirm, claimAgentRun]) watched.mockClear();
    });
    afterEach(() => {
      warn.mockRestore();
    });
    const roomLines = () => warn.mock.calls.map((args: unknown[]) => String(args[0])).filter((line: string) => line.includes("no room"));
    /** As many holds of the user's own as a user may have, less `spare`. */
    const ownHolds = (spare = 0) =>
      Array.from({ length: MAX_APPROVAL_ANSWERS - spare }, (_, i) => takeApproval(`own::call-${i}`, CROWDED).take!);
    /** Whether the user's places in flight are all free, asked without keeping one. */
    const everyPlaceFree = () => {
      const places = Array.from({ length: MAX_ANSWER_REQUESTS_IN_FLIGHT }, () => answerRequestStarted(CROWDED));
      for (const place of places) place?.();
      return places.every((place) => place !== null);
    };
    async function expectNoRoom(messages: unknown[]) {
      const response = await POST(post({ messages }));
      expect(response.status).toBe(429);
      expect(await response.json()).toEqual({ error: APPROVAL_ROOM_FULL_ERROR });
      expect(response.headers.get(RUN_ID_HEADER)).toBeNull();
      expect(handleChatStream).not.toHaveBeenCalled();
      expect(trackPlaygroundConfirm).not.toHaveBeenCalled();
      expect(claimAgentRun).not.toHaveBeenCalled();
      expect(everyPlaceFree()).toBe(true);
    }

    it("a user at their bound: the request is told to try again, its answer stays free, and it is taken once a hold has ended", async () => {
      const own = ownHolds();
      const card = answered(mintRunId(CROWDED), "call-1");
      await expectNoRoom(answerTurn(card));
      expect(wasApprovalAnswered(card.approval.id)).toBe(false);
      // One line, with the reason and the counts, and no id.
      expect(roomLines()).toEqual(["[playground] no room to take an approval answer: 1 of 1 refused at the user's bound, 0 at the bound over every user"]);

      own[0]!.giveBack();
      await send({ messages: answerTurn(card) });
      expect(approvedCalls()).toEqual(new Set(["call-1"]));
    });

    it("the room over every user full: the same answer, and the line says which bound", async () => {
      const elsewhere = Array.from(
        { length: MAX_HELD_ANSWERS },
        (_, i) => takeApproval(`elsewhere::call-${i}`, `user-elsewhere-${Math.floor(i / MAX_APPROVAL_ANSWERS)}`).take!
      );
      const runId = mintRunId(CROWDED);
      const [first, second] = [answered(runId, "call-1"), answered(runId, "call-2", false)];
      await expectNoRoom(answerTurn(first, second));
      expect(wasApprovalAnswered(first.approval.id)).toBe(false);
      expect(wasApprovalAnswered(second.approval.id)).toBe(false);
      expect(roomLines()).toEqual(["[playground] no room to take an approval answer: 0 of 2 refused at the user's bound, 2 at the bound over every user"]);

      for (const take of elsewhere.slice(0, 2)) take.giveBack();
      await send({ messages: answerTurn(first, second) });
      expect(approvedCalls()).toEqual(new Set(["call-1"]));
    });

    it("some taken and some refused for room: the request goes on with what it took, and the rest stay free", async () => {
      ownHolds(1);
      const runId = mintRunId(CROWDED);
      const [first, second] = [answered(runId, "call-1"), answered(runId, "call-2")];
      const response = await POST(post({ messages: answerTurn(first, second) }));
      await drain(response);

      expect(response.status).toBe(200);
      expect(approvedCalls()).toEqual(new Set(["call-1"]));
      expect(wasApprovalAnswered(first.approval.id)).toBe(true);
      expect(wasApprovalAnswered(second.approval.id)).toBe(false);
      expect(roomLines()).toEqual([]);
    });

    it("answers taken before are still answered as taken before, with or without room", async () => {
      const turn = answerTurn(answered(mintRunId(CROWDED), "call-1"));
      await send({ messages: turn });
      handleChatStream.mockClear();
      ownHolds();

      const again = await POST(post({ messages: turn }));
      expect(again.status).toBe(409);
      expect(await again.json()).toEqual({ error: NO_NEW_ANSWER_ERROR });
      expect(handleChatStream).not.toHaveBeenCalled();
      expect(roomLines()).toEqual([]);
    });

    it("an answer taken before beside one refused for room: nothing is taken, and the request is told to try again", async () => {
      const runId = mintRunId(CROWDED);
      const [old, fresh] = [answered(runId, "call-1"), answered(runId, "call-2")];
      await send({ messages: answerTurn(old) });
      for (const watched of [handleChatStream, trackPlaygroundConfirm]) watched.mockClear();
      ownHolds();

      await expectNoRoom(answerTurn(old, fresh));
      expect(wasApprovalAnswered(fresh.approval.id)).toBe(false);
      expect(roomLines()).toEqual(["[playground] no room to take an approval answer: 1 of 2 refused at the user's bound, 0 at the bound over every user"]);
    });
  });

  /* An approval answer is taken by the first request that carries it. The
   * request holds it, and keeps it once the runtime was handed the request
   * and the response has ended, and gives it back when the runtime never
   * was. */
  describe("an answer carried by several requests at once", () => {
    type Context = { get: (key: string) => unknown };
    /** What the route handed the runtime on its nth call. */
    const handed = (call: number) => (handleChatStream.mock.calls[call]![0] as { params: { requestContext: Context } }).params;
    const approvedIn = (call: number) => handed(call).requestContext.get(APPROVED_CALLS_KEY) as Set<string>;
    const declinedIn = (call: number) => handed(call).requestContext.get(DECLINED_CALLS_KEY) as Set<string>;
    /** Posts each conversation at the same moment, and reads every response. */
    const together = async (...turns: unknown[][]) => {
      handleChatStream.mockClear();
      const responses = await Promise.all(turns.map((messages) => POST(post({ messages }))));
      await Promise.all(responses.map((response) => drain(response)));
      return responses.map((response) => response.status);
    };
    /** Makes the next hand-on wait, to be ended by the test either way. */
    const heldHandOn = () => {
      let succeed!: () => void;
      let fail!: () => void;
      handleChatStream.mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            succeed = () => resolve(chunkStream([{ type: "start" }, { type: "finish" }]));
            fail = () => reject(new Error("the runtime did not start"));
          })
      );
      return { succeed: () => succeed(), fail: () => fail() };
    };
    /** Posts a conversation and waits until the route has reached the runtime
     * with it. Hands back the response still to come. */
    const reachRuntime = async (messages: unknown[]) => {
      const before = handleChatStream.mock.calls.length;
      const response = POST(post({ messages }));
      await vi.waitFor(() => expect(handleChatStream.mock.calls.length).toBe(before + 1));
      return { response };
    };

    /** The status a request carrying only answers taken before is answered with. */
    const statusOf = async (messages: unknown[]) => (await POST(post({ messages }))).status;

    it("an approval carried by two requests at once approves one call", async () => {
      const turn = answerTurn(answered(mintRunId(OWNER), "call-1"));
      // One request takes the answer and is handed to the runtime. The other
      // is answered by the route, and the runtime is handed nothing of it.
      expect((await together(turn, turn)).sort()).toEqual([200, 409]);
      expect(handleChatStream).toHaveBeenCalledTimes(1);
      expect(approvedIn(0)).toEqual(new Set(["call-1"]));
      // And it is spent: carried again, it approves nothing.
      expect(await statusOf(turn)).toBe(409);
      expect(handleChatStream).toHaveBeenCalledTimes(1);
    });

    it("carried by three, it approves one call", async () => {
      const turn = answerTurn(answered(mintRunId(OWNER), "call-1"));
      expect((await together(turn, turn, turn)).sort()).toEqual([200, 409, 409]);
      expect(handleChatStream).toHaveBeenCalledTimes(1);
      expect(approvedIn(0)).toEqual(new Set(["call-1"]));
    });

    it("requests that share some answers: each answer approves its call in one of them", async () => {
      const runId = mintRunId(OWNER);
      const [a, b, c] = [answered(runId, "call-a"), answered(runId, "call-b"), answered(runId, "call-c")];
      expect(await together(answerTurn(a, b), answerTurn(b, c))).toEqual([200, 200]);
      const approved = [...approvedIn(0), ...approvedIn(1)].sort();
      expect(approved).toEqual(["call-a", "call-b", "call-c"]);
      expect(approvedIn(0).has("call-a")).toBe(true);
      expect(approvedIn(1).has("call-c")).toBe(true);
    });

    it("a no is taken the same way: carried by two requests, one declines the call and the answer is spent", async () => {
      const no = answered(mintRunId(OWNER), "call-1", false);
      expect((await together(answerTurn(no), answerTurn(no))).sort()).toEqual([200, 409]);
      expect(handleChatStream).toHaveBeenCalledTimes(1);
      expect(approvedIn(0)).toEqual(new Set());
      expect(declinedIn(0)).toEqual(new Set(["call-1"]));
      expect(wasApprovalAnswered(no.approval.id)).toBe(true);
    });

    it("while one request holds an answer, another carrying it is answered by the route; kept by the first, it stays spent", async () => {
      const turn = answerTurn(answered(mintRunId(OWNER), "call-1"));
      handleChatStream.mockClear();
      const handOn = heldHandOn();
      const first = await reachRuntime(turn);
      expect(approvedIn(0)).toEqual(new Set(["call-1"]));

      expect(await statusOf(turn)).toBe(409);

      handOn.succeed();
      await drain(await first.response);
      expect(await statusOf(turn)).toBe(409);
      expect(handleChatStream).toHaveBeenCalledTimes(1);
    });

    it("a request the runtime never takes gives its answers back, though another carried them meanwhile: they count the next time", async () => {
      const card = answered(mintRunId(OWNER), "call-1");
      const turn = answerTurn(card);
      handleChatStream.mockClear();
      const handOn = heldHandOn();
      const first = await reachRuntime(turn);
      // A second request carries the same answer while the first holds it.
      expect(await statusOf(turn)).toBe(409);

      handOn.fail();
      expect((await first.response).status).toBe(500);
      expect(wasApprovalAnswered(card.approval.id)).toBe(false);
      await send({ messages: turn });
      expect(approvedCalls()).toEqual(new Set(["call-1"]));
    });

    it("an error thrown on the way to the runtime gives the answers back", async () => {
      const turn = answerTurn(answered(mintRunId(OWNER), "call-1"));
      handleChatStream.mockImplementationOnce(() => {
        throw new Error("thrown before anything was handed on");
      });
      expect((await POST(post({ messages: turn }))).status).toBe(500);
      await send({ messages: turn });
      expect(approvedCalls()).toEqual(new Set(["call-1"]));
    });

    it("a request that fails gives back only what it took: an answer another request holds stays held", async () => {
      const runId = mintRunId(OWNER);
      const [a, b] = [answered(runId, "call-a"), answered(runId, "call-b")];
      handleChatStream.mockClear();
      const handOn = heldHandOn();
      const first = await reachRuntime(answerTurn(a));

      // A second request carries both, takes only the second answer, and fails.
      handleChatStream.mockRejectedValueOnce(new Error("the runtime did not start"));
      expect((await POST(post({ messages: answerTurn(a, b) }))).status).toBe(500);
      expect(approvedIn(1)).toEqual(new Set(["call-b"]));

      // The second answer is free again, and the first is still the first request's.
      await send({ messages: answerTurn(a, b) });
      expect(approvedCalls()).toEqual(new Set(["call-b"]));
      handOn.succeed();
      await drain(await first.response);
      expect(await statusOf(answerTurn(a))).toBe(409);
    });

    it("an answer another request holds is left to that request: given back by it, it is not on record, and the next request to carry it approves its call once", async () => {
      const runId = mintRunId(OWNER);
      const [x, y] = [answered(runId, "call-x"), answered(runId, "call-y")];
      handleChatStream.mockClear();
      const holder = heldHandOn();
      const first = await reachRuntime(answerTurn(x));
      // A second request carries the held answer beside a new one, takes the
      // new one, and is on its way to the runtime.
      const other = heldHandOn();
      const second = await reachRuntime(answerTurn(x, y));
      expect(approvedIn(1)).toEqual(new Set(["call-y"]));

      // The holder never reaches the runtime and gives its answer back. The
      // second request then goes on.
      holder.fail();
      expect((await first.response).status).toBe(500);
      other.succeed();
      await drain(await second.response);

      expect(wasApprovalAnswered(x.approval.id)).toBe(false);
      expect(wasApprovalAnswered(y.approval.id)).toBe(true);
      await send({ messages: answerTurn(x) });
      expect(approvedCalls()).toEqual(new Set(["call-x"]));
      expect(await statusOf(answerTurn(x))).toBe(409);
    });

    it("an answer given no take for want of room is left free: it is not on record, and the next request to carry it approves its call once", async () => {
      const runId = mintRunId(OWNER);
      const [first, second] = [answered(runId, "call-1"), answered(runId, "call-2")];
      // Takes held by other users leave room for one more.
      const elsewhere = Array.from(
        { length: MAX_HELD_ANSWERS - 1 },
        (_, i) => takeApproval(`elsewhere::call-${i}`, `user-elsewhere-${Math.floor(i / MAX_APPROVAL_ANSWERS)}`).take!
      );
      expect(elsewhere.every((take) => take !== null)).toBe(true);
      handleChatStream.mockClear();
      await send({ messages: answerTurn(first, second) });
      expect(approvedIn(0)).toEqual(new Set(["call-1"]));
      expect(wasApprovalAnswered(first.approval.id)).toBe(true);
      expect(wasApprovalAnswered(second.approval.id)).toBe(false);

      for (const take of elsewhere) take.giveBack();
      await send({ messages: answerTurn(first, second) });
      expect(approvedCalls()).toEqual(new Set(["call-2"]));
      expect(await statusOf(answerTurn(first, second))).toBe(409);
    });

    it("a user holding as many answers as a user may is given no more: the request takes nothing and its answer stays free, while another user's request goes on", async () => {
      const mine = answered(mintRunId(OWNER), "call-1");
      // The user's own requests hold as many answers as a user may.
      const own = Array.from({ length: MAX_APPROVAL_ANSWERS }, (_, i) => takeApproval(`own::call-${i}`, OWNER).take!);
      expect(own.every((take) => take !== null)).toBe(true);
      handleChatStream.mockClear();
      const refused = await POST(post({ messages: answerTurn(mine) }));
      expect(refused.status).toBe(429);
      expect(await refused.json()).toEqual({ error: APPROVAL_ROOM_FULL_ERROR });
      expect(handleChatStream).not.toHaveBeenCalled();
      expect(wasApprovalAnswered(mine.approval.id)).toBe(false);

      // Another user is given theirs.
      getSessionUserId.mockResolvedValue("user-beside");
      await send({ messages: answerTurn(answered(mintRunId("user-beside"), "call-9")) });
      expect(approvedCalls()).toEqual(new Set(["call-9"]));

      // With a place free again, the user's answer is taken and approves its call.
      getSessionUserId.mockResolvedValue(OWNER);
      own[0]!.giveBack();
      await send({ messages: answerTurn(mine) });
      expect(approvedCalls()).toEqual(new Set(["call-1"]));
    });

    it("a request that takes no answer reports no decision, whichever way it took none; one that takes an answer reports the answers it took", async () => {
      const runId = mintRunId(OWNER);
      const [yes, no] = [answered(runId, "call-1"), answered(runId, "call-2", false)];
      await send({ messages: answerTurn(yes, no) });
      expect(trackPlaygroundConfirm.mock.calls).toEqual([
        [expect.anything(), OWNER, "approved", 1],
        [expect.anything(), OWNER, "denied", 1],
      ]);
      trackPlaygroundConfirm.mockClear();

      // Every answer it carries is on record.
      expect(await statusOf(answerTurn(yes, no))).toBe(409);
      expect(trackPlaygroundConfirm).not.toHaveBeenCalled();

      // Its answer is new, and the user is given no take.
      const own = Array.from({ length: MAX_APPROVAL_ANSWERS }, (_, i) => takeApproval(`own::call-${i}`, OWNER).take!);
      const fresh = answered(runId, "call-3", false);
      expect(await statusOf(answerTurn(fresh))).toBe(429);
      expect(await statusOf(answerTurn(yes, no, fresh))).toBe(429);
      expect(trackPlaygroundConfirm).not.toHaveBeenCalled();

      // Given a take, a request reports the answer it took, and not the ones
      // it carries that an earlier request took.
      own[0]!.giveBack();
      await send({ messages: answerTurn(yes, no, fresh) });
      expect(trackPlaygroundConfirm.mock.calls).toEqual([[expect.anything(), OWNER, "denied", 1]]);
      trackPlaygroundConfirm.mockClear();
      await send({ messages: answerTurn(answered(runId, "call-4", false)) });
      expect(trackPlaygroundConfirm.mock.calls).toEqual([[expect.anything(), OWNER, "denied", 1]]);
    });

    it("a report that throws is a failure on the way to the runtime: the runtime is handed nothing, and the answers are given back", async () => {
      const turn = answerTurn(answered(mintRunId(OWNER), "call-1"));
      handleChatStream.mockClear();
      trackPlaygroundConfirm.mockImplementationOnce(() => {
        throw new Error("the report failed");
      });
      expect((await POST(post({ messages: turn }))).status).toBe(500);
      expect(handleChatStream).not.toHaveBeenCalled();

      await send({ messages: turn });
      expect(approvedCalls()).toEqual(new Set(["call-1"]));
    });

    it("the caller leaving before the runtime is reached changes nothing: the request is handed on, and the answer is kept", async () => {
      const turn = answerTurn(answered(mintRunId(OWNER), "call-1"));
      const controller = new AbortController();
      controller.abort();
      handleChatStream.mockClear();
      const response = await POST(post({ messages: turn }, { signal: controller.signal }));
      await drain(response);

      expect(response.status).toBe(200);
      expect(approvedIn(0)).toEqual(new Set(["call-1"]));
      expect(await statusOf(turn)).toBe(409);
    });

    it("a new message refused for the allowance takes none of the answers its history carries", async () => {
      const turn = answerTurn(answered(mintRunId(OWNER), "call-1"));
      claimAgentRun.mockResolvedValueOnce({ ok: false, used: RUN_CAP });
      const refused = await POST(post({ messages: [...turn, { id: "u2", role: "user", parts: [{ type: "text", text: "and now?" }] }] }));
      expect(refused.status).toBe(429);

      await send({ messages: turn });
      expect(approvedCalls()).toEqual(new Set(["call-1"]));
    });
  });

  /* A request holds the answers it took until its response has ended,
   * however it ends, and only then are they put on record. A held answer is
   * outside every user's share, so nothing a user answers meanwhile makes
   * room from it. */
  describe("a taken answer is held until its response ends", () => {
    /** A runtime stream that stays open until the test ends it, either way. */
    const openStream = () => {
      let controller!: ReadableStreamDefaultController<UIMessageChunk>;
      const stream = new ReadableStream<UIMessageChunk>({
        start(c) {
          controller = c;
          c.enqueue({ type: "start" });
        },
      });
      return {
        stream,
        finish: () => {
          controller.enqueue({ type: "finish" } as UIMessageChunk);
          controller.close();
        },
        fail: () => controller.error(new Error("the stream broke")),
      };
    };
    /** Where the record of answers has an answer now, read without taking it. */
    const whereIs = (approvalId: string) => {
      const outcome = takeApproval(approvalId, OWNER);
      if (outcome.take === null) return outcome.why;
      outcome.take.giveBack();
      return "free";
    };
    /** As many newer answers of the same user as a user's share holds. */
    const newerAnswers = (run: string) => {
      for (let i = 0; i < MAX_APPROVAL_ANSWERS; i++) approvalAnswered(`${run}::call-${i}`, OWNER);
    };
    const statusOf = async (messages: unknown[]) => (await POST(post({ messages }))).status;

    it("an answer held by a request whose response is still open is given to no other request, whatever the user answers meanwhile", async () => {
      const runId = mintRunId(OWNER);
      const [card, other] = [answered(runId, "call-1"), answered(runId, "call-2")];
      const open = openStream();
      handleChatStream.mockClear();
      handleChatStream.mockResolvedValueOnce(open.stream);
      const response = await POST(post({ messages: answerTurn(card) }));
      expect(response.status).toBe(200);
      expect(whereIs(card.approval.id)).toBe("held");

      newerAnswers("newer");
      expect(whereIs(card.approval.id)).toBe("held");
      // Carried alone, it is answered by the route.
      expect(await statusOf(answerTurn(card))).toBe(409);
      expect(handleChatStream).toHaveBeenCalledTimes(1);
      // Carried beside a new answer, it is left out of what the runtime is
      // handed, and only the new one approves a call.
      await send({ messages: answerTurn(card, other) });
      expect(approvedCalls()).toEqual(new Set(["call-2"]));
      const handed = (lastParams().messages as Array<{ parts: Array<{ toolCallId?: string; state?: string }> }>).at(-1)!.parts;
      expect(handed.map((part) => [part.toolCallId, part.state])).toEqual([["call-1", "input-available"], ["call-2", "approval-responded"]]);

      open.finish();
      await drain(response);
      expect(whereIs(card.approval.id)).toBe("on-record");
      expect(await statusOf(answerTurn(card))).toBe(409);
    });

    it("once the response has ended the answer is on record, in the user's own share", async () => {
      const card = answered(mintRunId(OWNER), "call-1");
      const open = openStream();
      handleChatStream.mockResolvedValueOnce(open.stream);
      const response = await POST(post({ messages: answerTurn(card) }));
      open.finish();
      await drain(response);

      expect(whereIs(card.approval.id)).toBe("on-record");
      // It is one of the user's answers there: their newer ones make room from it.
      newerAnswers("newer");
      expect(whereIs(card.approval.id)).toBe("free");
    });

    it("a response that ends frees the user's place for a take", async () => {
      const held = Array.from({ length: MAX_APPROVAL_ANSWERS - 1 }, (_, i) => takeApproval(`own::call-${i}`, OWNER).take!);
      expect(held.every((take) => take !== null)).toBe(true);
      const runId = mintRunId(OWNER);
      const [card, next] = [answered(runId, "call-1"), answered(runId, "call-2")];
      const open = openStream();
      handleChatStream.mockResolvedValueOnce(open.stream);
      const response = await POST(post({ messages: answerTurn(card) }));
      // The open response holds the user's last place.
      expect(await statusOf(answerTurn(next))).toBe(429);
      expect(whereIs(next.approval.id)).toBe("user-full");

      open.finish();
      await drain(response);
      await send({ messages: answerTurn(next) });
      expect(approvedCalls()).toEqual(new Set(["call-2"]));
    });

    for (const [decision, approved] of [["a yes", true], ["a no", false]] as const) {
      it(`a response the caller leaves holds ${decision} until the runtime's stream is read to its end, and then puts it on record`, async () => {
        const card = answered(mintRunId(OWNER), "call-1", approved);
        const open = openStream();
        handleChatStream.mockResolvedValueOnce(open.stream);
        const response = await POST(post({ messages: answerTurn(card) }));
        const reader = response.body!.getReader();
        await reader.read();
        await reader.cancel("connection dropped");
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(whereIs(card.approval.id)).toBe("held");

        open.finish();
        await vi.waitFor(() => expect(whereIs(card.approval.id)).toBe("on-record"));
      });
    }

    it("a stream that throws ends the hold, and the answer is on record", async () => {
      const card = answered(mintRunId(OWNER), "call-1");
      const open = openStream();
      handleChatStream.mockResolvedValueOnce(open.stream);
      const response = await POST(post({ messages: answerTurn(card) }));
      expect(whereIs(card.approval.id)).toBe("held");

      open.fail();
      const chunks = await drain(response);
      expect(chunks.at(-1)!.type).toBe("error");
      expect(whereIs(card.approval.id)).toBe("on-record");
    });

    it("a stream that throws after the caller left ends the hold, and the answer is on record", async () => {
      const card = answered(mintRunId(OWNER), "call-1");
      const open = openStream();
      handleChatStream.mockResolvedValueOnce(open.stream);
      const response = await POST(post({ messages: answerTurn(card) }));
      const reader = response.body!.getReader();
      await reader.read();
      await reader.cancel("connection dropped");
      expect(whereIs(card.approval.id)).toBe("held");

      open.fail();
      await vi.waitFor(() => expect(whereIs(card.approval.id)).toBe("on-record"));
    });

    it("a run that passes its time limit ends the hold, and the answer is on record", async () => {
      const card = answered(mintRunId(OWNER), "call-1");
      handleChatStream.mockResolvedValueOnce(chunkStream([{ type: "start" }, { type: "abort" }, { type: "finish" }] as UIMessageChunk[]));
      const chunks = await drain(await POST(post({ messages: answerTurn(card) })));
      expect(chunks.some((chunk) => chunk.type === "error")).toBe(true);
      expect(whereIs(card.approval.id)).toBe("on-record");
    });

    it("a throw while the response is being read ends the hold, and the answer is on record", async () => {
      const card = answered(mintRunId(OWNER), "call-1");
      // The route's own reading of a step fails.
      runTokensUsed.mockImplementationOnce(() => {
        throw new Error("a reading failed");
      });
      handleChatStream.mockResolvedValueOnce(chunkStream([{ type: "start" }, { type: "start-step" }, { type: "finish" }] as UIMessageChunk[]));
      const response = await POST(post({ messages: answerTurn(card) }));
      await response.text().catch(() => {});

      await vi.waitFor(() => expect(whereIs(card.approval.id)).toBe("on-record"));
    });

    it("a hold left to its time to live by a response still open is on record, and is given to no request", async () => {
      vi.useFakeTimers();
      try {
        const card = answered(mintRunId(OWNER), "call-1");
        const open = openStream();
        handleChatStream.mockClear();
        handleChatStream.mockResolvedValueOnce(open.stream);
        await POST(post({ messages: answerTurn(card) }));
        expect(whereIs(card.approval.id)).toBe("held");

        vi.setSystemTime(Date.now() + RUN_REGISTRY_TTL_MS + 1);
        expect(await statusOf(answerTurn(card))).toBe(409);
        expect(whereIs(card.approval.id)).toBe("on-record");
        expect(handleChatStream).toHaveBeenCalledTimes(1);
        open.finish();
      } finally {
        vi.useRealTimers();
      }
    });

    it("a response nobody reads still ends the hold when the runtime's stream ends", async () => {
      const card = answered(mintRunId(OWNER), "call-1");
      const open = openStream();
      handleChatStream.mockResolvedValueOnce(open.stream);
      await POST(post({ messages: answerTurn(card) }));
      expect(whereIs(card.approval.id)).toBe("held");

      open.finish();
      await vi.waitFor(() => expect(whereIs(card.approval.id)).toBe("on-record"));
    });

    it("an answer already on record is marked again as the user's newest when the request is handed on, while the new answer is held", async () => {
      const runId = mintRunId(OWNER);
      const [old, fresh] = [answered(runId, "call-1"), answered(runId, "call-2")];
      await send({ messages: answerTurn(old) });
      // One fewer newer answers than a share holds: the old one is the
      // user's oldest, and the next answer marked makes room from it.
      for (let i = 0; i < MAX_APPROVAL_ANSWERS - 1; i++) approvalAnswered(`newer::call-${i}`, OWNER);
      const open = openStream();
      handleChatStream.mockResolvedValueOnce(open.stream);
      const response = await POST(post({ messages: answerTurn(old, fresh) }));
      expect(whereIs(fresh.approval.id)).toBe("held");

      // Marked again, the old answer is the newest: another answer makes
      // room from an older one.
      approvalAnswered("one-more::call-0", OWNER);
      expect(whereIs(old.approval.id)).toBe("on-record");
      open.finish();
      await drain(response);
    });
  });

  describe("a call the person declined is said back to the page", () => {
    const types = (chunks: Array<Record<string, unknown>>) => chunks.map((chunk) => (chunk.type === "tool-output-denied" ? `denied ${String(chunk.toolCallId)}` : chunk.type));

    it("after the opening chunk, once for each declined call on the last message", async () => {
      const runId = mintRunId(OWNER);
      const chunks = await send({ messages: answerTurn(answered(runId, "call-1", false), answered(runId, "call-2"), answered(runId, "call-3", false)) });
      expect(types(chunks)).toEqual(["start", "denied call-1", "denied call-3", "finish"]);
    });

    it("ahead of whatever the response opens with, when that is not the opening chunk", async () => {
      handleChatStream.mockImplementation(async () => chunkStream([{ type: "error", errorText: "no" }]));
      const chunks = await send({ messages: answerTurn(answered(mintRunId(OWNER), "call-1", false)) });
      expect(types(chunks)).toEqual(["denied call-1", "error"]);
    });

    it("nothing is said for an approved call, a fresh turn, or a declined card on an earlier message", async () => {
      const runId = mintRunId(OWNER);
      expect(types(await send({ messages: answerTurn(answered(runId, "call-1")) }))).toEqual(["start", "finish"]);
      expect(types(await send({ messages: USER_TURN }))).toEqual(["start", "finish"]);
      const earlier = [
        ...answerTurn(answered(runId, "call-2", false)),
        { id: "u2", role: "user", parts: [{ type: "text", text: "and now?" }] },
        { id: "a2", role: "assistant", parts: [answered(runId, "call-3")] },
      ];
      expect(types(await send({ messages: earlier }))).toEqual(["start", "finish"]);
    });
  });
});

/* A skill run a person started is one they are watching, and the route says
 * so on the request context. When such a run stops for an approval, the
 * answer comes back with no skill in the body, so the route learns what the
 * run is from its own record of it, and from nothing the browser sends. The
 * calls the answer approves are the route's to say for every leg, a skill
 * run's and an ordinary one's alike. */
describe("a watched skill run and its approval answer", () => {
  const SLUG = "morning-brief";
  const SEND = "gws-mcp__gmail_send";
  const TOOL_STEP = (id: string): UIMessageChunk[] => [
    { type: "start-step" },
    { type: "tool-input-start", toolCallId: id, toolName: "gws-mcp__gmail_search" },
    { type: "tool-input-available", toolCallId: id, toolName: "gws-mcp__gmail_search", input: {} },
    { type: "tool-output-available", toolCallId: id, output: { messages: [] } },
    { type: "finish-step" },
  ];

  function skillTurn() {
    const skill = readSkillFiles().find((s) => s.slug === SLUG)!;
    return [{ id: "u1", role: "user", parts: [{ type: "text", text: skillRunMessage(skill) }] }];
  }

  beforeEach(() => {
    resetRunRegistry();
    // A user of this block's own: the dashboard limiter counts requests per
    // user, and the rest of the file has spent most of the first user's.
    getSessionUserId.mockResolvedValue("user-watching");
    // Every leg reads its own stream: a test here posts more than once.
    handleChatStream.mockImplementation(async () => chunkStream([{ type: "start" }, { type: "finish" }]));
  });

  /** Starts a run in a conversation and hands back the id the route gave it. */
  async function start(body: Record<string, unknown>): Promise<string> {
    const response = await POST(post(body));
    await drain(response);
    return response.headers.get(RUN_ID_HEADER)!;
  }
  const startSkillRun = (conversation: string) =>
    start({ messages: skillTurn(), id: conversation, skill: SLUG, skillTrigger: "manual" });

  /** One answered approval card, as the browser keeps it on the message. */
  function answered(runId: string, callId: string, approved = true) {
    return {
      type: `tool-${SEND}`,
      toolCallId: callId,
      state: "approval-responded",
      input: { to: "other@example.test", subject: "Hello", body: "A note." },
      approval: { id: `${runId}::${callId}`, approved },
    };
  }
  /** The conversation the browser posts once every card has an answer. */
  function answerTurn(opening: unknown[], ...parts: unknown[]) {
    return [...opening, { id: "a1", role: "assistant", parts }];
  }

  const context = () => lastParams().requestContext as { get: (k: string) => unknown };
  const SKILL_EFFORT = { anthropic: { thinking: { type: "adaptive" }, effort: SKILL_RUN_EFFORT } };

  function expectSkillLeg(runId: string, approvedCalls: string[]) {
    expect(context().get(SKILL_RUN_CONTEXT_KEY)).toBe(SLUG);
    expect(context().get(SKILL_RUN_ATTENDED_KEY)).toBe(true);
    expect(context().get(RUN_ID_CONTEXT_KEY)).toBe(runId);
    expect(context().get(APPROVED_CALLS_KEY)).toEqual(new Set(approvedCalls));
    // Beside each approved call, the run it was approved under.
    expect(context().get(APPROVED_CALL_RUNS_KEY)).toEqual(new Map(approvedCalls.map((callId) => [callId, new Set([runId])])));
    expect(lastParams().maxSteps).toBe(SKILL_RUN_MAX_STEPS);
    expect(lastParams().providerOptions).toEqual(SKILL_EFFORT);
  }
  /** An ordinary leg, with the calls its answer approved: the route says
   * those for every leg. */
  function expectOrdinaryLeg(approvedCalls: string[]) {
    expect(context().get(SKILL_RUN_CONTEXT_KEY)).toBeNull();
    expect(context().get(SKILL_RUN_ATTENDED_KEY)).toBe(false);
    expect(context().get(APPROVED_CALLS_KEY)).toEqual(new Set(approvedCalls));
    expect(lastParams().maxSteps).toBe(CHAT_MAX_STEPS);
    expect(lastParams().providerOptions).toBeUndefined();
  }

  it("a skill-run turn says a person is there, and an ordinary turn says nothing", async () => {
    await startSkillRun("conv-1");
    expect(context().get(SKILL_RUN_CONTEXT_KEY)).toBe(SLUG);
    expect(context().get(SKILL_RUN_ATTENDED_KEY)).toBe(true);
    // A fresh turn carries no approved call: nobody has been asked anything.
    expect(context().get(APPROVED_CALLS_KEY)).toEqual(new Set());
    expect(context().get(APPROVED_CALL_RUNS_KEY)).toEqual(new Map());

    await start({ messages: USER_TURN, id: "conv-2" });
    expect(context().get(SKILL_RUN_ATTENDED_KEY)).toBe(false);
  });

  it("the answer to a run on record as a skill run gets what the first leg got", async () => {
    const runId = await startSkillRun("conv-1");
    const spy = vi.spyOn(AbortSignal, "timeout");
    const messages = answerTurn(skillTurn(), answered(runId, "call-1"));

    await drain(await POST(post({ messages, id: "conv-1" })));

    expectSkillLeg(runId, ["call-1"]);
    expect(spy).toHaveBeenLastCalledWith(SKILL_RUN_TIMEOUT_MS);
    spy.mockRestore();
    // What is for a fresh turn stays there: the conversation goes on as it
    // was posted, with no clock line, and nothing is claimed or counted again.
    expect(lastParams().messages).toEqual(messages);
    expect(lastParams().runId).toBeUndefined();
    expect(claimAgentRun).toHaveBeenCalledTimes(1);
    expect(trackAgentRun).toHaveBeenCalledTimes(1);
  });

  it("the resumed leg's stop card, its run-ended event, and its soft ceiling carry the skill", async () => {
    const runId = await startSkillRun("conv-1");
    trackPlaygroundRunEnded.mockClear();
    let call = 0;
    const totals = [100_000, 130_000, 130_000];
    runTokensUsed.mockImplementation(() => totals[Math.min(call++, totals.length - 1)] ?? 0);
    handleChatStream.mockResolvedValue(
      chunkStream([
        { type: "start" },
        ...TOOL_STEP("c1"),
        ...TOOL_STEP("c2"),
        { type: "finish", finishReason: "tool-calls" } as UIMessageChunk,
      ])
    );

    const chunks = await drain(
      await POST(post({ messages: answerTurn(skillTurn(), answered(runId, "call-1")), id: "conv-1" }))
    );

    const stopped = chunks.find((c) => c.type === "data-run-stopped") as { data: Record<string, unknown> };
    expect(stopped.data).toMatchObject({ limit: "steps", cap: SKILL_RUN_MAX_STEPS, skill: SLUG });
    expect(trackPlaygroundRunEnded).toHaveBeenCalledTimes(1);
    expect(trackPlaygroundRunEnded.mock.calls[0]![2]).toMatchObject({ reason: "step_budget", skill: SLUG, run_id: runId });
    const soft = trackPlaygroundRunCeilingHit.mock.calls.filter((c) => (c[2] as { reason?: string })?.reason === "soft");
    expect(soft).toHaveLength(1);
    expect(soft[0]![2]).toMatchObject({ skill: SLUG, run_id: runId });
  });

  it("a declined answer restores the skill and approves no call", async () => {
    const runId = await startSkillRun("conv-1");
    await drain(await POST(post({ messages: answerTurn(skillTurn(), answered(runId, "call-1", false)), id: "conv-1" })));
    expectSkillLeg(runId, []);
  });

  it("an answer whose part names another call than its approval id is no answer: beside a real one the skill leg approves only the real call, and alone the request is a fresh turn", async () => {
    const runId = await startSkillRun("conv-1");
    const misplaced = { ...answered(runId, "call-1"), toolCallId: "call-2" };
    await drain(await POST(post({ messages: answerTurn(skillTurn(), misplaced, answered(runId, "call-3")), id: "conv-1" })));
    expectSkillLeg(runId, ["call-3"]);

    // Alone it answers nothing: a fresh turn, which no browser field or old
    // answer can make a skill leg, and which approves nothing.
    const again = await startSkillRun("conv-2");
    await drain(await POST(post({ messages: answerTurn(skillTurn(), { ...answered(again, "call-1"), toolCallId: "call-2" }), id: "conv-2" })));
    expect(context().get(SKILL_RUN_CONTEXT_KEY)).toBeNull();
    expect(context().get(SKILL_RUN_ATTENDED_KEY)).toBe(false);
    expect(context().get(APPROVED_CALLS_KEY)).toEqual(new Set());
    expect(lastParams().maxSteps).toBe(CHAT_MAX_STEPS);
  });

  it("the answer to an ordinary run gets the ordinary leg", async () => {
    const runId = await start({ messages: USER_TURN, id: "conv-1" });
    await drain(await POST(post({ messages: answerTurn(USER_TURN, answered(runId, "call-1")), id: "conv-1" })));
    expectOrdinaryLeg(["call-1"]);
    expect(context().get(APPROVED_CALL_RUNS_KEY)).toEqual(new Map([["call-1", new Set([runId])]]));
  });

  it("a skill the browser names on the answer changes nothing: an ordinary run stays ordinary", async () => {
    const runId = await start({ messages: USER_TURN, id: "conv-1" });
    const messages = answerTurn(USER_TURN, answered(runId, "call-1"));
    await drain(await POST(post({ messages, id: "conv-1", skill: SLUG, skillTrigger: "manual" })));
    expectOrdinaryLeg(["call-1"]);
  });

  it("a skill the browser names on the answer changes nothing: the run keeps the skill it started with", async () => {
    const runId = await startSkillRun("conv-1");
    const messages = answerTurn(skillTurn(), answered(runId, "call-1"));
    await drain(await POST(post({ messages, id: "conv-1", skill: "slack-digest", skillTrigger: "manual" })));
    expectSkillLeg(runId, ["call-1"]);
  });

  it("a record that is gone gives the ordinary leg", async () => {
    const runId = await startSkillRun("conv-1");
    resetRunRegistry();
    await drain(await POST(post({ messages: answerTurn(skillTurn(), answered(runId, "call-1")), id: "conv-1" })));
    expectOrdinaryLeg(["call-1"]);
  });

  it("the record is the conversation's: the answer posted into another conversation gets the ordinary leg", async () => {
    const runId = await startSkillRun("conv-1");
    await start({ messages: USER_TURN, id: "conv-2" });
    await drain(await POST(post({ messages: answerTurn(skillTurn(), answered(runId, "call-1")), id: "conv-2" })));
    expectOrdinaryLeg(["call-1"]);
  });

  it("an answer for a second run riding along gives every run the ordinary leg", async () => {
    const skillRunId = await startSkillRun("conv-1");
    const ordinaryRunId = await start({ messages: USER_TURN, id: "conv-2" });
    const messages = answerTurn(skillTurn(), answered(skillRunId, "call-1"), answered(ordinaryRunId, "call-9"));
    await drain(await POST(post({ messages, id: "conv-1" })));
    expectOrdinaryLeg(["call-1", "call-9"]);
    // Each approved call is named under its own run.
    expect(context().get(APPROVED_CALL_RUNS_KEY)).toEqual(
      new Map([["call-1", new Set([skillRunId])], ["call-9", new Set([ordinaryRunId])]])
    );
  });

  it("every answer the runtime will act on counts, one handed on before included: a second run among them gives the ordinary leg", async () => {
    const first = await startSkillRun("conv-1");
    const declined = answered(first, "call-1", false);
    await drain(await POST(post({ messages: answerTurn(skillTurn(), declined), id: "conv-1" })));
    expectSkillLeg(first, []);

    // Continue starts a new run of the same skill in the same conversation.
    // The declined card is still on the page, so it is posted again. The
    // leg is read from the request as it was posted. Two runs in one
    // request: the ordinary leg, though both are runs of the same skill and
    // the first was handed on.
    const again = [
      ...answerTurn(skillTurn(), declined),
      { id: "u2", role: "user", parts: [{ type: "text", text: skillContinueMessage(SLUG) }] },
    ];
    const second = await start({ messages: again, id: "conv-1", skill: SLUG, skillTrigger: "manual" });
    expect(second).not.toBe(first);

    const messages = [...again, { id: "a2", role: "assistant", parts: [answered(second, "call-2")] }];
    await drain(await POST(post({ messages, id: "conv-1" })));
    expectOrdinaryLeg(["call-2"]);
    // The request is not refused, and the new answer still approves its
    // call. The runtime is handed the new answer, and not the one it was
    // handed before.
    const handed = lastParams().messages as Array<{ role: string; parts: Array<{ toolCallId?: string; state?: string }> }>;
    expect(handed.filter((m) => m.role === "assistant").flatMap((m) => m.parts.map((part) => [part.toolCallId, part.state]))).toEqual([
      ["call-1", "input-available"],
      ["call-2", "approval-responded"],
    ]);
  });

  it("several answers for the one skill run, old and new, are still that run's leg", async () => {
    const runId = await startSkillRun("conv-1");
    const declined = answered(runId, "call-1", false);
    await drain(await POST(post({ messages: answerTurn(skillTurn(), declined), id: "conv-1" })));

    const messages = answerTurn(skillTurn(), declined, answered(runId, "call-2"));
    await drain(await POST(post({ messages, id: "conv-1" })));
    expectSkillLeg(runId, ["call-2"]);
  });

  /* A skill run's step can hold several cards, answered one after another.
   * The runtime is handed the answer that is new and not the ones it was
   * handed before. Everything the route itself decides is read from the
   * request as it was posted: whose leg it is, what is approved, and what
   * is declined. */
  it("the runtime's copy of a skill leg leaves out the answers handed on before, and the leg is still read from them all", async () => {
    const runId = await startSkillRun("conv-1");
    const yes = answered(runId, "call-1");
    const no = answered(runId, "call-2", false);
    await drain(await POST(post({ messages: answerTurn(skillTurn(), yes), id: "conv-1" })));
    await drain(await POST(post({ messages: answerTurn(skillTurn(), yes, no), id: "conv-1" })));
    expectSkillLeg(runId, []);

    const posted = answerTurn(skillTurn(), yes, no, answered(runId, "call-3"));
    await drain(await POST(post({ messages: posted, id: "conv-1" })));
    const handed = lastParams().messages as Array<{ role: string; parts: Array<{ toolCallId?: string; state?: string }> }>;
    expect(handed.filter((m) => m.role === "assistant").flatMap((m) => m.parts.map((part) => [part.toolCallId, part.state]))).toEqual([
      ["call-1", "input-available"],
      ["call-2", "input-available"],
      ["call-3", "approval-responded"],
    ]);
    // Still the skill run's leg, with only the new yes approved, and the
    // earlier no still a no for the tools.
    expectSkillLeg(runId, ["call-3"]);
    expect(context().get(DECLINED_CALLS_KEY)).toEqual(new Set(["call-2"]));
  });

  it("a card of another run beside a skill run's answers gives the ordinary leg, though the runtime is not handed the old ones", async () => {
    const skillRunId = await startSkillRun("conv-1");
    const old = answered(skillRunId, "call-1");
    await drain(await POST(post({ messages: answerTurn(skillTurn(), old), id: "conv-1" })));
    const ordinaryRunId = await start({ messages: USER_TURN, id: "conv-2" });

    // The skill run's answer was handed on before, so the runtime is handed
    // only the ordinary run's. The leg is read from both, and two runs in
    // one request are the ordinary leg.
    await drain(await POST(post({ messages: answerTurn(skillTurn(), old, answered(ordinaryRunId, "call-9")), id: "conv-1" })));
    expectOrdinaryLeg(["call-9"]);
  });

  /* It fails safe. An answered card left on an EARLIER message of the
   * conversation, from an ordinary turn, is still an answer in every later
   * request. A skill run started later in that conversation then has its
   * answers read beside it, so they run as an ordinary conversation's:
   * every write asks. */
  it("an old answered card on an earlier message keeps a later skill run's answers on the ordinary leg", async () => {
    // An ordinary turn stops for a card, which is answered and handed on.
    const ordinaryRunId = await start({ messages: USER_TURN, id: "conv-1" });
    const old = answered(ordinaryRunId, "call-old");
    const earlier = [...USER_TURN, { id: "a1", role: "assistant", parts: [old] }];
    await drain(await POST(post({ messages: earlier, id: "conv-1" })));

    // The person then runs a skill in the same conversation.
    const skill = readSkillFiles().find((s) => s.slug === SLUG)!;
    const withSkill = [...earlier, { id: "u2", role: "user", parts: [{ type: "text", text: skillRunMessage(skill) }] }];
    const skillRunId = await start({ messages: withSkill, id: "conv-1", skill: SLUG, skillTrigger: "manual" });
    expect(context().get(SKILL_RUN_CONTEXT_KEY)).toBe(SLUG);

    // Its card is answered. The old card rides along on its earlier message.
    const messages = [...withSkill, { id: "a2", role: "assistant", parts: [answered(skillRunId, "call-new")] }];
    await drain(await POST(post({ messages, id: "conv-1" })));
    expectOrdinaryLeg(["call-new"]);
    // The leg is counted against the skill run all the same: it is the run
    // the new answer names.
    expect(context().get(RUN_ID_CONTEXT_KEY)).toBe(skillRunId);
  });

  /* A step a skill run never takes. A resumed leg is a skill run's only when
   * the record says so, and the ordinary leg it falls back to has every
   * tool. So the ordinary leg takes such a step only when the record says,
   * positively, that every run being resumed is an ordinary one. */
  describe("whether a leg may take a step a skill run never takes", () => {
    const may = () => context().get(NEVER_STEPS_ALLOWED_KEY);

    it("a fresh ordinary turn may, and so may the answer to its own card while its record stands", async () => {
      const runId = await start({ messages: USER_TURN, id: "conv-2" });
      expect(may()).toBe(true);
      await drain(await POST(post({ messages: answerTurn(USER_TURN, answered(runId, "call-2")), id: "conv-2" })));
      expectOrdinaryLeg(["call-2"]);
      expect(may()).toBe(true);
    });

    it("a skill run's turn and its answer leg may not", async () => {
      const runId = await startSkillRun("conv-1");
      expect(may()).toBe(false);
      await drain(await POST(post({ messages: answerTurn(skillTurn(), answered(runId, "call-1")), id: "conv-1" })));
      expectSkillLeg(runId, ["call-1"]);
      expect(may()).toBe(false);
    });

    it("a skill run answered after its record is gone is the ordinary leg, and may not", async () => {
      const runId = await startSkillRun("conv-1");
      resetRunRegistry();
      await drain(await POST(post({ messages: answerTurn(skillTurn(), answered(runId, "call-1")), id: "conv-1" })));
      expectOrdinaryLeg(["call-1"]);
      expect(may()).toBe(false);
    });

    it("an ordinary run answered after its record is gone may not: nothing says it is ordinary", async () => {
      const runId = await start({ messages: USER_TURN, id: "conv-2" });
      resetRunRegistry();
      await drain(await POST(post({ messages: answerTurn(USER_TURN, answered(runId, "call-2")), id: "conv-2" })));
      expectOrdinaryLeg(["call-2"]);
      expect(may()).toBe(false);
    });

    it("a run answered after a later run took the thread's record may not", async () => {
      const runId = await start({ messages: USER_TURN, id: "conv-2" });
      await start({ messages: USER_TURN, id: "conv-2" });
      await drain(await POST(post({ messages: answerTurn(USER_TURN, answered(runId, "call-2")), id: "conv-2" })));
      expect(may()).toBe(false);
    });

    it("an answer left on an earlier message, for a run the record no longer names, keeps the leg from it: every posted answer is read, though only the last message's is taken", async () => {
      const olderRunId = await start({ messages: USER_TURN, id: "conv-2" });
      const leftover = answered(olderRunId, "call-old");
      const again = [...answerTurn(USER_TURN, leftover), { id: "u2", role: "user", parts: [{ type: "text", text: "again please" }] }];
      const runId = await start({ messages: again, id: "conv-2" });
      await drain(await POST(post({ messages: [...again, { id: "a2", role: "assistant", parts: [answered(runId, "call-new")] }], id: "conv-2" })));

      // The leftover is not taken and approves nothing, and it is still read.
      expectOrdinaryLeg(["call-new"]);
      expect(wasApprovalAnswered(leftover.approval.id)).toBe(false);
      expect(may()).toBe(false);
    });

    it("two runs answered in one request, one of them a skill run, is the ordinary leg, and may not", async () => {
      const skillRunId = await startSkillRun("conv-3");
      const ordinaryRunId = await start({ messages: USER_TURN, id: "conv-4" });
      const two = answerTurn(skillTurn(), answered(skillRunId, "call-3"), answered(ordinaryRunId, "call-4"));
      await drain(await POST(post({ messages: two, id: "conv-3" })));
      expectOrdinaryLeg(["call-3", "call-4"]);
      expect(may()).toBe(false);
      // The same answered on the ordinary run's own thread.
      await drain(await POST(post({ messages: answerTurn(USER_TURN, answered(ordinaryRunId, "call-6"), answered(skillRunId, "call-7")), id: "conv-4" })));
      expect(may()).toBe(false);
    });
  });

  /* The tools take their policy from the request alone, so the route leaves
   * no policy key without a value, on any kind of request. */
  it("no policy key is ever left unset, whatever kind of request it is", async () => {
    const skillRunId = await startSkillRun("conv-1");
    const has = () => {
      const held = lastParams().requestContext as { has: (k: string) => boolean; get: (k: string) => unknown };
      for (const key of [USER_ID_CONTEXT_KEY, RUN_ID_CONTEXT_KEY, ...Object.keys(POLICY_CONTEXT_DEFAULTS)]) {
        expect(held.has(key), key).toBe(true);
        expect(held.get(key), key).not.toBeUndefined();
      }
      return held;
    };
    // A fresh skill-run turn.
    expect(has().get(SKILL_RUN_CONTEXT_KEY)).toBe(SLUG);
    // The answer to a skill run's card.
    await drain(await POST(post({ messages: answerTurn(skillTurn(), answered(skillRunId, "call-1")), id: "conv-1" })));
    expect(has().get(SKILL_RUN_ATTENDED_KEY)).toBe(true);
    // A fresh ordinary turn.
    const ordinaryRunId = await start({ messages: USER_TURN, id: "conv-2" });
    expect(has().get(SKILL_RUN_CONTEXT_KEY)).toBeNull();
    // The answer to an ordinary run's card.
    await drain(await POST(post({ messages: answerTurn(USER_TURN, answered(ordinaryRunId, "call-2")), id: "conv-2" })));
    expect(has().get(SKILL_RUN_ATTENDED_KEY)).toBe(false);
    // Answers to two runs at once.
    const two = answerTurn(skillTurn(), answered(await startSkillRun("conv-3"), "call-3"), answered(await start({ messages: USER_TURN, id: "conv-4" }), "call-4"));
    await drain(await POST(post({ messages: two, id: "conv-3" })));
    expect(has().get(SKILL_RUN_CONTEXT_KEY)).toBeNull();
    // A regenerate, and a request that ends on an assistant message and
    // answers nothing the runtime acts on.
    await drain(await POST(post({ messages: answerTurn(USER_TURN, answered(mintRunId("user-watching"), "call-5")), trigger: "regenerate-message" })));
    expect(has().get(APPROVED_CALLS_KEY)).toEqual(new Set());
    await drain(await POST(post({ messages: answerTurn(USER_TURN, { ...answered(mintRunId("user-watching"), "call-6"), type: "text" }) })));
    expect(has().get(APPROVED_CALLS_KEY)).toEqual(new Set());
  });

  it("an answer for a run that is not the user's is refused before anything is read", async () => {
    await startSkillRun("conv-1");
    handleChatStream.mockClear();
    const foreign = answered(mintRunId("someone-else"), "call-1");
    const response = await POST(post({ messages: answerTurn(skillTurn(), foreign), id: "conv-1", skill: SLUG }));
    expect(response.status).toBe(403);
    expect(handleChatStream).not.toHaveBeenCalled();
  });
});

/* A request carries a bounded number of approval answers, yes and no alike.
 * One over the bound did not come from the page, and is refused whole,
 * exactly as a malformed approval is: before anything of it is kept, and
 * before a run is claimed. The record of answers already counted is one for
 * the whole process, so one user's requests must never cost another user an
 * entry. */
describe("the number of approval answers one request may carry", () => {
  const WRITE = "gws-mcp__docs_create";
  // Users of this block's own: the dashboard limiter counts requests per user.
  const SENDER = "user-many-answers";
  const OTHER = "user-one-answer";
  /** More answers than the record of counted answers holds. */
  const MORE_THAN_THE_RECORD = 2_000;
  /** Numbers of answers the record has not seen, each over a count a
   * request is refused for. */
  const OVER_A_COUNT = [MAX_NEW_APPROVAL_ANSWERS + 1, MAX_APPROVAL_ANSWERS + 1, MORE_THAN_THE_RECORD];

  beforeEach(() => {
    resetRunRegistry();
    getSessionUserId.mockResolvedValue(SENDER);
    // Every request reads its own stream: a test here posts more than once.
    handleChatStream.mockImplementation(async () => chunkStream([{ type: "start" }, { type: "finish" }]));
  });

  /** One answered approval card, as the browser keeps it on the message. */
  const answered = (runId: string, callId: string, approved = true) => ({
    type: `tool-${WRITE}`,
    toolCallId: callId,
    state: "approval-responded",
    input: {},
    approval: { id: `${runId}::${callId}`, approved },
  });
  /** `count` cards answered yes, each for its own call of one run. */
  const cards = (runId: string, count: number) => Array.from({ length: count }, (_, i) => answered(runId, `call-${i}`));
  /** `count` cards answered no, each for its own call of one run. */
  const declinedCards = (runId: string, count: number) =>
    Array.from({ length: count }, (_, i) => answered(runId, `no-${i}`, false));
  /** A card as the page holds it once its yes was acted on: the call has its
   * result, and the approval it was answered with is still on the part. */
  const finished = (runId: string, callId: string) => ({
    ...answered(runId, callId),
    state: "output-available",
    output: { content: [{ type: "text", text: "ok" }] },
  });
  /** One model step of a posted message: its start, then its parts. */
  const step = (...parts: unknown[]) => [{ type: "step-start" }, ...parts];
  /** A posted conversation whose last message carries the given parts. */
  const endingOn = (parts: unknown[]) => [...USER_TURN, { id: "a1", role: "assistant", parts }];
  const context = () => lastParams().requestContext as { get: (k: string) => unknown };
  const approvedCalls = () => context().get(APPROVED_CALLS_KEY);
  const callIds = (parts: Array<{ toolCallId: string }>) => new Set(parts.map((part) => part.toolCallId));
  /** Splits cards into the ones an earlier request handed on, marked so in
   * the record by its own function, and the last few, which the record has
   * not seen: as many as one request may carry of those. */
  const mostHandedOn = <T extends { approval: { id: string } }>(user: string, parts: T[]) => {
    const before = parts.slice(0, -MAX_NEW_APPROVAL_ANSWERS);
    for (const part of before) approvalAnswered(part.approval.id, user);
    return { before, fresh: parts.slice(-MAX_NEW_APPROVAL_ANSWERS) };
  };
  /** More steps than any run has, and more than the bound. */
  const MANY_STEPS = 200;

  async function expectRefused(messages: unknown[]) {
    const response = await POST(post({ messages }));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: TOO_MANY_ANSWERS_ERROR });
    expect(claimAgentRun, "a refused request claimed a run").not.toHaveBeenCalled();
    expect(handleChatStream, "a refused request reached the runtime").not.toHaveBeenCalled();
    expect(trackPlaygroundConfirm).not.toHaveBeenCalled();
    expect(trackAgentRun).not.toHaveBeenCalled();
  }

  it("one answer over the bound refuses the whole request: no run, nothing kept, nothing handed on", async () => {
    const parts = cards(mintRunId(SENDER), MAX_APPROVAL_ANSWERS + 1);
    await expectRefused(endingOn(parts));
    for (const part of parts) expect(wasApprovalAnswered(part.approval.id), part.toolCallId).toBe(false);

    // Nothing of it was counted: the same answers, as many of them as one
    // request may carry that the record has not seen, still count.
    const within = parts.slice(0, MAX_NEW_APPROVAL_ANSWERS);
    await drain(await POST(post({ messages: endingOn(within) })));
    expect(approvedCalls()).toEqual(callIds(within));
  });

  it("a request at the bound is an answer like any other", async () => {
    // As the page carries them: most handed on by earlier requests of the
    // step, and a few the record has not seen.
    const parts = cards(mintRunId(SENDER), MAX_APPROVAL_ANSWERS);
    const { fresh } = mostHandedOn(SENDER, parts);
    const response = await POST(post({ messages: endingOn(parts) }));
    await drain(response);

    expect(response.status).toBe(200);
    expect(approvedCalls()).toEqual(callIds(fresh));
    for (const part of parts) expect(wasApprovalAnswered(part.approval.id), part.toolCallId).toBe(true);
    // An answer claims no run, and is reported as the answers it took.
    expect(claimAgentRun).not.toHaveBeenCalled();
    expect(trackPlaygroundConfirm).toHaveBeenCalledWith(expect.anything(), SENDER, "approved", MAX_NEW_APPROVAL_ANSWERS);

    // One more answer, itself handed on before, and the request is over the
    // count of all answers: it is the whole count that is taken first.
    const oneMore = answered(mintRunId(SENDER), "call-one-more");
    approvalAnswered(oneMore.approval.id, SENDER);
    for (const watched of [handleChatStream, trackPlaygroundConfirm]) watched.mockClear();
    await expectRefused(endingOn([...parts, oneMore]));
  });

  it("a late post of a long run: cards whose calls have their results are no answers, and are not counted", async () => {
    const runId = mintRunId(SENDER);
    // Every earlier step stopped for a card, and each was answered and acted on.
    const earlier = Array.from({ length: MANY_STEPS }, (_, i) =>
      step(i % 5 === 0 ? { ...answered(runId, `done-${i}`, false), state: "output-denied" } : finished(runId, `done-${i}`))
    ).flat();
    const now = answered(runId, "call-now");

    const response = await POST(post({ messages: endingOn([...earlier, ...step(now)]) }));
    await drain(response);

    expect(response.status).toBe(200);
    expect(approvedCalls()).toEqual(new Set(["call-now"]));
    expect(context().get(DECLINED_CALLS_KEY)).toEqual(new Set());
    expect(trackPlaygroundConfirm).toHaveBeenCalledWith(expect.anything(), SENDER, "approved", 1);
    // Only the answer given now was kept.
    expect(wasApprovalAnswered(now.approval.id)).toBe(true);
    for (let i = 0; i < MANY_STEPS; i++) expect(wasApprovalAnswered(`${runId}::done-${i}`), String(i)).toBe(false);

    // The same history under a last step at the bound is still within it.
    const lastStep = cards(mintRunId(SENDER), MAX_APPROVAL_ANSWERS);
    const { fresh } = mostHandedOn(SENDER, lastStep);
    const full = await POST(post({ messages: endingOn([...earlier, ...step(...lastStep)]) }));
    await drain(full);
    expect(full.status).toBe(200);
    expect(approvedCalls()).toEqual(callIds(fresh));
  });

  it("a step answered card by card: each request carries the step's earlier answers again, and all of them are counted", async () => {
    // A user of this test's own, for the limiter: it posts a request a card.
    const user = "user-one-long-step";
    getSessionUserId.mockResolvedValue(user);
    const all = cards(mintRunId(user), MAX_APPROVAL_ANSWERS + 1);
    const stillAnswers = () =>
      (lastParams().messages as Array<{ parts?: Array<{ state?: string; toolCallId?: string }> }>)
        .flatMap((message) => message.parts ?? [])
        .filter((part) => part.state === "approval-responded")
        .map((part) => part.toolCallId);

    // The page posts each answer when it is given, and a yes stays on the
    // message as an answer until its step is over.
    for (let given = 1; given <= MAX_APPROVAL_ANSWERS; given++) {
      const response = await POST(post({ messages: endingOn(step(...all.slice(0, given))) }));
      await drain(response);
      expect(response.status, String(given)).toBe(200);
      // Only the new one approves its call, and only it is handed on.
      expect(approvedCalls(), String(given)).toEqual(new Set([`call-${given - 1}`]));
      expect(stillAnswers(), String(given)).toEqual([`call-${given - 1}`]);
    }
    // Every answer the page still carries is known as handed on.
    for (const part of all.slice(0, MAX_APPROVAL_ANSWERS)) expect(wasApprovalAnswered(part.approval.id), part.toolCallId).toBe(true);

    // One more yes in that step, and the request is over the bound.
    handleChatStream.mockClear();
    const over = await POST(post({ messages: endingOn(step(...all)) }));
    expect(over.status).toBe(403);
    expect(await over.json()).toEqual({ error: TOO_MANY_ANSWERS_ERROR });
    expect(handleChatStream).not.toHaveBeenCalled();
    expect(wasApprovalAnswered(all[MAX_APPROVAL_ANSWERS]!.approval.id)).toBe(false);
  });

  it("an answer that says no is counted as one that says yes is", async () => {
    const half = MAX_APPROVAL_ANSWERS / 2;
    const runId = mintRunId(SENDER);

    // One over the bound, with a no making the difference.
    await expectRefused(endingOn([...cards(runId, half), ...declinedCards(runId, half + 1)]));

    // At the bound it is an answer: each yes it takes approves, each no
    // declines, and all of them are kept as handed on. Most were handed on
    // before, as many yes as no, and the rest are half yes and half no.
    const yes = cards(mintRunId(SENDER), half);
    const no = declinedCards(mintRunId(SENDER), half);
    const newEach = MAX_NEW_APPROVAL_ANSWERS / 2;
    for (const part of [...yes.slice(0, -newEach), ...no.slice(0, -newEach)]) approvalAnswered(part.approval.id, SENDER);
    const response = await POST(post({ messages: endingOn([...yes, ...no]) }));
    await drain(response);
    expect(response.status).toBe(200);
    expect(approvedCalls()).toEqual(callIds(yes.slice(-newEach)));
    expect(context().get(DECLINED_CALLS_KEY)).toEqual(callIds(no));
    for (const part of [...yes, ...no]) expect(wasApprovalAnswered(part.approval.id), part.toolCallId).toBe(true);
  });

  it("is refused before the route reads its record of the run the answers name", async () => {
    const registry = await import("@/gateway/playground/run-registry");
    const skillOfRun = vi.spyOn(registry, "skillOfRun");
    const skill = readSkillFiles()[0]!;
    const opening = [{ id: "u1", role: "user", parts: [{ type: "text", text: skillRunMessage(skill, runAccountsFrom([])) }] }];
    const posted = (parts: unknown[]) => ({ messages: [...opening, { id: "a1", role: "assistant", parts }], id: "conv-skill" });

    // A skill run of the user's own, on record as one.
    const started = await POST(post({ messages: opening, id: "conv-skill", skill: skill.slug, skillTrigger: "manual" }));
    await drain(started);
    const runId = started.headers.get(RUN_ID_HEADER)!;
    expect(context().get(SKILL_RUN_CONTEXT_KEY)).toBe(skill.slug);
    vi.clearAllMocks();

    const refused = await POST(post(posted(cards(runId, MAX_APPROVAL_ANSWERS + 1))));
    expect(refused.status).toBe(403);
    expect(skillOfRun, "a refused request read the run record").not.toHaveBeenCalled();
    expect(handleChatStream).not.toHaveBeenCalled();
    expect(claimAgentRun).not.toHaveBeenCalled();

    // The control: within the bound the record is read, and the leg is the skill run's.
    const within = cards(runId, MAX_APPROVAL_ANSWERS);
    mostHandedOn(SENDER, within);
    await drain(await POST(post(posted(within))));
    expect(skillOfRun).toHaveBeenCalledWith(expect.any(String), runId);
    expect(context().get(SKILL_RUN_CONTEXT_KEY)).toBe(skill.slug);
    skillOfRun.mockRestore();
  });

  it("counts every answer in a request that answers a card, wherever in the conversation it sits", async () => {
    const runId = mintRunId(SENDER);
    const over = cards(runId, MAX_APPROVAL_ANSWERS + 1);

    // Spread over several messages, none of which is over the bound alone.
    const half = Math.ceil(over.length / 2);
    await expectRefused([
      ...USER_TURN,
      { id: "a1", role: "assistant", parts: over.slice(0, half) },
      { id: "a2", role: "assistant", parts: over.slice(half) },
    ]);
    // One answer the runtime acts on, beside more than the bound that it
    // does not: every answer in the request is counted.
    await expectRefused(endingOn([...over.map((part) => ({ ...part, type: "text", text: "sure" })), answered(runId, "call-real")]));
  });

  /* The count is of a request that answers a card. A new message from the
   * person answers nothing, whatever answered cards its history still
   * carries, so a conversation holding more of them than the bound is not
   * closed to the person: only an answer in it is refused. */
  it("a request that answers nothing is not counted: a new message goes on, whatever answered cards its history carries", async () => {
    const runId = mintRunId(SENDER);
    const over = cards(runId, MAX_APPROVAL_ANSWERS + 1);
    const newTurn = { id: "u2", role: "user", parts: [{ type: "text", text: "and now?" }] };

    for (const messages of [
      // Old cards in the history of a new turn.
      [...endingOn(over), newTurn],
      // Answers on parts that are no tool call's own: the runtime acts on none.
      endingOn(over.map((part) => ({ ...part, type: "text", text: "sure" }))),
    ]) {
      claimAgentRun.mockClear();
      const response = await POST(post({ messages }));
      await drain(response);
      expect(response.status).toBe(200);
      // A fresh turn: counted as a run, approving nothing, and nothing of
      // it kept as handed on.
      expect(claimAgentRun).toHaveBeenCalledTimes(1);
      expect(approvedCalls()).toEqual(new Set());
      expect(lastParams().runId).toEqual(expect.any(String));
    }
    for (const part of over) expect(wasApprovalAnswered(part.approval.id), part.toolCallId).toBe(false);

    // An answer in that conversation is still refused for the count.
    for (const watched of [claimAgentRun, handleChatStream, trackAgentRun, trackPlaygroundConfirm]) watched.mockClear();
    await expectRefused([...endingOn(over), newTurn, { id: "a2", role: "assistant", parts: [answered(runId, "call-new")] }]);
    // And an answered card that is not the user's still refuses a new message.
    const foreign = await POST(post({ messages: [...endingOn([...over, answered(mintRunId("someone-else"), "call-x")]), newTurn] }));
    expect(foreign.status).toBe(403);
    expect(await foreign.json()).toEqual({ error: "approval_not_found" });
  });

  it("says it is the count and nothing else: an approval that is not the user's is answered as it always was, and each is logged as what it was", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const runId = mintRunId(SENDER);
    const refusals = () => warn.mock.calls.map((args) => String(args[0])).filter((line) => line.includes("rejected"));
    /** Everything of a response a caller can read. */
    const read = async (response: Response) => ({
      status: response.status,
      headers: [...response.headers.entries()].sort(),
      body: Buffer.from(await response.arrayBuffer()).toString("hex"),
    });

    const overlong = await read(await POST(post({ messages: endingOn([answered(runId, "c".repeat(MAX_APPROVAL_ID_LENGTH))]) })));
    const foreign = await read(await POST(post({ messages: endingOn([answered(mintRunId("someone-else"), "call-1")]) })));
    const tooMany = await read(await POST(post({ messages: endingOn(cards(runId, MAX_APPROVAL_ANSWERS + 1)) })));

    // An approval that is not the user's, and an id no process issued: the
    // same response, status, headers, and every byte of the body.
    expect(foreign.status).toBe(403);
    expect(Buffer.from(foreign.body, "hex").toString("utf8")).toBe(JSON.stringify({ error: "approval_not_found" }));
    expect(overlong).toEqual(foreign);
    // The count names itself, and differs in that name alone. It is taken
    // before any answer is checked, so it says nothing of whose they are:
    // the same answer, over the count, whether or not they are the sender's.
    expect(tooMany.status).toBe(403);
    expect(Buffer.from(tooMany.body, "hex").toString("utf8")).toBe(JSON.stringify({ error: TOO_MANY_ANSWERS_ERROR }));
    expect(tooMany.headers.filter(([name]) => name !== "content-length")).toEqual(foreign.headers.filter(([name]) => name !== "content-length"));
    const othersOverCount = await read(await POST(post({ messages: endingOn(cards(mintRunId("someone-else"), MAX_APPROVAL_ANSWERS + 1)) })));
    expect(othersOverCount).toEqual(tooMany);

    // One log line each. An approval that is not the user's says so, with
    // how many; a request over the limit says that, with both numbers.
    expect(refusals()).toEqual([
      "[playground] rejected 1 approval(s) not owned by the session user",
      "[playground] rejected 1 approval(s) not owned by the session user",
      `[playground] rejected a request carrying ${MAX_APPROVAL_ANSWERS + 1} approval answers, over the limit of ${MAX_APPROVAL_ANSWERS}`,
      `[playground] rejected a request carrying ${MAX_APPROVAL_ANSWERS + 1} approval answers, over the limit of ${MAX_APPROVAL_ANSWERS}`,
    ]);
    expect(MAX_APPROVAL_ANSWERS).toBe(64);
    warn.mockRestore();
  });

  /* Of the answers a request carries, few may be ones the record has not
   * seen (`MAX_NEW_APPROVAL_ANSWERS`). The page posts each answer when it is
   * given, so a request from it gives one, and more only when the record no
   * longer holds answers of the step being answered. They are counted on
   * the last message, as every test of this block posts them. */
  describe("the answers among them that the record has not seen", () => {
    // A user of this block's own, for the limiter.
    const GIVER = "user-new-answers";
    beforeEach(() => {
      getSessionUserId.mockResolvedValue(GIVER);
    });
    /** Everything of a response a caller can read. */
    const read = async (response: Response) => ({
      status: response.status,
      headers: [...response.headers.entries()].sort(),
      body: Buffer.from(await response.arrayBuffer()).toString("hex"),
    });

    it("as many as a request may carry are taken: each approves its call and is kept", async () => {
      const parts = cards(mintRunId(GIVER), MAX_NEW_APPROVAL_ANSWERS);
      const response = await POST(post({ messages: endingOn(parts) }));
      await drain(response);

      expect(response.status).toBe(200);
      expect(approvedCalls()).toEqual(callIds(parts));
      for (const part of parts) expect(wasApprovalAnswered(part.approval.id), part.toolCallId).toBe(true);
      expect(claimAgentRun).not.toHaveBeenCalled();
      expect(trackPlaygroundConfirm).toHaveBeenCalledWith(expect.anything(), GIVER, "approved", MAX_NEW_APPROVAL_ANSWERS);
      expect(MAX_NEW_APPROVAL_ANSWERS).toBe(8);
    });

    it("one more refuses the whole request: no run, nothing taken, nothing kept, nothing handed on", async () => {
      const parts = cards(mintRunId(GIVER), MAX_NEW_APPROVAL_ANSWERS + 1);
      await expectRefused(endingOn(parts));
      // Neither on record nor held.
      for (const part of parts) expect(wasApprovalAnswered(part.approval.id), part.toolCallId).toBe(false);

      // Nothing of it was counted: one fewer of the same answers still count.
      const within = parts.slice(1);
      await drain(await POST(post({ messages: endingOn(within) })));
      expect(approvedCalls()).toEqual(callIds(within));
    });

    it("a request refused for it takes no place among the user's answer requests in flight", async () => {
      const parts = cards(mintRunId(GIVER), MAX_NEW_APPROVAL_ANSWERS + 1);
      for (let i = 0; i < MAX_ANSWER_REQUESTS_IN_FLIGHT + 1; i++) {
        const response = await POST(post({ messages: endingOn(parts) }));
        expect(response.status, String(i)).toBe(403);
      }
      const places = Array.from({ length: MAX_ANSWER_REQUESTS_IN_FLIGHT }, () => answerRequestStarted(GIVER));
      expect(places.every((place) => place !== null)).toBe(true);
    });

    it("an answer that says no is counted as one that says yes is", async () => {
      const half = MAX_NEW_APPROVAL_ANSWERS / 2;
      const runId = mintRunId(GIVER);
      await expectRefused(endingOn([...cards(runId, half), ...declinedCards(runId, half + 1)]));

      const yes = cards(mintRunId(GIVER), half);
      const no = declinedCards(mintRunId(GIVER), half);
      const response = await POST(post({ messages: endingOn([...yes, ...no]) }));
      await drain(response);
      expect(response.status).toBe(200);
      expect(approvedCalls()).toEqual(callIds(yes));
      expect(context().get(DECLINED_CALLS_KEY)).toEqual(callIds(no));
    });

    it("answers handed on before are not counted among them, wherever they sit", async () => {
      const runId = mintRunId(GIVER);
      const older = cards(mintRunId(GIVER), 20);
      for (const part of older) approvalAnswered(part.approval.id, GIVER);
      const fresh = Array.from({ length: MAX_NEW_APPROVAL_ANSWERS + 1 }, (_, i) => answered(runId, `new-${i}`));
      // Old and new in turn, so neither kind sits first or last.
      const mixed = (news: typeof fresh) => [...older.slice(0, 10), ...news.slice(0, 3), ...older.slice(10), ...news.slice(3)];

      await expectRefused(endingOn(mixed(fresh)));
      for (const part of fresh) expect(wasApprovalAnswered(part.approval.id), part.toolCallId).toBe(false);

      const within = fresh.slice(1);
      const response = await POST(post({ messages: endingOn(mixed(within)) }));
      await drain(response);
      expect(response.status).toBe(200);
      expect(approvedCalls()).toEqual(callIds(within));
    });

    it("nor are answers another request holds: the request goes on, and takes only the ones nobody took", async () => {
      const runId = mintRunId(GIVER);
      const elsewhere = Array.from({ length: 3 }, (_, i) => answered(runId, `held-${i}`));
      const holders = elsewhere.map((part) => takeApproval(part.approval.id, GIVER).take!);
      const fresh = cards(runId, MAX_NEW_APPROVAL_ANSWERS);

      const response = await POST(post({ messages: endingOn([...elsewhere, ...fresh]) }));
      await drain(response);
      expect(response.status).toBe(200);
      expect(approvedCalls()).toEqual(callIds(fresh));
      for (const holder of holders) holder.giveBack();
      // The held ones were left to their holder: given back, they are free.
      for (const part of elsewhere) expect(wasApprovalAnswered(part.approval.id), part.toolCallId).toBe(false);
    });

    it("is answered as a request over the count of all answers is, byte for byte, and logged as what it was", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const runId = mintRunId(GIVER);
      const tooManyNew = await read(await POST(post({ messages: endingOn(cards(runId, MAX_NEW_APPROVAL_ANSWERS + 1)) })));
      const tooMany = await read(await POST(post({ messages: endingOn(cards(runId, MAX_APPROVAL_ANSWERS + 1)) })));

      expect(tooManyNew.status).toBe(403);
      expect(tooManyNew).toEqual(tooMany);
      expect(warn.mock.calls.map((args) => String(args[0])).filter((line) => line.includes("rejected"))).toEqual([
        `[playground] rejected a request giving ${MAX_NEW_APPROVAL_ANSWERS + 1} new approval answers, over the limit of ${MAX_NEW_APPROVAL_ANSWERS}`,
        `[playground] rejected a request carrying ${MAX_APPROVAL_ANSWERS + 1} approval answers, over the limit of ${MAX_APPROVAL_ANSWERS}`,
      ]);
      warn.mockRestore();
    });

    it("is decided after whose the answers are: an approval that is not the user's among them is answered as it always was", async () => {
      const runId = mintRunId(GIVER);
      const alone = await read(await POST(post({ messages: endingOn([answered(mintRunId("someone-else"), "call-1")]) })));
      const among = await read(
        await POST(post({ messages: endingOn([...cards(runId, MAX_NEW_APPROVAL_ANSWERS), answered(mintRunId("someone-else"), "call-x")]) }))
      );
      const overlong = await read(
        await POST(post({ messages: endingOn([...cards(runId, MAX_NEW_APPROVAL_ANSWERS), answered(runId, "c".repeat(MAX_APPROVAL_ID_LENGTH))]) }))
      );

      expect(alone.status).toBe(403);
      expect(Buffer.from(alone.body, "hex").toString("utf8")).toBe(JSON.stringify({ error: "approval_not_found" }));
      expect(among).toEqual(alone);
      expect(overlong).toEqual(alone);
      expect(handleChatStream).not.toHaveBeenCalled();
    });

    it("a new message is not counted: any number of answered cards the record has not seen ride in its history", async () => {
      const unseen = cards(mintRunId(GIVER), MAX_APPROVAL_ANSWERS);
      const response = await POST(post({ messages: [...endingOn(unseen), { id: "u2", role: "user", parts: [{ type: "text", text: "and now?" }] }] }));
      await drain(response);

      expect(response.status).toBe(200);
      expect(claimAgentRun).toHaveBeenCalledTimes(1);
      expect(approvedCalls()).toEqual(new Set());
      for (const part of unseen) expect(wasApprovalAnswered(part.approval.id), part.toolCallId).toBe(false);
    });
  });

  /* A request answers the cards of its last message. An answered card on an
   * earlier message is left from a run the person has moved past: the
   * request does not take it, approve its call, or hand it to the runtime,
   * and it is not counted among the answers the record has not seen. It is
   * still read for whose it is, for the count of all answers, and for what
   * the leg may do. */
  describe("the answered cards on messages before the last", () => {
    // A user of this block's own, for the limiter.
    const ASKER = "user-last-message";
    /** More than one request may give of answers the record has not seen. */
    const MANY = MAX_NEW_APPROVAL_ANSWERS + 1;
    beforeEach(() => {
      getSessionUserId.mockResolvedValue(ASKER);
    });
    /** A posted conversation: an earlier message of the agent's with the
     * given parts, a new message of the person's, and the agent's last
     * message with the given parts. */
    const across = (earlier: unknown[], last: unknown[]) => [
      ...USER_TURN,
      { id: "a1", role: "assistant", parts: earlier },
      { id: "u2", role: "user", parts: [{ type: "text", text: "again please" }] },
      { id: "a2", role: "assistant", parts: last },
    ];
    /** Each call the runtime was handed on an agent message, and its state. */
    const handedOn = () =>
      (lastParams().messages as Array<{ role: string; parts: Array<{ toolCallId?: string; state?: string }> }>)
        .filter((message) => message.role === "assistant")
        .flatMap((message) => message.parts.map((part) => [part.toolCallId, part.state]));
    /** What was said of the answers taken: yes or no, and of how many. */
    const reported = () => trackPlaygroundConfirm.mock.calls.map((call) => [call[2], call[3]]);

    it("many the record has not seen, and one card answered now: the request is taken as one answer, and only its call is approved", async () => {
      const old = cards(mintRunId(ASKER), MANY);
      const now = answered(mintRunId(ASKER), "call-now");
      const response = await POST(post({ messages: across(old, [now]) }));
      await drain(response);

      expect(response.status).toBe(200);
      expect(approvedCalls()).toEqual(new Set(["call-now"]));
      expect(reported()).toEqual([["approved", 1]]);
      // The run is the one the card answered now names.
      expect(response.headers.get(RUN_ID_HEADER)).toBe(now.approval.id.slice(0, now.approval.id.lastIndexOf("::")));
      // The runtime is handed the earlier calls with no answer on them.
      expect(handedOn()).toEqual([...old.map((part) => [part.toolCallId, "input-available"]), ["call-now", "approval-responded"]]);
      // None of them was taken or kept: neither on record nor held.
      for (const part of old) expect(wasApprovalAnswered(part.approval.id), part.toolCallId).toBe(false);
      expect(wasApprovalAnswered(now.approval.id)).toBe(true);
    });

    it("the same once the record has let go of them at the end of its lifetime", async () => {
      const old = cards(mintRunId(ASKER), MANY);
      for (const part of old) approvalAnswered(part.approval.id, ASKER);
      const started = Date.now();
      const clock = vi.spyOn(Date, "now").mockImplementation(() => started + RUN_REGISTRY_TTL_MS + 1);
      try {
        for (const part of old) expect(wasApprovalAnswered(part.approval.id), part.toolCallId).toBe(false);
        const response = await POST(post({ messages: across(old, [answered(mintRunId(ASKER), "call-now")]) }));
        await drain(response);

        expect(response.status).toBe(200);
        expect(approvedCalls()).toEqual(new Set(["call-now"]));
        expect(reported()).toEqual([["approved", 1]]);
        expect(handedOn()).toEqual([...old.map((part) => [part.toolCallId, "input-available"]), ["call-now", "approval-responded"]]);
        for (const part of old) expect(wasApprovalAnswered(part.approval.id), part.toolCallId).toBe(false);
      } finally {
        clock.mockRestore();
      }
    });

    it("answers the record has not seen on the last message are still counted, whatever sits before it", async () => {
      const old = cards(mintRunId(ASKER), 3);
      const runId = mintRunId(ASKER);
      const fresh = Array.from({ length: MANY }, (_, i) => answered(runId, `new-${i}`));
      await expectRefused(across(old, fresh));

      const within = fresh.slice(1);
      await drain(await POST(post({ messages: across(old, within) })));
      expect(approvedCalls()).toEqual(callIds(within));
      for (const part of old) expect(wasApprovalAnswered(part.approval.id), part.toolCallId).toBe(false);
    });

    it("alone, with no answer on the last message: the request is answered here, nothing is taken, and the runtime is handed nothing", async () => {
      const old = cards(mintRunId(ASKER), 2);
      const response = await POST(post({ messages: across(old, [{ type: "text", text: "which one?" }]) }));

      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: NO_NEW_ANSWER_ERROR });
      expect(handleChatStream).not.toHaveBeenCalled();
      expect(claimAgentRun).not.toHaveBeenCalled();
      expect(trackPlaygroundConfirm).not.toHaveBeenCalled();
      for (const part of old) expect(wasApprovalAnswered(part.approval.id), part.toolCallId).toBe(false);
      // No place in flight was kept.
      const places = Array.from({ length: MAX_ANSWER_REQUESTS_IN_FLIGHT }, () => answerRequestStarted(ASKER));
      expect(places.every((place) => place !== null)).toBe(true);
    });

    it("beside an answer on the last message that was taken before: answered here too, and the earlier one is not taken in its place", async () => {
      const old = answered(mintRunId(ASKER), "call-old");
      const spent = answered(mintRunId(ASKER), "call-spent");
      approvalAnswered(spent.approval.id, ASKER);
      const response = await POST(post({ messages: across([old], [spent]) }));

      expect(response.status).toBe(409);
      expect(handleChatStream).not.toHaveBeenCalled();
      expect(wasApprovalAnswered(old.approval.id)).toBe(false);
    });

    it("a no among them still declines its call, and a yes among them approves nothing", async () => {
      const runId = mintRunId(ASKER);
      const old = [answered(runId, "old-yes"), answered(runId, "old-no", false)];
      await drain(await POST(post({ messages: across(old, [answered(mintRunId(ASKER), "call-now")]) })));

      expect(approvedCalls()).toEqual(new Set(["call-now"]));
      expect(context().get(DECLINED_CALLS_KEY)).toEqual(new Set(["old-no"]));
      expect(reported()).toEqual([["approved", 1]]);
    });

    it("the same card answered on an earlier message and on the last is one answer, read from the last", async () => {
      const runId = mintRunId(ASKER);
      await drain(await POST(post({ messages: across([answered(runId, "call-1")], [answered(runId, "call-1", false)]) })));
      expect(approvedCalls()).toEqual(new Set());
      expect(context().get(DECLINED_CALLS_KEY)).toEqual(new Set(["call-1"]));
      expect(reported()).toEqual([["denied", 1]]);

      const other = mintRunId(ASKER);
      await drain(await POST(post({ messages: across([answered(other, "call-2", false)], [answered(other, "call-2")]) })));
      // A no anywhere in the request declines the call.
      expect(context().get(DECLINED_CALLS_KEY)).toEqual(new Set(["call-2"]));
    });

    it("they are still read for whose they are, and for the count of all answers", async () => {
      const now = answered(mintRunId(ASKER), "call-now");
      const foreign = await POST(post({ messages: across([answered(mintRunId("someone-else"), "call-old")], [now]) }));
      expect(foreign.status).toBe(403);
      expect(await foreign.json()).toEqual({ error: "approval_not_found" });

      await expectRefused(across(cards(mintRunId(ASKER), MAX_APPROVAL_ANSWERS), [now]));
      expect(wasApprovalAnswered(now.approval.id)).toBe(false);
    });
  });

  /* Either count is refused by its own name only once the conversation is
   * known to be the sender's. A request for a conversation that is not
   * theirs is answered as any such request is, whatever it carries. */
  it("a request over either count for a conversation that is not the sender's gets that conversation's refusal, never the count's", async () => {
    const runId = mintRunId(SENDER);
    userOwnsThread.mockResolvedValue(false);
    const plain = await POST(post({ messages: USER_TURN, threadId: "someone-elses-thread" }));
    const plainBody = await plain.text();
    expect(plain.status).toBe(404);

    for (const count of OVER_A_COUNT) {
      const response = await POST(post({ messages: endingOn(cards(runId, count)), threadId: "someone-elses-thread" }));
      expect(response.status, String(count)).toBe(404);
      const body = await response.text();
      expect(body, String(count)).toBe(plainBody);
      expect(body).not.toContain(TOO_MANY_ANSWERS_ERROR);
    }
    expect(handleChatStream).not.toHaveBeenCalled();
    expect(claimAgentRun).not.toHaveBeenCalled();
    for (const part of cards(runId, MAX_APPROVAL_ANSWERS + 1)) expect(wasApprovalAnswered(part.approval.id)).toBe(false);

    // The control: the same requests for a conversation of the sender's own
    // are refused for the count.
    userOwnsThread.mockResolvedValue(true);
    for (const count of OVER_A_COUNT) {
      const response = await POST(post({ messages: endingOn(cards(runId, count)), threadId: "the-senders-own-thread" }));
      expect(response.status, String(count)).toBe(403);
      expect(await response.json()).toEqual({ error: TOO_MANY_ANSWERS_ERROR });
    }
  });

  it("one user's request with more answers than the record holds leaves another user's counted answer in place", async () => {
    getSessionUserId.mockResolvedValue(OTHER);
    const theirs = answered(mintRunId(OTHER), "call-1");
    await drain(await POST(post({ messages: endingOn([theirs]) })));
    expect(wasApprovalAnswered(theirs.approval.id)).toBe(true);

    getSessionUserId.mockResolvedValue(SENDER);
    const response = await POST(post({ messages: endingOn(cards(mintRunId(SENDER), MORE_THAN_THE_RECORD)) }));
    await response.text();

    expect(wasApprovalAnswered(theirs.approval.id), "another user's counted answer was dropped").toBe(true);
    expect(response.status).toBe(403);
    // So it still counts once: posted again, it approves nothing, and is
    // answered as an answer already handed on.
    getSessionUserId.mockResolvedValue(OTHER);
    handleChatStream.mockClear();
    const again = await POST(post({ messages: endingOn([theirs]) }));
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: NO_NEW_ANSWER_ERROR });
    expect(handleChatStream).not.toHaveBeenCalled();
  });

  it("nor do one user's many requests within the bound: their answers make room among their own", async () => {
    getSessionUserId.mockResolvedValue(OTHER);
    const theirs = answered(mintRunId(OTHER), "call-1");
    await drain(await POST(post({ messages: endingOn([theirs]) })));

    // A user of this test's own, for the limiter: it posts many requests.
    getSessionUserId.mockResolvedValue("user-many-requests");
    let latest: ReturnType<typeof cards> = [];
    for (let sent = 0; sent < MORE_THAN_THE_RECORD; sent += MAX_APPROVAL_ANSWERS) {
      latest = cards(mintRunId("user-many-requests"), MAX_APPROVAL_ANSWERS);
      mostHandedOn("user-many-requests", latest);
      const response = await POST(post({ messages: endingOn(latest) }));
      await response.text();
      expect(response.status).toBe(200);
    }

    expect(wasApprovalAnswered(theirs.approval.id), "another user's counted answer was dropped").toBe(true);
    // The user who posted them keeps the answers of their latest request.
    for (const part of latest) expect(wasApprovalAnswered(part.approval.id), part.toolCallId).toBe(true);
  });
});

/* A request claims no run only when it is the answer to a waiting call. One
 * that ends on an assistant message and carries only answers the runtime
 * does not act on starts a run, so the route treats it as the fresh turn it
 * is: it is counted, held to the allowance, given a run of its own, and
 * given back if it dies. */
describe("a request that starts a run is counted as one", () => {
  const OWNER = "user-counted";
  const WRITE = "gws-mcp__docs_create";

  beforeEach(() => {
    resetRunRegistry();
    // A user of this block's own, for the dashboard limiter's sake.
    getSessionUserId.mockResolvedValue(OWNER);
    handleChatStream.mockImplementation(async () => chunkStream([{ type: "start" }, { type: "finish" }]));
  });

  /** An answered card for a call of one of the user's own runs. */
  const answered = (runId: string, over: Record<string, unknown> = {}) => ({
    type: `tool-${WRITE}`,
    toolCallId: "call-1",
    state: "approval-responded",
    input: { title: "draft" },
    approval: { id: `${runId}::call-1`, approved: true },
    ...over,
  });
  const endingOn = (...parts: unknown[]) => [...USER_TURN, { id: "a1", role: "assistant", parts }];
  const context = () => lastParams().requestContext as { get: (k: string) => unknown };

  /* Answers the runtime does not act on. */
  const NOT_ACTED_ON: Array<[string, (runId: string) => Record<string, unknown>]> = [
    ["on a part that is not a tool call", (r) => answered(r, { type: "text", text: "sure" })],
    ["on a data part", (r) => answered(r, { type: "data-note" })],
    ["on a part that names another call", (r) => answered(r, { toolCallId: "call-2" })],
    ["on a part that names no call", (r) => answered(r, { toolCallId: undefined })],
    ["whose id names no call", (r) => answered(r, { toolCallId: "", approval: { id: `${r}::`, approved: true } })],
  ];

  it.each(NOT_ACTED_ON)("an answer %s: the request is counted, and runs as a run of its own", async (_label, part) => {
    const borrowed = mintRunId(OWNER);
    const response = await POST(post({ messages: endingOn(part(borrowed)) }));
    await drain(response);

    expect(response.status).toBe(200);
    // Counted, and reported, as any fresh turn is.
    expect(claimAgentRun).toHaveBeenCalledTimes(1);
    expect(claimAgentRun).toHaveBeenCalledWith(expect.anything(), OWNER, RUN_CAP);
    expect(trackPlaygroundMessage).toHaveBeenCalledTimes(1);
    expect(trackAgentRun).toHaveBeenCalledTimes(1);
    expect(response.headers.get("x-playground-runs-remaining")).toBe("24");
    // Nobody answered anything.
    expect(trackPlaygroundConfirm).not.toHaveBeenCalled();
    expect(context().get(APPROVED_CALLS_KEY)).toEqual(new Set());
    // A run of its own: a new id, handed to the runtime, and on record. The
    // run the answer names lends it nothing, its token count included.
    const runId = lastParams().runId as string;
    expect(typeof runId).toBe("string");
    expect(runId).not.toBe(borrowed);
    expect(ownsRunId(OWNER, runId)).toBe(true);
    expect(context().get(RUN_ID_CONTEXT_KEY)).toBe(runId);
    expect(response.headers.get(RUN_ID_HEADER)).toBe(runId);
    expect(runStatus(response.headers.get(THREAD_ID_HEADER)!)).toMatchObject({ runId });
    // The answer was handed to nobody, so it is not spent.
    expect(wasApprovalAnswered(`${borrowed}::call-1`)).toBe(false);
  });

  it("is refused when the allowance is used up, and reaches no model", async () => {
    claimAgentRun.mockResolvedValue({ ok: false, used: RUN_CAP });
    for (const [, part] of NOT_ACTED_ON) {
      const response = await POST(post({ messages: endingOn(part(mintRunId(OWNER))) }));
      expect(response.status).toBe(429);
      expect(await response.json()).toEqual({ error: "cap_exceeded", cap: RUN_CAP });
    }
    expect(handleChatStream).not.toHaveBeenCalled();
    expect(trackPlaygroundCapHit).toHaveBeenCalledTimes(NOT_ACTED_ON.length);
  });

  it("is given back when the turn dies before it produced anything", async () => {
    handleChatStream.mockRejectedValue(new Error("the runtime could not read the request"));
    const response = await POST(post({ messages: endingOn(answered(mintRunId(OWNER), { type: 7 })) }));
    expect(response.status).toBe(500);
    expect(claimAgentRun).toHaveBeenCalledTimes(1);
    expect(refundAgentRun).toHaveBeenCalledTimes(1);
  });

  it("is still refused whole when one of its answers is for a run that is not the user's", async () => {
    const response = await POST(
      post({ messages: endingOn(answered(mintRunId(OWNER), { type: "text" }), answered(mintRunId("someone-else"), { toolCallId: "call-2" })) })
    );
    expect(response.status).toBe(403);
    expect(claimAgentRun).not.toHaveBeenCalled();
    expect(handleChatStream).not.toHaveBeenCalled();
  });

  it("the answer to a waiting call beside ones that are not acted on is still an answer: nothing is claimed", async () => {
    const runId = mintRunId(OWNER);
    const parts = [answered(runId, { type: "text" }), answered(runId, { toolCallId: "call-2", approval: { id: `${runId}::call-2`, approved: true } })];
    const response = await POST(post({ messages: endingOn(...parts) }));
    await drain(response);

    expect(claimAgentRun).not.toHaveBeenCalled();
    expect(trackAgentRun).not.toHaveBeenCalled();
    expect(lastParams().runId).toBeUndefined();
    expect(context().get(RUN_ID_CONTEXT_KEY)).toBe(runId);
    expect(context().get(APPROVED_CALLS_KEY)).toEqual(new Set(["call-2"]));
    // The confirm event counts the answers that were given, not the others.
    expect(trackPlaygroundConfirm).toHaveBeenCalledWith(expect.anything(), OWNER, "approved", 1);
  });

  it("the run an answer leg belongs to is the answered call's, not the first part's", async () => {
    const other = mintRunId(OWNER);
    const resumed = mintRunId(OWNER);
    const parts = [answered(other, { type: "text" }), answered(resumed)];
    await drain(await POST(post({ messages: endingOn(...parts) })));
    expect(context().get(RUN_ID_CONTEXT_KEY)).toBe(resumed);
  });
});
