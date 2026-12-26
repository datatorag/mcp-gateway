/**
 * The skill deep link's run message names the accounts whose tools the run
 * gets: a restricted service's account (Slack here) only for a user entitled
 * to it.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/session", () => ({ getSessionUserId: vi.fn(async () => "user-1") }));
vi.mock("next/navigation", () => ({
  redirect: vi.fn(() => {
    throw new Error("redirected");
  }),
}));
vi.mock("./agent-client", () => ({ AgentClient: () => null }));
vi.mock("@/gateway/connections-view", () => ({
  loadConnectionsView: async () => ({ accounts: [], connections: [] }),
}));
vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/gateway/connected-accounts", () => ({
  listConnectedAccounts: async () => [
    { connectorType: "google-workspace", accountEmail: "me@example.com", isDefault: true },
    { connectorType: "slack", accountEmail: "slack-me@example.com", isDefault: true },
  ],
}));
const isAdmin = vi.fn();
vi.mock("@/gateway/admin", () => ({ isAdmin: (...a: unknown[]) => isAdmin(...a) }));
// A skill with no recognisable service is handed every account.
vi.mock("@/lib/skills", async (orig) => {
  const real = await orig<typeof import("@/lib/skills")>();
  const skill = { ...real.readSkillFiles()[0], slug: "any-skill", tools: [] as string[] };
  return { ...real, getSkillBySlug: async (slug: string) => (slug === skill.slug ? skill : null) };
});

import AgentPage from "./page";

async function message(): Promise<string> {
  const element = (await AgentPage({ searchParams: Promise.resolve({ skill: "any-skill" }) })) as {
    props: { seedSkill: { message: string } | null };
  };
  return element.props.seedSkill!.message;
}

describe("the agent page's skill deep link and a restricted service's account", () => {
  beforeEach(() => vi.clearAllMocks());

  it("names no Slack account to a user who is not staff, and keeps the others", async () => {
    isAdmin.mockResolvedValue(false);
    const text = await message();
    expect(text).toContain("me@example.com");
    expect(text).not.toContain("slack-me@example.com");
  });

  it("names it to staff", async () => {
    isAdmin.mockResolvedValue(true);
    expect(await message()).toContain("slack-me@example.com");
  });

  it("seeds no run message when the role cannot be read: the render fails", async () => {
    isAdmin.mockRejectedValue(new Error("role read failed"));
    await expect(message()).rejects.toThrow("role read failed");
  });
});
