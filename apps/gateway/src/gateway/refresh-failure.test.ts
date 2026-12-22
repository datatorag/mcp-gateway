import { describe, expect, it } from "vitest";
import {
  classifyAtlassianRefusal,
  classifyNotionRefusal,
  classifyRefreshFailure,
  classifySlackRefusal,
  connectionDead,
  providerAnswer,
  refusesGrant,
} from "./refresh-failure";
import { refreshFailedMessage } from "./mcp-server";

/* SCRUM-190: a refused refresh becomes a classified fact, and only a reason
 * known to mean re-consent ever makes a connection dead. */

describe("classifyRefreshFailure", () => {
  it.each([
    [400, { error: "invalid_grant" }, { kind: "permanent", reason: "invalid_grant" }],
    [401, { error: "invalid_grant" }, { kind: "permanent", reason: "invalid_grant" }],
    [400, { error: "invalid_client" }, { kind: "permanent", reason: "invalid_client" }],
    [401, { error: "unauthorized_client" }, { kind: "permanent", reason: "unauthorized_client" }],
    [429, { error: "invalid_grant" }, { kind: "transient", reason: "http_429" }],
    [500, null, { kind: "transient", reason: "http_5xx" }],
    [503, { error: "invalid_grant" }, { kind: "transient", reason: "http_5xx" }],
    [403, { error: "access_denied" }, { kind: "transient", reason: "unexpected" }],
    [400, null, { kind: "transient", reason: "unexpected" }],
    [400, "not json", { kind: "transient", reason: "unexpected" }],
    // The generic rule: invalid_grant outside a 400 or 401 is not understood.
    // Atlassian sends a dead refresh token as a 403, which its own classifier
    // reads (classifyAtlassianRefusal, below); this one does not.
    [403, { error: "invalid_grant" }, { kind: "transient", reason: "unexpected" }],
    [409, { error: "invalid_grant" }, { kind: "transient", reason: "unexpected" }],
  ])("HTTP %i with %j is %j", (status, body, expected) => {
    expect(classifyRefreshFailure(status, body)).toEqual(expected);
  });

  it("a thrown fetch is network, and an abort on timeout is timeout", () => {
    expect(classifyRefreshFailure(null, new TypeError("fetch failed"))).toEqual({ kind: "transient", reason: "network" });
    expect(classifyRefreshFailure(null, Object.assign(new Error("t"), { name: "TimeoutError" }))).toEqual({
      kind: "transient",
      reason: "timeout",
    });
    expect(classifyRefreshFailure(null, Object.assign(new Error("a"), { name: "AbortError" }))).toEqual({
      kind: "transient",
      reason: "timeout",
    });
  });

  it("an unknown error value is stored as unexpected, never written through", () => {
    const r = classifyRefreshFailure(400, { error: "something_new<script>" });
    expect(r).toEqual({ kind: "transient", reason: "unexpected" });
  });

  it("never returns the provider's description", () => {
    const r = classifyRefreshFailure(400, {
      error: "invalid_grant",
      error_description: "Token for person@example.com was revoked",
    });
    expect(JSON.stringify(r)).not.toContain("person@example.com");
    expect(JSON.stringify(r)).not.toContain("revoked");
  });
});

describe("classifyAtlassianRefusal", () => {
  const GRANT = { kind: "permanent", reason: "invalid_grant" };
  const CLIENT = { kind: "permanent", reason: "unauthorized_client" };
  /** Atlassian's documented answer for a dead refresh token. */
  const DOCUMENTED = { error: "invalid_grant", error_description: "Unknown or invalid refresh token." };
  const deadAsClient = (description: string) => ({ error: "unauthorized_client", error_description: description });

  it("the documented 403 invalid_grant is a permanent refusal of the user's grant", () => {
    const failure = classifyAtlassianRefusal(403, DOCUMENTED);
    expect(failure).toEqual(GRANT);
    expect(refusesGrant(failure)).toBe(true);
  });

  it.each([400, 401])("invalid_grant as a %i is the grant refusal the generic rule already reads", (status) => {
    expect(classifyAtlassianRefusal(status, DOCUMENTED)).toEqual(GRANT);
  });

  /** Descriptions that say the refresh token is dead and nothing else. */
  const SAYS_THE_TOKEN_IS_DEAD = [
    // The other answer Atlassian gives for a dead refresh token.
    "refresh_token is invalid",
    // The documented description, should it arrive under this error.
    "Unknown or invalid refresh token.",
    "Refresh token expired",
    "Unknown refresh token",
    "The refresh token was revoked",
    "REFRESH_TOKEN IS INVALID",
    // The same thing said other ways, the dead word on either side.
    "Unknown or invalid refresh token",
    "refresh token is invalid",
    "refresh token expired",
    "refresh_token is expired",
    "invalid refresh token",
    "the refresh token has been revoked",
    "The refresh token has expired.",
    "refresh token is invalid or expired",
  ];

  describe.each([400, 401, 403])("unauthorized_client as a %i", (status) => {
    // The whole description must say the refresh token is dead.
    it.each(SAYS_THE_TOKEN_IS_DEAD)(
      "described as %j is a permanent refusal of the user's grant, stored as invalid_grant",
      (description) => {
        const failure = classifyAtlassianRefusal(status, deadAsClient(description));
        expect(failure).toEqual(GRANT);
        expect(refusesGrant(failure)).toBe(true);
      }
    );

    it.each(["refresh  token is invalid", "refresh\ttoken is invalid", "Unknown  or invalid \t refresh   token."])(
      "described as %j, with several spaces or a tab between the words, is the same refusal",
      (description) => {
        expect(classifyAtlassianRefusal(status, deadAsClient(description))).toEqual(GRANT);
      }
    );

    // Each names the refresh token and has a dead word somewhere in it. The
    // first four are about our client; the last two do not say the token is
    // dead.
    it.each([
      "client is not authorized to use refresh_token grant; invalid client",
      "Grant type 'refresh_token' is invalid for this client",
      "Unknown client; refresh_token grant rejected",
      "client secret expired; cannot issue refresh token",
      "the refresh token is not invalid",
      "refresh tokens invalidated",
    ])("the near miss %j stays permanent and about our client", (description) => {
      const failure = classifyAtlassianRefusal(status, deadAsClient(description));
      expect(failure).toEqual(CLIENT);
      expect(refusesGrant(failure)).toBe(false);
    });

    // A description that says more than that the refresh token is dead is
    // not read as saying it: the token named as a grant type, a dead word
    // inside a longer word, a negation, or anything after the statement.
    it.each([
      "Grant type refresh_token is invalid",
      "invalid refresh_token grant type",
      "not an invalid refresh token",
      "the refresh token is no longer invalid",
      "refresh token is invalidated",
      "unexpired refresh token",
      "refresh_token is invalid for person@example.com",
      "refresh_token is invalid; the application is disabled",
      "refresh__token is invalid",
      "refresh\ntoken is invalid",
    ])("described as %j, which says more or other than that, stays about our client", (description) => {
      expect(classifyAtlassianRefusal(status, deadAsClient(description))).toEqual(CLIENT);
    });

    it("no description that names the client is a refusal of the user's grant, whatever else it says", () => {
      for (const said of SAYS_THE_TOKEN_IS_DEAD) {
        for (const description of [
          `${said} for this client`,
          `Client: ${said}`,
          `${said} (CLIENT_ID not recognized)`,
          `client ${said}`,
        ]) {
          expect(classifyAtlassianRefusal(status, deadAsClient(description)), description).toEqual(CLIENT);
        }
      }
    });

    it("a description over 100 characters is not read, however it is padded", () => {
      const padded = (spaces: number) => `refresh${" ".repeat(spaces)}token is invalid`;
      expect(padded(77)).toHaveLength(100);
      expect(classifyAtlassianRefusal(status, deadAsClient(padded(77)))).toEqual(GRANT);
      expect(classifyAtlassianRefusal(status, deadAsClient(padded(78)))).toEqual(CLIENT);
      expect(classifyAtlassianRefusal(status, deadAsClient(padded(1_000_000)))).toEqual(CLIENT);
    });

    it.each([
      // The near miss: it names the refresh token as a grant type our client
      // may not use, which is about our client and not the user's token.
      ["the grant type refused to our client", deadAsClient("Grant type 'refresh_token' not allowed for the client.")],
      ["the refresh token named and nothing said of it", deadAsClient("refresh_token")],
      ["a dead token that is not the refresh token", deadAsClient("The access token is invalid or expired.")],
      ["another description", deadAsClient("The client is not authorized.")],
      ["an empty description", deadAsClient("")],
      ["no description", { error: "unauthorized_client" }],
      ["a description that is not text", { error: "unauthorized_client", error_description: { refresh_token: "invalid" } }],
    ])("with %s stays permanent and about our client", (_name, body) => {
      const failure = classifyAtlassianRefusal(status, body);
      expect(failure).toEqual(CLIENT);
      expect(refusesGrant(failure)).toBe(false);
    });
  });

  it("a description naming the refresh token changes nothing for any other error", () => {
    const body = { error: "invalid_client", error_description: "refresh_token is invalid" };
    expect(classifyAtlassianRefusal(400, body)).toEqual({ kind: "permanent", reason: "invalid_client" });
    expect(classifyAtlassianRefusal(403, { error: "access_denied", error_description: "refresh_token is invalid" })).toEqual({
      kind: "transient",
      reason: "unexpected",
    });
  });

  it("a 403 access_denied stays unexpected", () => {
    const failure = classifyAtlassianRefusal(403, { error: "access_denied" });
    expect(failure).toEqual({ kind: "transient", reason: "unexpected" });
    expect(refusesGrant(failure)).toBe(false);
  });

  it("a 429 or a 5xx carrying either body is still that status", () => {
    expect(classifyAtlassianRefusal(429, deadAsClient("refresh_token is invalid"))).toEqual({ kind: "transient", reason: "http_429" });
    expect(classifyAtlassianRefusal(429, DOCUMENTED)).toEqual({ kind: "transient", reason: "http_429" });
    expect(classifyAtlassianRefusal(503, deadAsClient("refresh_token is invalid"))).toEqual({ kind: "transient", reason: "http_5xx" });
    expect(classifyAtlassianRefusal(500, DOCUMENTED)).toEqual({ kind: "transient", reason: "http_5xx" });
  });

  it.each([
    [409, { error: "invalid_grant" }],
    [400, { error: "invalid_client" }],
    [400, { error: "something_new" }],
    [400, null],
    [400, "not json"],
    [404, {}],
    [null, new TypeError("fetch failed")],
    [null, Object.assign(new Error("t"), { name: "TimeoutError" })],
  ])("HTTP %j with %j is whatever the generic classifier says", (status, body) => {
    expect(classifyAtlassianRefusal(status, body)).toEqual(classifyRefreshFailure(status, body));
  });

  it("never returns the provider's description", () => {
    for (const body of [DOCUMENTED, deadAsClient("refresh_token is invalid for person@example.com")]) {
      const text = JSON.stringify(classifyAtlassianRefusal(403, body));
      expect(text).not.toContain("person@example.com");
      expect(text).not.toMatch(/refresh|Unknown/i);
    }
  });
});

describe("classifyNotionRefusal", () => {
  /** Notion's reference documents a refusal as this envelope, the value in
   * `code`; its guide shows the OAuth `error` field. */
  const envelope = (code: string, status: number) => ({ object: "error", status, code, message: "The grant is no longer valid." });

  it.each([
    [400, "invalid_grant"],
    [401, "invalid_grant"],
    [401, "invalid_client"],
    [400, "unauthorized_client"],
    [403, "invalid_grant"],
    [401, "unauthorized"],
    [400, "validation_error"],
  ])("HTTP %i with %s in `code` alone is classified as the same value in `error` is", (status, code) => {
    expect(classifyNotionRefusal(status, envelope(code, status))).toEqual(classifyRefreshFailure(status, { error: code }));
  });

  it("the dead-grant code is a permanent refusal of the user's grant from either field", () => {
    for (const body of [{ error: "invalid_grant" }, envelope("invalid_grant", 400)]) {
      const failure = classifyNotionRefusal(400, body);
      expect(failure).toEqual({ kind: "permanent", reason: "invalid_grant" });
      expect(refusesGrant(failure)).toBe(true);
    }
  });

  it("`error` wins when a body carries both", () => {
    expect(classifyNotionRefusal(400, { error: "invalid_grant", code: "validation_error" })).toEqual({
      kind: "permanent",
      reason: "invalid_grant",
    });
    expect(classifyNotionRefusal(400, { error: "something_new", code: "invalid_grant" })).toEqual({
      kind: "transient",
      reason: "unexpected",
    });
  });

  it.each([
    [429, { code: "rate_limited" }],
    [503, { code: "invalid_grant" }],
    [400, null],
    [400, "not json"],
    [400, { code: 400 }],
  ])("HTTP %i with %j is whatever the generic classifier says", (status, body) => {
    expect(classifyNotionRefusal(status, body)).toEqual(classifyRefreshFailure(status, body));
  });
});

describe("providerAnswer: what of a provider's answer the refresh event may carry", () => {
  it("keeps the status, the error code, and the description", () => {
    expect(providerAnswer(403, { error: "invalid_grant", error_description: "Unknown or invalid refresh token." })).toEqual({
      status: 403,
      error: "invalid_grant",
      description: "Unknown or invalid refresh token.",
    });
  });

  it("an answer the classifier does not understand still shows what the provider called it", () => {
    const body = { error: "access_denied", error_description: "Forbidden." };
    expect(classifyRefreshFailure(403, body)).toEqual({ kind: "transient", reason: "unexpected" });
    expect(providerAnswer(403, body)).toEqual({ status: 403, error: "access_denied", description: "Forbidden." });
  });

  it("reads Notion's `code` when the body has no `error` text, and Slack's `error` from a 200", () => {
    expect(providerAnswer(400, { object: "error", status: 400, code: "invalid_grant", message: "Invalid refresh token." })).toEqual({
      status: 400,
      error: "invalid_grant",
      description: null,
    });
    expect(providerAnswer(200, { ok: false, error: "invalid_refresh_token" })).toEqual({
      status: 200,
      error: "invalid_refresh_token",
      description: null,
    });
    // `error` is the one read when a body carries both.
    expect(providerAnswer(400, { error: "invalid_client", code: "invalid_grant" }).error).toBe("invalid_client");
  });

  describe("the error code is kept only in a code's own shape", () => {
    it("a letters-only code of 40 characters, the longest a code may be, is kept", () => {
      const longest = "a".repeat(40);
      expect(providerAnswer(400, { error: longest }).error).toBe(longest);
    });

    // Every code the classifiers and these suites know is lowercase letters
    // and underscores, so each still passes.
    it.each([
      "invalid_grant",
      "invalid_client",
      "unauthorized_client",
      "access_denied",
      "invalid_refresh_token",
      "token_revoked",
      "invalid_grant_type",
      "invalid_auth",
      "ratelimited",
      "slow_down",
      "some_new_error",
      // Notion's.
      "unauthorized",
      "validation_error",
      "rate_limited",
      "object_not_found",
      "internal_server_error",
    ])("the known code %s is kept", (code) => {
      expect(providerAnswer(400, { error: code }).error).toBe(code);
      expect(providerAnswer(400, { object: "error", status: 400, code }).error).toBe(code);
    });

    // The shape cannot tell a code from any other run of letters, so a value
    // that is all letters is kept whatever it spells, a short hex value that
    // happens to hold no digit included.
    it.each(["deadbeef", "facade", "not_a_code_at_all"])("the all-letter value %s is kept, whatever it spells", (value) => {
      expect(providerAnswer(400, { error: value }).error).toBe(value);
      expect(providerAnswer(400, { code: value }).error).toBe(value);
    });

    it("the gateway's own reason is not the provider's error, so its digits do not matter", () => {
      const body = { error: "slow_down" };
      expect(classifyRefreshFailure(429, body).reason).toBe("http_429");
      expect(providerAnswer(429, body).error).toBe("slow_down");
      expect(classifyRefreshFailure(503, {}).reason).toBe("http_5xx");
      expect(providerAnswer(503, {}).error).toBeNull();
    });

    it.each([
      // A key-shaped value a provider or a proxy might put in the field.
      // Assembled, so no credential-shaped literal sits in the source.
      ["a 32-character lowercase hex value with digits in it", "0a1b2c3d".repeat(4)],
      ["a code with a digit", "invalid_grant2"],
      ["a code with a digit after an underscore", "invalid_grant_2"],
      ["a value that starts with an underscore", "_invalid_grant"],
      ["a value that starts with a digit", "2fa_required"],
      ["a value one character too long", "a".repeat(41)],
      ["a value with a space", "invalid grant"],
      // Assembled, so no credential-shaped literal sits in the source.
      ["a token-shaped value", ["rt", "0aB9".repeat(10)].join("_")],
      ["a token-shaped value with separators", ["hd0R", "aB9z".repeat(4), "Xy7w".repeat(4)].join(".")],
      ["an uppercase value", "Invalid_Grant"],
      ["an address", "person@example.com"],
      ["markup", "something_new<script>"],
      ["an empty value", ""],
      ["an object, as in an envelope that nests its error", { code: 401, message: "Request had invalid credentials." }],
      ["a number", 401],
    ])("%s is null", (_name, error) => {
      expect(providerAnswer(400, { error }).error).toBeNull();
    });

    it("a `code` out of shape is null too", () => {
      expect(providerAnswer(400, { code: "Not A Code" }).error).toBeNull();
      expect(providerAnswer(400, { code: 400 }).error).toBeNull();
    });
  });

  it("carries nothing else from the body", () => {
    const answer = providerAnswer(400, {
      error: "unauthorized_client",
      error_description: "refresh_token is invalid",
      error_uri: "https://provider.example.test/errors/1",
      refresh_token: "echoed",
    });
    expect(answer).toEqual({ status: 400, error: "unauthorized_client", description: "refresh_token is invalid" });
  });

  it("redacts an address and a token-shaped run in the description", () => {
    // Assembled, so no credential-shaped literal sits in the source.
    const tokenShaped = ["rt", "0aB9".repeat(10)].join("_");
    const { description } = providerAnswer(403, {
      error: "invalid_grant",
      error_description: `Refresh token ${tokenShaped} for person@example.com is invalid`,
    });
    expect(description).toBe("Refresh token [redacted-id] for [redacted-email] is invalid");
    expect(description).not.toContain(tokenShaped);
    expect(description).not.toContain("0aB9");
  });

  it("caps a long description at 120 characters, after redaction", () => {
    const tokenShaped = "0aB9".repeat(60);
    const long = `Unknown or invalid refresh token ${tokenShaped}. ${"It was rotated. ".repeat(40)}`;
    const { description } = providerAnswer(403, { error: "invalid_grant", error_description: long });
    expect(description).toHaveLength(120);
    // Redacted before the cut, so no piece of the run survives it.
    expect(description!.startsWith("Unknown or invalid refresh token [redacted-id]. It was rotated.")).toBe(true);
    expect(description).not.toContain("0aB9");
  });

  describe("a description over 2,000 characters is not sent at all", () => {
    const described = (text: string) => providerAnswer(403, { error: "invalid_grant", error_description: text }).description;
    const TOO_LONG = "[too-long]";
    /** A run the redactor replaces whole. */
    const filler = (length: number) => "p".repeat(length);

    // The redactor's address pattern goes back over a long run with no "@"
    // once per character, so an unbounded description holds the event loop.
    it.each([
      ["letters", "a"],
      ["digits", "7"],
      ["dots", "."],
      ["letters, dots, and dashes", "a.b-"],
    ])(
      "200 KB of %s with no @ is the marker, well inside a second",
      (_name, unit) => {
        const text = unit.repeat(Math.ceil(200_000 / unit.length));
        const started = performance.now();
        const description = described(text);
        const elapsed = performance.now() - started;
        expect(description).toBe(TOO_LONG);
        expect(elapsed).toBeLessThan(1000);
      },
      120_000
    );

    it("exactly 2,000 characters is redacted whole and capped, as any description is", () => {
      // Assembled, so no credential-shaped literal sits in the source.
      const run = "Zq7k".repeat(15).slice(0, 49);
      const withRuns = `${filler(1950)} ${run}`;
      expect(withRuns).toHaveLength(2000);
      expect(described(withRuns)).toBe("[redacted-id] [redacted-id]");

      const prose = "It was rotated. ".repeat(125);
      expect(prose).toHaveLength(2000);
      expect(described(prose)).toBe(prose.slice(0, 120));
    });

    it("2,001 characters is the marker, and nothing of the text", () => {
      const prose = `${"It was rotated. ".repeat(125)}!`;
      expect(prose).toHaveLength(2001);
      expect(described(prose)).toBe(TOO_LONG);
      expect(described(`${filler(1950)} ${"Zq7k".repeat(15).slice(0, 50)}`)).toBe(TOO_LONG);
    });

    it.each([
      ["one run with no @", "a".repeat(2000)],
      ["dots", ".".repeat(2000)],
      ["letters, dots, and dashes", "a.b-".repeat(500)],
      ["opening quotes that never close", "'ab ".repeat(500)],
      ["an @ with no dot after it", `${"a".repeat(999)}@${"a".repeat(1000)}`],
      ["long runs of ids", `${"a".repeat(999)} ${"b".repeat(1000)}`],
    ])("a slow shape at the full 2,000 characters, %s, is redacted quickly", (_name, text) => {
      expect(text).toHaveLength(2000);
      const started = performance.now();
      expect(described(text)).not.toBe(TOO_LONG);
      expect(performance.now() - started).toBeLessThan(1000);
    });

    it("a quoted span is redacted whole under the bound, and over it nothing of it is sent", () => {
      const quoted = (repeats: number) => `'${"some quoted content ".repeat(repeats)}'`;
      expect(described(quoted(50))).toBe("'[redacted-content]'");
      const over = quoted(130);
      expect(over).toHaveLength(2602);
      expect(described(over)).toBe(TOO_LONG);
    });

    it("an envelope keeps only its diagnostic fields under the bound, and over it nothing of it is sent", () => {
      const envelope = (repeats: number) =>
        JSON.stringify({ message: "Refresh failed.", note: "a private note ".repeat(repeats) });
      const under = described(envelope(20));
      expect(under).toBe('{"message":"Refresh failed."}');
      const over = envelope(150);
      expect(over.length).toBeGreaterThan(2000);
      expect(described(over)).toBe(TOO_LONG);
    });

    it("ordinary short descriptions are unchanged", () => {
      for (const text of [
        "Unknown or invalid refresh token.",
        "refresh_token is invalid",
        "Token has been expired or revoked.",
        "",
        "x".repeat(19),
      ]) {
        expect(described(text)).toBe(text);
      }
      const long = `Unknown or invalid refresh token. ${"It was rotated. ".repeat(100)}`;
      expect(long.length).toBeLessThan(2000);
      expect(described(long)).toBe(long.slice(0, 120));
    });
  });

  it.each([
    ["no description", { error: "invalid_grant" }, "invalid_grant"],
    ["a description that is not text", { error: "invalid_grant", error_description: { token: "x" } }, "invalid_grant"],
    ["no body", null, null],
    ["a body that is not an object", "not json", null],
  ])("%s is a null description", (_name, body, error) => {
    expect(providerAnswer(400, body)).toEqual({ status: 400, error, description: null });
  });

  it("no response is a null status, and nothing is read from what fetch threw", () => {
    const thrown = Object.assign(new TypeError("fetch failed"), {
      error: "never_read",
      code: "ECONNRESET",
      error_description: "never read",
    });
    expect(providerAnswer(null, thrown)).toEqual({ status: null, error: null, description: null });
  });
});

describe("connectionDead", () => {
  const row = (lastRefreshError: string | null, refreshPermanentFailures: number) => ({
    lastRefreshError,
    refreshPermanentFailures,
  });

  it("a Google invalid_grant is dead on the first failure", () => {
    expect(connectionDead("google-workspace", row("invalid_grant", 1))).toBe(true);
  });

  it("an Atlassian or Notion invalid_grant takes two consecutive permanent failures", () => {
    expect(connectionDead("atlassian", row("invalid_grant", 1))).toBe(false);
    expect(connectionDead("atlassian", row("invalid_grant", 2))).toBe(true);
    expect(connectionDead("notion", row("invalid_grant", 1))).toBe(false);
    expect(connectionDead("notion", row("invalid_grant", 2))).toBe(true);
  });

  it("Google's other permanent answers take two as well", () => {
    expect(connectionDead("google-workspace", row("invalid_client", 1))).toBe(false);
    expect(connectionDead("google-workspace", row("invalid_client", 2))).toBe(true);
  });

  it("a transient last error after one permanent failure is not dead", () => {
    expect(connectionDead("google-workspace", row("http_5xx", 1))).toBe(false);
    expect(connectionDead("atlassian", row("network", 1))).toBe(false);
  });

  it("a clean row is not dead", () => {
    expect(connectionDead("google-workspace", row(null, 0))).toBe(false);
  });
});

describe("the CallTool words for a failed refresh", () => {
  // What a scheduled run pauses on is the dispatch's not-connected mark,
  // pinned through the dispatch in skills/pause-signal.test.ts; these are
  // the words.
  const URL = "https://gw.example.test/dashboard/connections/google-workspace";

  it("a dead grant names the account and the reconnect page", () => {
    const text = refreshFailedMessage(
      { service: "google-workspace", accountEmail: "person@example.com", reconnectNeeded: true },
      URL
    );
    expect(text).toBe(
      `Your Google Workspace account person@example.com needs reconnecting: Google Workspace no longer accepts the access it granted. Reconnect it at ${URL}.`
    );
  });

  it("a transient failure says to try again", () => {
    const text = refreshFailedMessage(
      { service: "atlassian", accountEmail: "person@example.com", reconnectNeeded: false },
      "https://gw.example.test/dashboard/connections/atlassian"
    );
    expect(text).toBe("Atlassian did not respond to a token refresh just now. Try the call again in a moment.");
  });
});

describe("refusesGrant", () => {
  it.each([
    ["invalid_grant as a 400", classifyRefreshFailure(400, { error: "invalid_grant" }), true],
    ["invalid_grant as a 401", classifyRefreshFailure(401, { error: "invalid_grant" }), true],
    ["Slack invalid_refresh_token", classifySlackRefusal("invalid_refresh_token"), true],
    ["Slack token_revoked", classifySlackRefusal("token_revoked"), true],
    ["Slack invalid_grant", classifySlackRefusal("invalid_grant"), true],
    // Our own client, not the user's grant.
    ["invalid_client", classifyRefreshFailure(400, { error: "invalid_client" }), false],
    ["unauthorized_client", classifyRefreshFailure(401, { error: "unauthorized_client" }), false],
    ["an unclassified answer", classifyRefreshFailure(403, { error: "access_denied" }), false],
    // The generic rule. Atlassian's 403 goes through its own classifier.
    ["invalid_grant as a 403, by the generic rule", classifyRefreshFailure(403, { error: "invalid_grant" }), false],
    ["Atlassian's invalid_grant as a 403", classifyAtlassianRefusal(403, { error: "invalid_grant" }), true],
    [
      "Atlassian's unauthorized_client naming the refresh token",
      classifyAtlassianRefusal(400, { error: "unauthorized_client", error_description: "refresh_token is invalid" }),
      true,
    ],
    [
      "Atlassian's unauthorized_client with no description",
      classifyAtlassianRefusal(400, { error: "unauthorized_client" }),
      false,
    ],
    ["Notion's invalid_grant in `code`", classifyNotionRefusal(400, { object: "error", status: 400, code: "invalid_grant" }), true],
    ["Slack's unknown code", classifySlackRefusal("ratelimited"), false],
    ["a 503", classifyRefreshFailure(503, {}), false],
    ["no answer", classifyRefreshFailure(null, new TypeError("fetch failed")), false],
  ])("%s", (_name, failure, expected) => {
    expect(refusesGrant(failure)).toBe(expected);
  });
});
