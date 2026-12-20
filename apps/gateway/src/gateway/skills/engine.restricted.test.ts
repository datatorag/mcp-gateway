import { beforeEach, describe, expect, it, vi } from "vitest";

/* A scheduled run is handed the accounts whose tools it gets: a restricted
 * service's account (Slack here) is named only to a user entitled to it. */

const generate = vi.fn();
vi.mock("@/mastra", () => ({
  getMastra: () => ({ getAgent: () => ({ generate: (...a: unknown[]) => generate(...a) }) }),
  DATATORAG_AGENT_ID: "datatorag-playground",
}));
vi.mock("../connected-accounts", () => ({
  listConnectedAccounts: async () => [
    { connectorType: "google-workspace", accountEmail: "me@example.com", isDefault: true },
    { connectorType: "slack", accountEmail: "slack-me@example.com", isDefault: true },
  ],
}));
vi.mock("../playground/threads", () => ({ setThreadTitleIfEmpty: async () => {} }));
vi.mock("../track", () => ({ trackAgentRun: () => {} }));
const isAdmin = vi.fn();
vi.mock("../admin", () => ({ isAdmin: (...a: unknown[]) => isAdmin(...a) }));

import { readSkillFiles } from "@/lib/skills";
import { mastraEngine } from "./engine";

describe("mastraEngine and a restricted service's account", () => {
  // A skill with no recognisable service is handed every account.
  const skill = { ...readSkillFiles()[0], tools: [] as string[] };

  beforeEach(() => {
    vi.clearAllMocks();
    generate.mockResolvedValue({ text: "Done.", steps: [] });
  });

  it("names no Slack account to a user who is not staff, and keeps the others", async () => {
    isAdmin.mockResolvedValue(false);
    await mastraEngine({} as never)({ userId: "user-1", skill, threadId: "t1", runId: "r1" });
    const text = generate.mock.calls[0]![0] as string;
    expect(text).toContain("me@example.com");
    expect(text).not.toContain("slack-me@example.com");
  });

  it("names it to staff", async () => {
    isAdmin.mockResolvedValue(true);
    await mastraEngine({} as never)({ userId: "user-1", skill, threadId: "t1", runId: "r1" });
    expect(generate.mock.calls[0]![0] as string).toContain("slack-me@example.com");
  });
});
