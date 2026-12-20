/**
 * createSchedule's connected set reads the access view: a skill that needs a
 * restricted service (Slack here) is refused as not connected for a holder
 * who is not staff, because the run would not be handed Slack's tools, and
 * passes that check for staff.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Database } from "@datatorag-mcp/db";

vi.mock("./../connected-services", () => ({ listConnectedServiceIds: vi.fn(async () => new Set(["slack"])) }));
const isAdmin = vi.fn();
vi.mock("./../admin", () => ({ isAdmin: (...args: unknown[]) => isAdmin(...args) }));
vi.mock("@/lib/skills", async (orig) => {
  const real = await orig<typeof import("@/lib/skills")>();
  const skill = { ...real.readSkillFiles()[0], slug: "slack-digest", title: "Slack digest", tools: ["slack_channels_list"] };
  return { ...real, getSkillBySlug: async (slug: string) => (slug === skill.slug ? skill : null) };
});

const { createSchedule } = await import("./schedules");

const INPUT = { slug: "slack-digest", cadence: "daily" as const, hour: 7, minute: 0, weekday: null, timezone: "UTC" };
// Answers the existing-schedule lookup with one row, so a call that passes
// the connected check stops at "exists" without writing.
const db = {
  select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ id: "sched-1" }] }) }) }),
} as unknown as Database;

describe("createSchedule and a restricted service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    isAdmin.mockResolvedValue(false);
  });

  it("refuses a holder who is not staff, naming the service as not connected", async () => {
    expect(await createSchedule(db, "user-1", INPUT)).toEqual({ ok: false, reason: "not_connected", missing: ["slack"] });
  });

  it("lets staff past the connected check", async () => {
    isAdmin.mockResolvedValue(true);
    expect(await createSchedule(db, "user-1", INPUT)).toEqual({ ok: false, reason: "exists" });
  });
});
