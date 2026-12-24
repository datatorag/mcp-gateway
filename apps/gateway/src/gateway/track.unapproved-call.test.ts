/**
 * `playground_call_unapproved`: the agent's tools refused a call that asks
 * for approval, because no approval for it was verified in the request. The
 * event names the tool and carries nothing of the call: no argument. It
 * never throws into the tool call it is sent from.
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

import { trackUnapprovedCall } from "./track";

beforeEach(() => {
  vi.clearAllMocks();
  capture.mockReset();
  posthog = { capture };
});

describe("trackUnapprovedCall", () => {
  it("captures one event under the user's id, with the tool's listed name and nothing else", async () => {
    await trackUnapprovedCall("user-1", "gws-mcp__gmail_send");
    expect(capture.mock.calls).toEqual([
      [
        {
          distinctId: "user-1",
          event: "playground_call_unapproved",
          properties: { tool: "gws-mcp__gmail_send" },
        },
      ],
    ]);
  });

  it("does nothing, quietly, when analytics is off", async () => {
    posthog = null;
    await expect(trackUnapprovedCall("user-1", "gws-mcp__gmail_send")).resolves.toBeUndefined();
    expect(capture).not.toHaveBeenCalled();
  });

  it("never throws when the capture does", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    capture.mockImplementation(() => {
      throw new Error("capture failed");
    });
    await expect(trackUnapprovedCall("user-1", "gws-mcp__gmail_send")).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});
