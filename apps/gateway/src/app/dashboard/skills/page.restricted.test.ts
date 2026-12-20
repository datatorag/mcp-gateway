/**
 * The dashboard skills page tells the client which services are connected:
 * a restricted service (Slack here) only for a user entitled to it, so a
 * Slack skill's Run button is not offered to a user who is not staff.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/session", () => ({ getSessionUserId: vi.fn(async () => "user-1") }));
vi.mock("next/navigation", () => ({
  redirect: vi.fn(() => {
    throw new Error("redirected");
  }),
}));
vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/gateway/connections-view", () => ({
  loadConnectionsView: async () => ({
    accounts: [{ connectorType: "google-workspace" }, { connectorType: "slack" }],
    connections: [{ service: "slack" }],
  }),
}));
vi.mock("@/gateway/skills/schedules", () => ({ listSchedulesForUser: async () => [] }));
vi.mock("./skills-client", () => ({ SkillsClient: () => null }));
const isAdmin = vi.fn();
vi.mock("@/gateway/admin", () => ({ isAdmin: (...a: unknown[]) => isAdmin(...a) }));

import DashboardSkillsPage from "./page";

async function connected(): Promise<string[]> {
  const element = (await DashboardSkillsPage()) as { props: { connected: string[] } };
  return element.props.connected;
}

describe("the dashboard skills page and a restricted service", () => {
  beforeEach(() => vi.clearAllMocks());

  it("does not count Slack as connected for a user who is not staff", async () => {
    isAdmin.mockResolvedValue(false);
    expect(await connected()).toEqual(["google-workspace"]);
  });

  it("counts it for staff", async () => {
    isAdmin.mockResolvedValue(true);
    expect(await connected()).toEqual(["google-workspace", "slack"]);
  });
});
