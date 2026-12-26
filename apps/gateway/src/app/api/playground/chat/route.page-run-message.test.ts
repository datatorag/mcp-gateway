import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { UIMessageChunk } from "ai";

/**
 * The Agent page seeds a skill's run message, and the chat route rebuilds
 * that message and compares the two texts whole. Both read the account list
 * from one lookup, so the message the real page seeds is the one the real
 * route expects, and a lookup that fails gives neither side a message.
 */

const USER = "user-page-run-message";
const SLUG = "inbox-and-channels";

/* -------------------------------------------------------------------------- */
/* What both sides read                                                        */
/* -------------------------------------------------------------------------- */

vi.mock("@/lib/session", () => ({ getSessionUserId: async () => USER }));
vi.mock("@/lib/db", () => {
  const chain = { select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ plan: "free" }] }) }) }) };
  return { db: chain, getDb: () => chain };
});
const listConnectedAccounts = vi.fn(async (..._args: unknown[]): Promise<unknown[]> => []);
vi.mock("@/gateway/connected-accounts", () => ({
  listConnectedAccounts: (...args: unknown[]) => listConnectedAccounts(...args),
}));
const isAdmin = vi.fn(async (..._args: unknown[]) => false);
vi.mock("@/gateway/admin", () => ({ isAdmin: (...args: unknown[]) => isAdmin(...args) }));
/** One skill that needs mail, notes, and a restricted service. */
vi.mock("@/lib/skills", async (orig) => {
  const real = await orig<typeof import("@/lib/skills")>();
  const skill = {
    ...real.readSkillFiles()[0],
    slug: "inbox-and-channels",
    title: "Inbox and channels",
    tools: ["gmail_search", "notion_search", "slack_channels_list"],
  };
  return { ...real, getSkillBySlug: async (slug: string) => (slug === skill.slug ? skill : null) };
});

/* -------------------------------------------------------------------------- */
/* What the page needs                                                         */
/* -------------------------------------------------------------------------- */

vi.mock("next/navigation", () => ({
  redirect: vi.fn(() => {
    throw new Error("redirected");
  }),
}));
vi.mock("@/app/dashboard/agent/agent-client", () => ({ AgentClient: () => null }));
vi.mock("@/gateway/connections-view", () => ({
  loadConnectionsView: async () => ({ accounts: [], connections: [] }),
}));

/* -------------------------------------------------------------------------- */
/* What the route needs                                                        */
/* -------------------------------------------------------------------------- */

vi.mock("@datatorag-mcp/config", async (orig) => ({
  ...(await orig<typeof import("@datatorag-mcp/config")>()),
  getEnv: () => ({ ANTHROPIC_API_KEY: "test-key", PLAYGROUND_MODEL: "claude-haiku-4-5", PLAYGROUND_MESSAGE_CAP: 20 }),
}));
const claimAgentRun = vi.fn(async (..._args: unknown[]) => ({ ok: true, used: 1, remaining: 24 }));
vi.mock("@/gateway/usage/period", async (orig) => ({
  ...(await orig<typeof import("@/gateway/usage/period")>()),
  capExempt: async () => false,
  claimAgentRun: (...args: unknown[]) => claimAgentRun(...args),
  refundAgentRun: async () => {},
}));
vi.mock("@/gateway/usage/run-usage", () => ({ recordRunUsage: async () => {} }));
const trackAgentRun = vi.fn();
vi.mock("@/gateway/track", () => ({
  trackPlaygroundMessage: vi.fn(),
  trackPlaygroundCapHit: vi.fn(),
  trackPlaygroundConfirm: vi.fn(),
  trackPlaygroundRunCeilingHit: vi.fn(),
  trackPlaygroundRunEnded: vi.fn(),
  trackAgentRun: (...args: unknown[]) => trackAgentRun(...args),
  trackToolCall: vi.fn(),
}));
vi.mock("@/gateway/playground/threads", () => ({
  userOwnsThread: async () => true,
  setThreadTitleIfEmpty: async () => {},
}));
vi.mock("@/mastra", () => ({
  getMastra: () => ({ mastra: true }),
  DATATORAG_AGENT_ID: "datatorag-playground",
}));
const handleChatStream = vi.fn();
vi.mock("@mastra/ai-sdk", () => ({
  handleChatStream: (...args: unknown[]) => handleChatStream(...args),
}));

import AgentPage from "@/app/dashboard/agent/page";
import { SKILL_RUN_CONTEXT_KEY } from "@/mastra/mcp/client";
import { SKILL_RUN_MAX_STEPS } from "@/mastra/run-steps";
import { POST } from "./route";

const ROWS = [
  { connectorType: "notion", accountEmail: "notes@example.com", isDefault: true },
  { connectorType: "google-workspace", accountEmail: "b@example.com", isDefault: false },
  { connectorType: "slack", accountEmail: "slack-a@example.com", isDefault: true },
  { connectorType: "google-workspace", accountEmail: "a@example.com", isDefault: true },
];

/** The run message the page hands its client for the skill deep link. */
async function seededByThePage(): Promise<string> {
  const element = (await AgentPage({ searchParams: Promise.resolve({ skill: SLUG }) })) as {
    props: { seedSkill: { message: string } | null };
  };
  return element.props.seedSkill!.message;
}

/** The turn as the page sends it: the seeded text, trimmed, beside the slug. */
function sentByThePage(message: string): NextRequest {
  return new NextRequest("http://localhost/api/playground/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      messages: [{ id: "u1", role: "user", parts: [{ type: "text", text: message.trim() }] }],
      skill: SLUG,
      skillTrigger: "manual",
    }),
  });
}

/** What the route handed the runtime on its most recent call. */
function handed(): { maxSteps?: number; requestContext: { get: (key: string) => unknown } } {
  return (handleChatStream.mock.calls.at(-1)![0] as { params: never }).params;
}

function expectSkillRun(): void {
  expect(trackAgentRun).toHaveBeenLastCalledWith(
    expect.anything(),
    USER,
    expect.objectContaining({ skill: SLUG, trigger: "manual" })
  );
  expect(handed().requestContext.get(SKILL_RUN_CONTEXT_KEY)).toBe(SLUG);
  expect(handed().maxSteps).toBe(SKILL_RUN_MAX_STEPS);
}

describe("the run message the page seeds, at the chat route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listConnectedAccounts.mockResolvedValue(ROWS);
    isAdmin.mockResolvedValue(false);
    handleChatStream.mockImplementation(
      async () =>
        new ReadableStream<UIMessageChunk>({
          start(controller) {
            controller.enqueue({ type: "start" });
            controller.enqueue({ type: "finish" });
            controller.close();
          },
        })
    );
  });

  it("is a skill run for a user with several accounts", async () => {
    isAdmin.mockResolvedValue(true);
    const message = await seededByThePage();
    for (const row of ROWS) expect(message).toContain(row.accountEmail);

    await (await POST(sentByThePage(message))).text();
    expectSkillRun();
  });

  it("is a skill run, and names no restricted account, for a user who is not entitled to that service", async () => {
    const message = await seededByThePage();
    expect(message).toContain("a@example.com");
    expect(message).toContain("notes@example.com");
    expect(message).not.toContain("slack-a@example.com");

    await (await POST(sentByThePage(message))).text();
    expectSkillRun();
  });

  it("when the role cannot be read, the page seeds no message and the route starts no run", async () => {
    isAdmin.mockResolvedValue(true);
    const seededEarlier = await seededByThePage();

    isAdmin.mockRejectedValue(new Error("role read failed"));
    await expect(seededByThePage()).rejects.toThrow("role read failed");

    const response = await POST(sentByThePage(seededEarlier));
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("role read failed");
    expect(claimAgentRun).not.toHaveBeenCalled();
    expect(trackAgentRun).not.toHaveBeenCalled();
    expect(handleChatStream).not.toHaveBeenCalled();
  });
});
