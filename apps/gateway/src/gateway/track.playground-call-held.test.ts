/**
 * `playground_call_held`: on a leg that is not a skill run's, the agent's
 * tools held back a step a skill run never takes, because nothing on record
 * says the run being resumed is an ordinary conversation. The event names
 * the tool and carries nothing of the call: no argument. It never throws
 * into the tool call it is sent from.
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

import { trackPlaygroundCallHeld } from "./track";

const DELETE = "gws-mcp__drive_delete_trashed_file";

beforeEach(() => {
  vi.clearAllMocks();
  capture.mockReset();
  posthog = { capture };
});

describe("trackPlaygroundCallHeld", () => {
  it("captures one event under the user's id, with the tool's listed name and nothing else", async () => {
    await trackPlaygroundCallHeld("user-1", DELETE);
    expect(capture.mock.calls).toEqual([
      [
        {
          distinctId: "user-1",
          event: "playground_call_held",
          properties: { tool: DELETE },
        },
      ],
    ]);
  });

  it("is its own event: not a skill run's held call, and not a call nobody approved", async () => {
    await trackPlaygroundCallHeld("user-1", DELETE);
    const [{ event }] = capture.mock.calls[0] as [{ event: string }];
    expect(event).not.toBe("skill_call_held");
    expect(event).not.toBe("playground_call_unapproved");
  });

  it("does nothing, quietly, when analytics is off", async () => {
    posthog = null;
    await expect(trackPlaygroundCallHeld("user-1", DELETE)).resolves.toBeUndefined();
    expect(capture).not.toHaveBeenCalled();
  });

  it("never throws when the capture does", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    capture.mockImplementation(() => {
      throw new Error("capture failed");
    });
    await expect(trackPlaygroundCallHeld("user-1", DELETE)).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});
