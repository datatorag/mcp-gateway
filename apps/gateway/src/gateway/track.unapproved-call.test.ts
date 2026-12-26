/**
 * `playground_call_unapproved`: the agent's tools refused a call that asks
 * for approval. The event names the tool and the rule that refused the call,
 * and carries nothing of the call: no argument, no call id, no run id. It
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

import { trackUnapprovedCall, type CallRefusalReason } from "./track";

const SEND = "gws-mcp__gmail_send";
const REASONS: CallRefusalReason[] = ["not_approved", "already_dispatched"];

beforeEach(() => {
  vi.clearAllMocks();
  capture.mockReset();
  posthog = { capture };
});

describe("trackUnapprovedCall", () => {
  for (const reason of REASONS) {
    it(`captures one event under the user's id, with the tool's listed name, the reason ${reason}, and nothing else`, async () => {
      await trackUnapprovedCall("user-1", SEND, reason);
      expect(capture.mock.calls).toEqual([
        [
          {
            distinctId: "user-1",
            event: "playground_call_unapproved",
            properties: { tool: SEND, reason },
          },
        ],
      ]);
    });
  }

  it("the reason is the only thing that differs between the two refusals", async () => {
    for (const reason of REASONS) await trackUnapprovedCall("user-1", SEND, reason);
    const [first, second] = capture.mock.calls.map(([sent]) => sent as { properties: Record<string, unknown> });
    expect(Object.keys(first!.properties).sort()).toEqual(["reason", "tool"]);
    expect({ ...first, properties: { ...first!.properties, reason: null } }).toEqual({
      ...second,
      properties: { ...second!.properties, reason: null },
    });
    expect(first!.properties.reason).not.toBe(second!.properties.reason);
  });

  it("does nothing, quietly, when analytics is off", async () => {
    posthog = null;
    for (const reason of REASONS) {
      await expect(trackUnapprovedCall("user-1", SEND, reason)).resolves.toBeUndefined();
    }
    expect(capture).not.toHaveBeenCalled();
  });

  it("never throws when the capture does", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    capture.mockImplementation(() => {
      throw new Error("capture failed");
    });
    await expect(trackUnapprovedCall("user-1", SEND, "not_approved")).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});
