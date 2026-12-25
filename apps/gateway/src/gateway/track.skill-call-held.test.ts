/**
 * `skill_call_held`: a skill run's call was held back because it would reach
 * someone other than the user. The event names the tool and the skill and
 * carries nothing of the call: no argument, no address. It never throws into
 * the tool call it is sent from.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const capture = vi.fn();
let posthog: { capture: typeof capture } | null = { capture };
vi.mock("../lib/posthog-server", () => ({
  getPosthog: () => posthog,
  shutdownPosthog: vi.fn(),
}));
vi.mock("../lib/slack", () => ({
  sendSlack: vi.fn().mockResolvedValue(undefined),
}));

import { trackSkillCallHeld } from "./track";

beforeEach(() => {
  vi.clearAllMocks();
  capture.mockReset();
  posthog = { capture };
});

describe("trackSkillCallHeld", () => {
  it("captures one event under the user's id, with the tool's listed name and the skill, and nothing else", async () => {
    await trackSkillCallHeld("user-1", { tool: "gws-mcp__gmail_send", skill: "morning-brief" });
    expect(capture.mock.calls).toEqual([
      [
        {
          distinctId: "user-1",
          event: "skill_call_held",
          properties: { tool: "gws-mcp__gmail_send", skill: "morning-brief" },
        },
      ],
    ]);
  });

  it("does nothing, quietly, when analytics is off", async () => {
    posthog = null;
    await expect(trackSkillCallHeld("user-1", { tool: "gws-mcp__gmail_send", skill: "morning-brief" })).resolves.toBeUndefined();
    expect(capture).not.toHaveBeenCalled();
  });

  it("never throws when the capture does", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    capture.mockImplementation(() => {
      throw new Error("capture failed");
    });
    await expect(trackSkillCallHeld("user-1", { tool: "gws-mcp__gmail_send", skill: "morning-brief" })).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});
