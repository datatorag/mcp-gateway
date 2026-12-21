import { describe, it, expect } from "vitest";
import {
  missingAccessFor403,
  GWS_SCOPE_LIST,
  GOOGLE_WORKSPACE_SERVICE,
  scopeDelta,
  grantedServiceCount,
  requiredScopeForTool,
  checkScopeForTool,
  rewriteScopeError,
  missingScopeMessage,
} from "./scope-grant";

/** What Google actually RETURNS for a full grant: our requested list with the
 * identity scopes in their stored long form. If the alias table ever breaks,
 * this string — the shape every healthy production row has — reads as
 * partial, and the whole feature starts nagging users with full grants. */
const FULL_GRANT_AS_GOOGLE_RETURNS_IT = GWS_SCOPE_LIST.map((s) =>
  s === "email" ? "https://www.googleapis.com/auth/userinfo.email" : s
).join(" ");

describe("scopeDelta", () => {
  it("reads a full grant in Google's returned spelling as complete", () => {
    const delta = scopeDelta(
      GOOGLE_WORKSPACE_SERVICE,
      FULL_GRANT_AS_GOOGLE_RETURNS_IT
    );
    expect(delta.complete).toBe(true);
    expect(delta.missing).toEqual([]);
  });

  it("names exactly what an identity-only grant is missing", () => {
    // The shape of a user who unticked everything: only the identity scopes.
    const delta = scopeDelta(
      GOOGLE_WORKSPACE_SERVICE,
      "https://www.googleapis.com/auth/userinfo.email openid"
    );
    expect(delta.complete).toBe(false);
    expect(delta.missing.map((m) => m.displayName).sort()).toEqual([
      "Calendar",
      "Contacts",
      "Docs",
      "Drive",
      "Gmail",
      "Sheets",
      "Slides",
      "Tasks",
    ]);
  });

  it("reports a single unticked scope by name", () => {
    const allButGmail = GWS_SCOPE_LIST.filter(
      (s) => !s.includes("gmail.modify")
    ).join(" ");
    const delta = scopeDelta(GOOGLE_WORKSPACE_SERVICE, allButGmail);
    expect(delta.complete).toBe(false);
    expect(delta.missing).toEqual([
      {
        scope: "https://www.googleapis.com/auth/gmail.modify",
        displayName: "Gmail",
      },
    ]);
  });

  it("treats a null scopes value (legacy row) as complete — fail-open", () => {
    expect(scopeDelta(GOOGLE_WORKSPACE_SERVICE, null).complete).toBe(true);
  });

  it("treats non-Google services as trivially complete", () => {
    const delta = scopeDelta("atlassian", "read:jira-work");
    expect(delta.complete).toBe(true);
    expect(delta.missing).toEqual([]);
  });

  it("never lists an identity scope as missing", () => {
    // Even an empty grant only misses API scopes; openid/email are not
    // untickable on the consent screen.
    const delta = scopeDelta(GOOGLE_WORKSPACE_SERVICE, "");
    expect(
      delta.missing.every(
        (m) => m.scope !== "openid" && m.scope !== "email"
      )
    ).toBe(true);
    expect(delta.missing).toHaveLength(8);
  });
});

describe("requiredScopeForTool", () => {
  it("maps namespaced and plain names identically", () => {
    expect(requiredScopeForTool("gws-mcp__gmail_search")).toEqual(
      requiredScopeForTool("gmail_search")
    );
    expect(requiredScopeForTool("gmail_search")?.displayName).toBe("Gmail");
  });

  it("maps every prefix family to its scope", () => {
    expect(requiredScopeForTool("drive_search")?.displayName).toBe("Drive");
    expect(requiredScopeForTool("docs_create")?.displayName).toBe("Docs");
    expect(requiredScopeForTool("sheets_append")?.displayName).toBe("Sheets");
    expect(requiredScopeForTool("slides_get")?.displayName).toBe("Slides");
    expect(requiredScopeForTool("calendar_list_events")?.displayName).toBe(
      "Calendar"
    );
    expect(requiredScopeForTool("contacts_list")?.displayName).toBe(
      "Contacts"
    );
    expect(requiredScopeForTool("tasks_create")?.displayName).toBe("Tasks");
  });

  it("makes no claim for meta tools or other connectors", () => {
    expect(requiredScopeForTool("gws_run")).toBeNull();
    expect(requiredScopeForTool("gws_auth_setup")).toBeNull();
    expect(requiredScopeForTool("atlassian-mcp__jira_search")).toBeNull();
  });
});

describe("checkScopeForTool", () => {
  const identityOnly = "https://www.googleapis.com/auth/userinfo.email openid";

  it("blocks a tool whose scope was not granted, with the worded message", () => {
    const check = checkScopeForTool({
      toolName: "gws-mcp__drive_search",
      service: GOOGLE_WORKSPACE_SERVICE,
      granted: identityOnly,
      surface: "mcp",
      connectionsUrl: "https://datatorag.com/dashboard",
    });
    expect(check.ok).toBe(false);
    if (!check.ok) {
      expect(check.missing.displayName).toBe("Drive");
      expect(check.message).toContain("Drive access");
      expect(check.message).toContain("https://datatorag.com/dashboard");
      // Never a scope URL in front of a user.
      expect(check.message).not.toContain("googleapis.com");
    }
  });

  it("passes a tool whose scope IS granted", () => {
    const check = checkScopeForTool({
      toolName: "gmail_search",
      service: GOOGLE_WORKSPACE_SERVICE,
      granted: FULL_GRANT_AS_GOOGLE_RETURNS_IT,
      surface: "agent",
    });
    expect(check.ok).toBe(true);
  });

  it("fails open on unmapped tools, legacy null scopes, and other services", () => {
    expect(
      checkScopeForTool({
        toolName: "gws_run",
        service: GOOGLE_WORKSPACE_SERVICE,
        granted: identityOnly,
        surface: "agent",
      }).ok
    ).toBe(true);
    expect(
      checkScopeForTool({
        toolName: "gmail_search",
        service: GOOGLE_WORKSPACE_SERVICE,
        granted: null,
        surface: "agent",
      }).ok
    ).toBe(true);
    expect(
      checkScopeForTool({
        toolName: "jira_search",
        service: "atlassian",
        granted: "read:jira-work",
        surface: "agent",
      }).ok
    ).toBe(true);
  });
});

describe("rewriteScopeError", () => {
  const base = {
    toolName: "gws-mcp__gmail_search",
    service: GOOGLE_WORKSPACE_SERVICE,
    surface: "mcp" as const,
    connectionsUrl: "https://datatorag.com/dashboard",
  };

  it("rewrites Google's insufficient-scope shapes", () => {
    for (const text of [
      "Request had insufficient authentication scopes.",
      "403 ACCESS_TOKEN_SCOPE_INSUFFICIENT",
      'reason: "insufficientPermissions"',
    ]) {
      const rewritten = rewriteScopeError({ ...base, errorText: text });
      expect(rewritten).toContain("Gmail access");
      expect(rewritten).toContain("reconnect Google Workspace");
    }
  });

  /** The EXACT production error text, byte-identical from two independent
   * sources (see SCRUM-136):
   *
   *  1. Captured 2026-08-20 through the deployed plugin by calling
   *     gmail_search under a production grant that lacks gmail.modify — the
   *     HQ-directed live repro; no user identifiers involved.
   *  2. Recorded organically in our own message store: mastra_messages
   *     thread z7RAdi-WrFWpwuCKR-BMmu9fHkyQTw95 holds a real user's
   *     drive_search failing with this same string verbatim.
   *
   * This string, not documentation, is what SCOPE_ERROR_PATTERNS is pinned
   * against — a rewrite that never matches would be the at-failure behaviour
   * silently not shipping. DO NOT loosen the patterns without re-deriving
   * from a source like these. RE-VERIFICATION TRAP: usage_events is the
   * wrong corpus — it stores this message REDACTED ("[redacted-content]"),
   * so searching there returns a confident false negative that reads as "we
   * have no scope errors". mastra_messages keeps the raw text. */
  const PRODUCTION_SCOPE_403 =
    'Error: API error: {"error":{"code":403,"message":"Request had insufficient authentication scopes.","reason":"insufficientPermissions"}}';

  it("rewrites the EXACT error a real short grant produced (captured live)", () => {
    const rewritten = rewriteScopeError({ ...base, errorText: PRODUCTION_SCOPE_403 });
    expect(rewritten).toContain("Gmail access");
    expect(rewritten).toContain("https://datatorag.com/dashboard");
    expect(rewritten).not.toContain("insufficientPermissions");
  });

  it("rewrites the same text on the tool it organically hit: drive_search", () => {
    // The message-store occurrence (source 2 above) was a drive_search call,
    // so the organic shape resolves to Drive, not Gmail.
    const rewritten = rewriteScopeError({
      ...base,
      toolName: "gws-mcp__drive_search",
      errorText: PRODUCTION_SCOPE_403,
    });
    expect(rewritten).toContain("Drive access");
    expect(rewritten).not.toContain("insufficient authentication scopes");
  });

  it("returns null for errors that are not scope errors — the check can go red", () => {
    // File-level sharing refusals and everything else keep their own message.
    expect(
      rewriteScopeError({
        ...base,
        errorText: "PERMISSION_DENIED: The caller does not have permission",
      })
    ).toBeNull();
    expect(
      rewriteScopeError({ ...base, errorText: "rate limit exceeded" })
    ).toBeNull();
    expect(rewriteScopeError({ ...base, errorText: null })).toBeNull();
  });

  it("returns null for non-Google services even on matching text", () => {
    expect(
      rewriteScopeError({
        ...base,
        service: "atlassian",
        errorText: "insufficient authentication scopes",
      })
    ).toBeNull();
  });

  it("uses the generic wording when the tool has no scope mapping", () => {
    const rewritten = rewriteScopeError({
      ...base,
      toolName: "gws_run",
      errorText: "ACCESS_TOKEN_SCOPE_INSUFFICIENT",
    });
    expect(rewritten).toContain("a Google permission this tool needs");
  });
});

describe("missingScopeMessage copy rules", () => {
  it("contains no em-dashes and no scope URLs on either surface", () => {
    for (const surface of ["mcp", "agent"] as const) {
      const msg = missingScopeMessage({
        displayName: "Gmail",
        surface,
        connectionsUrl: "https://datatorag.com/dashboard",
      });
      expect(msg).not.toContain("—");
      expect(msg).not.toContain("googleapis.com");
    }
  });

  it("agent surface instructs a request_connection call rather than a link", () => {
    const msg = missingScopeMessage({ displayName: "Drive", surface: "agent" });
    expect(msg).toContain("request_connection");
    expect(msg).toContain('"google-workspace"');
  });
});

/**
 * SCRUM-145: the refusal must be honest about ACCOUNTS. "Gmail not granted"
 * alone survives the user complying with it — they grant Gmail on a second
 * account and read the identical sentence again. With the judged account and
 * a granting alternate named, the sentence cannot survive compliance.
 */
describe("missingScopeMessage account honesty (SCRUM-145)", () => {
  const URL = "https://datatorag.com/dashboard/connections";

  it("mcp surface names the account it judged", () => {
    const msg = missingScopeMessage({
      displayName: "Gmail",
      surface: "mcp",
      connectionsUrl: URL,
      accountEmail: "narrow@example.com",
    });
    expect(msg).toContain("narrow@example.com");
    expect(msg).toContain("Gmail access");
    expect(msg).toContain(URL);
  });

  it("mcp surface names the alternate that CAN serve, with both ways to use it", () => {
    const msg = missingScopeMessage({
      displayName: "Gmail",
      surface: "mcp",
      connectionsUrl: URL,
      accountEmail: "narrow@example.com",
      alternates: ["granted@example.com"],
    });
    expect(msg).toContain("narrow@example.com");
    expect(msg).toContain("granted@example.com");
    // The two escape hatches an MCP caller actually has: the account
    // parameter, or moving the default.
    expect(msg).toContain('account "granted@example.com"');
    expect(msg).toContain("default");
    expect(msg).toContain(URL);
    expect(msg).not.toContain("—");
    expect(msg).not.toContain("googleapis.com");
  });

  it("agent surface names both accounts but never suggests the stripped account argument", () => {
    const msg = missingScopeMessage({
      displayName: "Gmail",
      surface: "agent",
      accountEmail: "narrow@example.com",
      alternates: ["granted@example.com"],
    });
    expect(msg).toContain("narrow@example.com");
    expect(msg).toContain("granted@example.com");
    // The agent session always runs as the default account (the account
    // argument is stripped before dispatch), so the model must steer the
    // user to the default switch, not to a parameter that will be ignored.
    expect(msg).toContain("default");
    expect(msg).not.toContain('pass account');
    expect(msg).toContain("request_connection");
    expect(msg).not.toContain("—");
  });

  it("without account knowledge the original sentences stand unchanged", () => {
    const msg = missingScopeMessage({
      displayName: "Gmail",
      surface: "mcp",
      connectionsUrl: URL,
    });
    expect(msg).toContain("Google Workspace is connected, but Gmail access");
  });
});

/**
 * SCRUM-145: the ranking behind the default-account rule. Zero is the only
 * score that permits moving a default, so the boundary cases are the test.
 */
describe("grantedServiceCount", () => {
  const IDENTITY_ONLY =
    "openid https://www.googleapis.com/auth/userinfo.email";

  it("scores an identity-only grant as zero — it can serve nothing", () => {
    expect(grantedServiceCount(GOOGLE_WORKSPACE_SERVICE, IDENTITY_ONLY)).toBe(0);
  });

  it("scores a single-service grant above zero — a possible deliberate choice", () => {
    const gmailOnly = `${IDENTITY_ONLY} https://www.googleapis.com/auth/gmail.modify`;
    expect(grantedServiceCount(GOOGLE_WORKSPACE_SERVICE, gmailOnly)).toBe(1);
  });

  it("scores a full grant highest", () => {
    const full = grantedServiceCount(
      GOOGLE_WORKSPACE_SERVICE,
      FULL_GRANT_AS_GOOGLE_RETURNS_IT
    );
    expect(full).toBeGreaterThan(1);
    expect(
      grantedServiceCount(GOOGLE_WORKSPACE_SERVICE, IDENTITY_ONLY)
    ).toBeLessThan(full);
  });

  it("fails open: legacy null scopes and non-Google services score as fully usable", () => {
    const full = grantedServiceCount(
      GOOGLE_WORKSPACE_SERVICE,
      FULL_GRANT_AS_GOOGLE_RETURNS_IT
    );
    expect(grantedServiceCount(GOOGLE_WORKSPACE_SERVICE, null)).toBe(full);
    expect(grantedServiceCount("atlassian", "read:jira-work")).toBe(full);
  });
});

describe("missingAccessFor403: the access a Google 403 after the call can truthfully name", () => {
  const ALL = [
    "openid",
    "https://www.googleapis.com/auth/userinfo.email",
    "https://www.googleapis.com/auth/gmail.modify",
    "https://www.googleapis.com/auth/drive",
    "https://www.googleapis.com/auth/calendar",
    "https://www.googleapis.com/auth/documents",
    "https://www.googleapis.com/auth/spreadsheets",
    "https://www.googleapis.com/auth/presentations",
    "https://www.googleapis.com/auth/contacts",
    "https://www.googleapis.com/auth/tasks",
  ];
  const without = (...urls: string[]) => ALL.filter((s) => !urls.some((u) => s.endsWith(u))).join(" ");

  it("the tool's own scope, when the grant lacks it", () => {
    expect(missingAccessFor403("gws-mcp__docs_read", without("/documents"))).toBe("Docs");
    expect(missingAccessFor403("gws-mcp__docs_read", without("/documents", "/drive"))).toBe("Docs");
  });

  it("the one missing scope, when the tool's own is granted (docs_delete deletes through Drive)", () => {
    expect(missingAccessFor403("gws-mcp__docs_delete", without("/drive"))).toBe("Drive");
    expect(missingAccessFor403("gws-mcp__gmail_save_attachment_to_drive", without("/drive"))).toBe("Drive");
  });

  it("nothing, when the tool's own is granted and more than one other is missing", () => {
    expect(missingAccessFor403("gws-mcp__docs_delete", without("/drive", "/tasks"))).toBeNull();
  });

  it("nothing, for a complete grant or a grant it cannot read", () => {
    expect(missingAccessFor403("gws-mcp__docs_delete", ALL.join(" "))).toBeNull();
    expect(missingAccessFor403("gws-mcp__docs_delete", null)).toBeNull();
  });

  it("for a tool the catalog does not map, only the one missing scope", () => {
    expect(missingAccessFor403("gws-mcp__gws_run", without("/drive"))).toBe("Drive");
    expect(missingAccessFor403("gws-mcp__gws_run", without("/drive", "/tasks"))).toBeNull();
  });
});
