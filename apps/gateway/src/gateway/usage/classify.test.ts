import { describe, it, expect } from "vitest";
import { classifyOutcome, FAILURE_REASONS, failureReasonOf, pluginFailureOf, PLUGIN_ERROR_META_KEY, USER_FAULTS, type ClassifyInput, type PluginFailure } from "./classify";

describe("classifyOutcome", () => {
  it("classifies successful tool call as success + metered", () => {
    const r = classifyOutcome({
      thrown: false,
      isError: false,
      source: "mcp",
    });
    expect(r).toEqual({ status: "success", meter: true });
  });

  it("classifies MCP isError=true as user_error + metered", () => {
    const r = classifyOutcome({
      thrown: false,
      isError: true,
      errorMessage: "Invalid argument: message_id is required",
      source: "mcp",
    });
    expect(r).toEqual({ status: "user_error", meter: true });
  });

  it("classifies thrown exception with timeout as server_error + not metered", () => {
    const r = classifyOutcome({
      thrown: true,
      errorMessage: "Request timed out after 30s",
      source: "mcp",
    });
    expect(r).toEqual({ status: "server_error", meter: false });
  });

  it("classifies thrown exception with 5xx-like message as server_error + not metered", () => {
    const r = classifyOutcome({
      thrown: true,
      errorMessage: "500 Internal Server Error from upstream",
      source: "mcp",
    });
    expect(r).toEqual({ status: "server_error", meter: false });
  });

  it("classifies thrown exception with generic error as server_error + not metered", () => {
    const r = classifyOutcome({
      thrown: true,
      errorMessage: "ECONNREFUSED",
      source: "mcp",
    });
    expect(r).toEqual({ status: "server_error", meter: false });
  });

  it("meters the agent surface, the same as the gateway", () => {
    // REVERSED deliberately (SCRUM-57). This surface returned meter:false and
    // therefore wrote no usage row at all. The paid tier sells volume, so a
    // surface that does not meter is a volume path that does not count.
    expect(classifyOutcome({ thrown: false, source: "agent" }).meter).toBe(true);
    expect(
      classifyOutcome({ thrown: false, isError: true, source: "agent" }).meter
    ).toBe(true);
  });

  it("still never meters a call we broke ourselves, on either surface", () => {
    for (const source of ["mcp", "agent"] as const) {
      expect(classifyOutcome({ thrown: true, source }).meter).toBe(false);
    }
  });

  it("emits-but-never-meters gateway built-ins, on success AND user_error", () => {
    // SCRUM-66: built-ins get the tool_call event (their silence was
    // the defect) but must never reach a billing sink. Both non-thrown paths
    // pinned — a builtin user_error metering would be the same hole reopened
    // one branch over.
    expect(
      classifyOutcome({
        thrown: false,
        isError: false,
        source: "mcp",
        toolName: "echo",
        builtin: true,
      })
    ).toEqual({ status: "success", meter: false });
    expect(
      classifyOutcome({
        thrown: false,
        isError: true,
        source: "mcp",
        toolName: "list_connected_accounts",
        builtin: true,
      })
    ).toEqual({ status: "user_error", meter: false });
  });

  it("meters the one built-in that declares it, as a plugin call is metered (SCRUM-420)", () => {
    const call = { source: "mcp" as const, toolName: "file_download_link", builtin: true, meteredBuiltin: true };
    expect(classifyOutcome({ ...call, thrown: false, isError: false })).toEqual({ status: "success", meter: true });
    // A refusal is metered the way a plugin's refusal is.
    expect(classifyOutcome({ ...call, thrown: false, isError: true })).toEqual({ status: "user_error", meter: true });
    // A call we broke ourselves is never metered, built-in or not.
    expect(classifyOutcome({ ...call, thrown: true })).toEqual({ status: "server_error", meter: false });
    // The flag does nothing without the declaration being true.
    expect(classifyOutcome({ ...call, meteredBuiltin: false, thrown: false })).toEqual({ status: "success", meter: false });
  });

  it("does not meter oauth-refresh tool calls", () => {
    const r = classifyOutcome({
      thrown: false,
      isError: false,
      source: "mcp",
      toolName: "gws_auth_refresh",
    });
    expect(r.meter).toBe(false);
  });
});

/* SCRUM-154: a failure on our side or the provider's is a server_error and
 * never metered; a failure the request caused is a user_error and metered.
 * Decided from what the plugin states in the result's `_meta`, not its words. */
describe("classifyOutcome with the plugin's statement of the failure", () => {
  const failed = (failure: PluginFailure | null, extra: Partial<ClassifyInput> = {}) =>
    classifyOutcome({ thrown: false, isError: true, source: "mcp", toolName: "gws-mcp__gmail_read", failure, ...extra });
  const SERVER = { status: "server_error", meter: false };
  const USER = { status: "user_error", meter: true };

  it.each([500, 502, 503, 504])("an upstream %i is ours", (status) => {
    expect(failed({ kind: "http", status })).toEqual(SERVER);
  });

  it("an upstream 429 is ours", () => {
    expect(failed({ kind: "http", status: 429 })).toEqual(SERVER);
  });

  it("a transient failure is ours, with or without a status", () => {
    expect(failed({ kind: "transient", status: 503 })).toEqual(SERVER);
    expect(failed({ kind: "transient" })).toEqual(SERVER);
  });

  it("a request that never reached the provider is ours", () => {
    expect(failed({ kind: "unreachable" })).toEqual(SERVER);
  });

  it("a plugin crash is ours", () => {
    expect(failed({ kind: "crash" })).toEqual(SERVER);
  });

  it("a tool the plugin does not serve is ours", () => {
    expect(failed({ kind: "unknown_tool" })).toEqual(SERVER);
  });

  it("a scope refusal on a grant that holds every scope we request is ours", () => {
    expect(failed({ kind: "http", status: 403, reason: "insufficientPermissions" }, { grantComplete: true })).toEqual(SERVER);
    expect(failed({ kind: "http", status: 403, reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }, { grantComplete: true })).toEqual(SERVER);
  });

  it("a scope refusal on a grant the user narrowed is theirs", () => {
    expect(failed({ kind: "http", status: 403, reason: "insufficientPermissions" }, { grantComplete: false })).toEqual(USER);
    expect(failed({ kind: "http", status: 403, reason: "insufficientPermissions" })).toEqual(USER);
  });

  it("a 403 for any other reason is the request's own, on any grant", () => {
    expect(failed({ kind: "http", status: 403, reason: "forbidden" }, { grantComplete: true })).toEqual(USER);
  });

  it.each([400, 401, 404, 409, 422])("a provider %i is the request's own", (status) => {
    expect(failed({ kind: "http", status })).toEqual(USER);
  });

  it("a bad argument the plugin refused is the request's own", () => {
    expect(failed({ kind: "refused" })).toEqual(USER);
  });

  it("no statement keeps today's rule: a user_error, metered", () => {
    expect(failed(null)).toEqual(USER);
    expect(failed({ kind: "http" })).toEqual(USER);
  });

  it("a statement on a result that did not fail changes nothing", () => {
    expect(
      classifyOutcome({ thrown: false, isError: false, source: "mcp", failure: { kind: "crash" } })
    ).toEqual({ status: "success", meter: true });
  });

  it("an unmetered tool stays unmetered on a user error", () => {
    expect(failed({ kind: "refused" }, { builtin: true })).toEqual({ status: "user_error", meter: false });
  });
});

describe("pluginFailureOf", () => {
  const withMeta = (value: unknown) => ({ content: [], isError: true, _meta: { [PLUGIN_ERROR_META_KEY]: value } });

  it("reads the kind, status and reason the plugin wrote", () => {
    expect(pluginFailureOf(withMeta({ kind: "http", status: 403, reason: "insufficientPermissions" }))).toEqual({
      kind: "http",
      status: 403,
      reason: "insufficientPermissions",
    });
    expect(pluginFailureOf(withMeta({ kind: "unreachable" }))).toEqual({ kind: "unreachable" });
  });

  it("is null for a result with no statement, or one this gateway does not know", () => {
    expect(pluginFailureOf({ content: [], isError: true })).toBeNull();
    expect(pluginFailureOf(null)).toBeNull();
    expect(pluginFailureOf(withMeta({ kind: "something_new" }))).toBeNull();
    expect(pluginFailureOf(withMeta("crash"))).toBeNull();
  });

  it("drops a status or reason of the wrong type", () => {
    expect(pluginFailureOf(withMeta({ kind: "http", status: "503", reason: 7 }))).toEqual({ kind: "http" });
  });
});

/* GWS step 1, PR C: a connector limit names why in `reason`, a code from a
 * closed list. The analytics event carries it as `failure_reason`; anything
 * else, including a provider's own reason on an http failure, is null. */
describe("failureReasonOf", () => {
  const withMeta = (value: unknown) => ({ content: [], isError: true, _meta: { [PLUGIN_ERROR_META_KEY]: value } });

  it("a crash keeps its reason through pluginFailureOf", () => {
    expect(pluginFailureOf(withMeta({ kind: "crash", reason: "response_too_large" }))).toEqual({
      kind: "crash",
      reason: "response_too_large",
    });
  });

  it("is the reason of a crash, when the reason is on the closed list", () => {
    expect(FAILURE_REASONS).toEqual(["unsupported_type", "response_too_large"]);
    for (const reason of FAILURE_REASONS) expect(failureReasonOf({ kind: "crash", reason })).toBe(reason);
  });

  it("is null for a reason off the list, which may be words from a provider", () => {
    expect(failureReasonOf({ kind: "crash", reason: "The file is a PDF, read it another way" })).toBeNull();
    expect(failureReasonOf({ kind: "crash", reason: "constructor" })).toBeNull();
  });

  it("is null for any kind but crash: an http reason is Google's own text", () => {
    expect(failureReasonOf({ kind: "http", status: 403, reason: "insufficientPermissions" })).toBeNull();
    expect(failureReasonOf({ kind: "refused", reason: "unsupported_type" })).toBeNull();
  });

  it("is null with no failure, or a crash with no reason", () => {
    expect(failureReasonOf(null)).toBeNull();
    expect(failureReasonOf(undefined)).toBeNull();
    expect(failureReasonOf({ kind: "crash" })).toBeNull();
  });

  it("changes nothing about status or metering", () => {
    const input: ClassifyInput = { thrown: false, isError: true, source: "mcp", toolName: "gws-mcp__drive_read_file", failure: { kind: "crash", reason: "unsupported_type" } };
    expect(classifyOutcome(input)).toEqual({ status: "server_error", meter: false });
  });
});

/* SCRUM-536, ruled by HQ: a refusal that names the user's account as unable
 * to serve the call at all (a Google account with no Gmail) is in the class
 * of not-connected: a user error, never metered, and the event says why with
 * its own code. The plugin states it as `fault` on its http failure, beside
 * the provider's own reason; the gateway reads it from a closed list. A
 * plugin that sends no fault, or one this gateway does not know, is
 * classified exactly as before. */
describe("a user fault the plugin names (SCRUM-536)", () => {
  const withMeta = (value: unknown) => ({ content: [], isError: true, _meta: { [PLUGIN_ERROR_META_KEY]: value } });
  const failed = (failure: PluginFailure | null) =>
    classifyOutcome({ thrown: false, isError: true, source: "mcp", toolName: "gws-mcp__gmail_search", failure });

  it("is a closed list with no_mailbox on it", () => {
    expect(USER_FAULTS).toEqual(["no_mailbox"]);
  });

  it("is read beside the provider's own reason", () => {
    expect(pluginFailureOf(withMeta({ kind: "http", status: 400, reason: "failedPrecondition", fault: "no_mailbox" }))).toEqual({
      kind: "http",
      status: 400,
      reason: "failedPrecondition",
      fault: "no_mailbox",
    });
  });

  it("no_mailbox is a user error that is not metered, and the event carries it", () => {
    const failure = pluginFailureOf(withMeta({ kind: "http", status: 400, reason: "failedPrecondition", fault: "no_mailbox" }));
    expect(failed(failure)).toEqual({ status: "user_error", meter: false });
    expect(failureReasonOf(failure)).toBe("no_mailbox");
  });

  it("a fault this gateway does not know is dropped, and the call is metered as before", () => {
    const failure = pluginFailureOf(withMeta({ kind: "http", status: 400, reason: "failedPrecondition", fault: "something_new" }));
    expect(failure).toEqual({ kind: "http", status: 400, reason: "failedPrecondition" });
    expect(failed(failure)).toEqual({ status: "user_error", meter: true });
    expect(failureReasonOf(failure)).toBeNull();
    expect(pluginFailureOf(withMeta({ kind: "http", status: 400, fault: "constructor" }))).toEqual({ kind: "http", status: 400 });
  });

  // no_mailbox is Gmail's 400; the plugin emits it at no other status, so a
  // statement pairing it with another status is classified as if it were absent.
  it("no_mailbox at a status other than 400 is classified as before, with no failure_reason", () => {
    const at500: PluginFailure = { kind: "http", status: 500, reason: "backendError", fault: "no_mailbox" };
    expect(failed(at500)).toEqual({ status: "server_error", meter: false });
    expect(failureReasonOf(at500)).toBeNull();
    const at401: PluginFailure = { kind: "http", status: 401, fault: "no_mailbox" };
    expect(failed(at401)).toEqual({ status: "user_error", meter: true });
    expect(failureReasonOf(at401)).toBeNull();
    const noStatus: PluginFailure = { kind: "http", fault: "no_mailbox" };
    expect(failed(noStatus)).toEqual({ status: "user_error", meter: true });
    expect(failureReasonOf(noStatus)).toBeNull();
  });

  it("an older plugin's statement, with no fault, is classified as before", () => {
    expect(failed({ kind: "http", status: 400, reason: "failedPrecondition" })).toEqual({ status: "user_error", meter: true });
  });

  it("is read only on an http failure: a fault on another kind changes nothing", () => {
    expect(failed({ kind: "refused", fault: "no_mailbox" })).toEqual({ status: "user_error", meter: true });
    expect(failureReasonOf({ kind: "refused", fault: "no_mailbox" })).toBeNull();
    expect(failed({ kind: "crash", fault: "no_mailbox" })).toEqual({ status: "server_error", meter: false });
    expect(failureReasonOf({ kind: "crash", fault: "no_mailbox" })).toBeNull();
  });

  it("does not make a user fault metered on a tool that never meters", () => {
    expect(
      classifyOutcome({ thrown: false, isError: true, source: "mcp", builtin: true, failure: { kind: "http", status: 400, fault: "no_mailbox" } })
    ).toEqual({ status: "user_error", meter: false });
  });
});
