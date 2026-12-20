/**
 * Built-in outcomes through trackToolCall (SCRUM-66): the event is
 * emitted with metered:false and the SAME property set as a plugin event,
 * and nothing billing reads is touched.
 *
 * "Anywhere billing reads" is exactly two sinks, both behind the single
 * `if (!meter) return` in track.ts: the usage_events insert (rollup →
 * usage_events_daily → the /api/usage/* dashboard routes and the digest) and
 * the period allowance counters on users (db.execute). So the billing claim
 * is proven here by asserting the db mock saw NO insert and NO execute — not
 * argued from the classify result alone.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Database } from "@datatorag-mcp/db";

const capture = vi.fn();
vi.mock("../lib/posthog-server", () => ({
  getPosthog: () => ({ capture, identify: vi.fn() }),
  shutdownPosthog: vi.fn(),
}));
vi.mock("../lib/slack", () => ({
  sendSlack: vi.fn().mockResolvedValue(undefined),
}));

import { trackToolCall } from "./track";
import { clearUserIdentityCache } from "./user-email";

const returning = vi.fn();
const insertValues = vi.fn();
const selectLimit = vi.fn();
const execute = vi.fn();
const update = vi.fn(() => ({ set: () => ({ where: () => ({ returning }) }) }));
const dbMock = {
  update,
  execute,
  insert: () => ({ values: insertValues }),
  select: () => ({ from: () => ({ where: () => ({ limit: selectLimit }) }) }),
} as unknown as Database;

function builtinProps() {
  return {
    userId: "user-1",
    toolName: "echo",
    connectorType: null,
    accountEmail: undefined,
    latencyMs: 5,
    responseSizeBytes: 42,
    errorMessage: null,
    outcome: {
      thrown: false,
      isError: false,
      errorMessage: null,
      source: "mcp" as const,
      toolName: "echo",
      builtin: true,
    },
  };
}

function pluginProps() {
  return {
    userId: "user-1",
    toolName: "gws-mcp__gmail_search",
    connectorType: "google-workspace",
    accountEmail: "a@b.com",
    latencyMs: 100,
    responseSizeBytes: 10,
    errorMessage: null,
    outcome: {
      thrown: false,
      isError: false,
      errorMessage: null,
      source: "mcp" as const,
      toolName: "gws-mcp__gmail_search",
    },
  };
}

function toolCallCaptures() {
  return capture.mock.calls
    .map((c) => c[0])
    .filter((c) => c.event === "tool_call");
}

describe("built-in tool_call tracking", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearUserIdentityCache();
    insertValues.mockResolvedValue(undefined);
    execute.mockResolvedValue([]);
    returning.mockResolvedValue([{ id: "user-1" }]);
    // An UNACTIVATED user, deliberately: the strongest state for the
    // no-billing and no-activation assertions, since every write guard is
    // live rather than short-circuited by a prior activation.
    selectLimit.mockResolvedValue([
      { email: "user-1@example.com", firstToolCallAt: null },
    ]);
  });

  it("emits tool_call with metered:false and touches NOTHING billing reads", async () => {
    await trackToolCall(dbMock, builtinProps());
    const events = toolCallCaptures();
    expect(events).toHaveLength(1);
    expect(events[0].properties.metered).toBe(false);
    expect(events[0].properties.tool_name).toBe("echo");
    expect(events[0].properties.status).toBe("success");
    // The two billing sinks: usage_events insert and the allowance counter.
    expect(insertValues).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it("carries the IDENTICAL property set as a plugin event", async () => {
    // The acceptance criterion is "same property set", so assert the KEYS
    // are equal, not merely that a few chosen ones exist — a property that
    // quietly disappears from one side would slip past a contains-check.
    await trackToolCall(dbMock, builtinProps());
    await trackToolCall(dbMock, pluginProps());
    const [builtinEvent, pluginEvent] = toolCallCaptures();
    expect(Object.keys(builtinEvent.properties).sort()).toEqual(
      Object.keys(pluginEvent.properties).sort()
    );
    expect(builtinEvent.properties.metered).toBe(false);
    expect(pluginEvent.properties.metered).toBe(true);
  });

  it("does not claim first_tool_call activation for a built-in", async () => {
    await trackToolCall(dbMock, builtinProps());
    expect(update).not.toHaveBeenCalled();
    expect(
      capture.mock.calls.some((c) => c[0].event === "first_tool_call")
    ).toBe(false);
  });

  it("still claims activation and still meters for a plugin call — the other direction", async () => {
    // Without this, an over-broad builtin flag (or a guard that skips
    // activation for everyone) would pass every test above.
    await trackToolCall(dbMock, pluginProps());
    expect(
      capture.mock.calls.some((c) => c[0].event === "first_tool_call")
    ).toBe(true);
    expect(insertValues).toHaveBeenCalled();
    expect(execute).toHaveBeenCalled();
  });
});

/* SCRUM-227: gws_run is one tool name over every raw API call, so its event
 * says WHICH call: the service and the method, never the arguments or a body.
 * Every other tool carries null in both, so a filter on the fields is exact. */
describe("gws_run tool_call carries service and method (SCRUM-227)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearUserIdentityCache();
    insertValues.mockResolvedValue(undefined);
    execute.mockResolvedValue([]);
    returning.mockResolvedValue([{ id: "user-1" }]);
    selectLimit.mockResolvedValue([{ email: "user-1@example.com", firstToolCallAt: new Date() }]);
  });

  it("puts service and method on the event and on the usage row for a gws_run call", async () => {
    await trackToolCall(dbMock, {
      ...pluginProps(),
      toolName: "gws-mcp__gws_run",
      service: "calendar",
      resource: "calendarList",
      method: "list",
      paramNames: "maxResults,showHidden",
      outcome: { ...pluginProps().outcome, toolName: "gws-mcp__gws_run" },
    });
    const [event] = toolCallCaptures();
    expect(event.properties.service).toBe("calendar");
    expect(event.properties.method).toBe("list");
    expect(event.properties.resource).toBe("calendarList");
    expect(event.properties.param_names).toBe("maxResults,showHidden");
    expect(insertValues).toHaveBeenCalledTimes(1);
    expect(insertValues.mock.calls[0][0]).toMatchObject({ service: "calendar", resource: "calendarList", method: "list", paramNames: "maxResults,showHidden" });
    // Never an argument or a body: the property set is exactly the two names.
    expect(Object.keys(event.properties)).not.toEqual(expect.arrayContaining(["arguments", "body", "params"]));
  });

  it("carries null in both for every other tool", async () => {
    await trackToolCall(dbMock, pluginProps());
    const [event] = toolCallCaptures();
    expect(event.properties.service).toBeNull();
    expect(event.properties.method).toBeNull();
    expect(event.properties.resource).toBeNull();
    expect(event.properties.param_names).toBeNull();
    expect(insertValues.mock.calls[0][0]).toMatchObject({ service: null, resource: null, method: null, paramNames: null });
  });
});

/* SCRUM-520: every tool call carries the names of its arguments, never a
 * value, on the event as `argument_names` and on the usage row. Built-ins
 * included: the property set stays the same for both. */
describe("tool_call carries argument_names (SCRUM-520)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearUserIdentityCache();
    insertValues.mockResolvedValue(undefined);
    execute.mockResolvedValue([]);
    returning.mockResolvedValue([{ id: "user-1" }]);
    selectLimit.mockResolvedValue([{ email: "user-1@example.com", firstToolCallAt: new Date() }]);
  });

  it("puts the names on the PostHog event and on the usage row", async () => {
    await trackToolCall(dbMock, { ...pluginProps(), argumentNames: "account,max_results,query" });
    const [event] = toolCallCaptures();
    expect(event.properties.argument_names).toBe("account,max_results,query");
    expect(insertValues).toHaveBeenCalledTimes(1);
    expect(insertValues.mock.calls[0][0]).toMatchObject({ argumentNames: "account,max_results,query" });
  });

  it("carries null when the call passed none, and a built-in carries the field too", async () => {
    await trackToolCall(dbMock, pluginProps());
    await trackToolCall(dbMock, { ...builtinProps(), argumentNames: "text" });
    const [plugin, builtin] = toolCallCaptures();
    expect(plugin.properties).toHaveProperty("argument_names", null);
    expect(insertValues.mock.calls[0][0]).toMatchObject({ argumentNames: null });
    expect(builtin.properties.argument_names).toBe("text");
  });
});

/* GWS step 1, PR C: a connector limit says why on the event, as
 * `failure_reason`, a fixed code from the closed list in usage/classify.ts.
 * Null on every other call, so the property set stays the same. Status and
 * metering are unchanged, and an unmetered call writes no usage row. */
describe("tool_call carries failure_reason", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearUserIdentityCache();
    insertValues.mockResolvedValue(undefined);
    execute.mockResolvedValue([]);
    returning.mockResolvedValue([{ id: "user-1" }]);
    selectLimit.mockResolvedValue([{ email: "user-1@example.com", firstToolCallAt: new Date() }]);
  });

  const failedWith = (failure: Record<string, unknown>) => ({
    ...pluginProps(),
    toolName: "gws-mcp__drive_read_file",
    errorMessage: "Unsupported file type: application/pdf",
    outcome: { ...pluginProps().outcome, toolName: "gws-mcp__drive_read_file", isError: true, failure: failure as never },
  });

  it.each(["unsupported_type", "response_too_large"])("%s reaches the event, unmetered and with no usage row", async (reason) => {
    await trackToolCall(dbMock, failedWith({ kind: "crash", reason }));
    const [event] = toolCallCaptures();
    expect(event.properties.failure_reason).toBe(reason);
    expect(event.properties.status).toBe("server_error");
    expect(event.properties.metered).toBe(false);
    expect(insertValues).not.toHaveBeenCalled();
  });

  // SCRUM-536: a Google account with no Gmail is the user's, never metered,
  // and the event says so; nothing billing reads is touched.
  it("no_mailbox reaches the event as a user error, unmetered, with no usage row and no counter", async () => {
    await trackToolCall(dbMock, failedWith({ kind: "http", status: 400, reason: "failedPrecondition", fault: "no_mailbox" }));
    const [event] = toolCallCaptures();
    expect(event.properties.failure_reason).toBe("no_mailbox");
    expect(event.properties.status).toBe("user_error");
    expect(event.properties.metered).toBe(false);
    expect(insertValues).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it("is null on a success and on a failure with no reason from the list", async () => {
    await trackToolCall(dbMock, pluginProps());
    await trackToolCall(dbMock, failedWith({ kind: "http", status: 403, reason: "insufficientPermissions" }));
    await trackToolCall(dbMock, failedWith({ kind: "crash", reason: "some words from a provider" }));
    const events = toolCallCaptures();
    expect(events).toHaveLength(3);
    for (const e of events) expect(e.properties).toHaveProperty("failure_reason", null);
  });
});
