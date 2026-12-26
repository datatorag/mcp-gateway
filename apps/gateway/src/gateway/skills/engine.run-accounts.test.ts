import { beforeEach, describe, expect, it, vi } from "vitest";

/* A scheduled run lists its accounts through the one function the Agent
 * page and the chat route use. The runtime is mocked to the one call the
 * engine makes; what is judged is the list that reaches the run message. */

const generate = vi.fn();
vi.mock("@/mastra", () => ({
  getMastra: () => ({ getAgent: () => ({ generate: (...a: unknown[]) => generate(...a) }) }),
  DATATORAG_AGENT_ID: "datatorag-playground",
}));
// What a lookup of the engine's own would read: a different account from the
// one the shared function answers, so the two cannot be mistaken.
vi.mock("../connected-accounts", () => ({
  listConnectedAccounts: async () => [
    { connectorType: "google-workspace", accountEmail: "own-lookup@example.com", isDefault: true },
  ],
}));
vi.mock("../playground/threads", () => ({ setThreadTitleIfEmpty: async () => {} }));
vi.mock("../track", () => ({ trackAgentRun: () => {} }));
const runAccountsFor = vi.fn();
vi.mock("./run-accounts", () => ({ runAccountsFor: (...a: unknown[]) => runAccountsFor(...a) }));

import { readSkillFiles, runAccountsFrom, skillRunMessage } from "@/lib/skills";
import { mastraEngine } from "./engine";

describe("mastraEngine and the accounts of a scheduled run", () => {
  const skill = readSkillFiles().find((s) => s.slug === "morning-brief")!;
  const shared = runAccountsFrom([
    { connectorType: "google-workspace", accountEmail: "shared-function@example.com", isDefault: true },
  ]);
  const db = { marker: "the engine's database" } as never;

  beforeEach(() => {
    generate.mockReset();
    generate.mockResolvedValue({ text: "Brief sent.", steps: [] });
    runAccountsFor.mockReset();
    runAccountsFor.mockResolvedValue(shared);
  });

  it("asks the shared function once, for the run's user, and sends the runtime its list", async () => {
    await mastraEngine(db)({ userId: "user-1", skill, threadId: "t1", runId: "r1" });
    expect(runAccountsFor.mock.calls).toEqual([[db, "user-1"]]);
    const text = generate.mock.calls[0]![0] as string;
    expect(text.startsWith(skillRunMessage(skill, shared))).toBe(true);
    expect(text).toContain("shared-function@example.com");
    expect(text).not.toContain("own-lookup@example.com");
  });

  it("does not start the run when the shared function refuses", async () => {
    runAccountsFor.mockRejectedValue(new Error("role read failed"));
    await expect(mastraEngine(db)({ userId: "user-1", skill, threadId: "t1", runId: "r1" })).rejects.toThrow("role read failed");
    expect(generate).not.toHaveBeenCalled();
  });
});
