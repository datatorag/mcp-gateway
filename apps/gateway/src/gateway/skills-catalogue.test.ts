import { describe, expect, it } from "vitest";
import { readSkillFiles, skillRunMessage } from "@/lib/skills";
import {
  echoName,
  serviceName,
  searchSkills,
  skillApplyText,
  skillNeeds,
  skillSummary,
} from "./skills-catalogue";

/* SCRUM-224: the catalogue as the MCP surface answers it. Pure, so the prompt
 * path and the tool path cannot disagree, and testable without a database. */
const brief = readSkillFiles().find((s) => s.slug === "morning-brief")!;
const NONE = new Set<string>();
const GOOGLE = new Set(["google-workspace"]);
const URL = "https://example.com/dashboard/connections";

describe("searchSkills", () => {
  it("returns the whole catalogue in authored order for an empty query", async () => {
    expect((await searchSkills(null, "")).map((s) => s.slug)).toEqual(readSkillFiles().map((s) => s.slug));
    expect((await searchSkills(null, undefined)).length).toBe(readSkillFiles().length);
  });

  it("matches title, situation, produces, slug and tool names, case-insensitively", async () => {
    expect((await searchSkills(null, "MORNING")).map((s) => s.slug)).toContain("morning-brief");
    expect((await searchSkills(null, "tasks_create")).map((s) => s.slug)).toContain("morning-brief");
    expect(await searchSkills(null, "zz-no-such-thing-zz")).toEqual([]);
  });
});

describe("echoName: the only request value ever reflected, capped and printable", () => {
  it("passes a short printable identifier through unchanged", () => {
    expect(echoName("morning-brief")).toBe("morning-brief");
  });

  it("caps at 64 characters and marks the cut", () => {
    const long = "a".repeat(200);
    const out = echoName(long);
    expect(out.length).toBeLessThanOrEqual(64 + 3);
    expect(out.endsWith("...")).toBe(true);
    expect(out.startsWith("a".repeat(64))).toBe(true);
  });

  it("strips control characters, including terminal escapes", () => {
    expect(echoName("a" + String.fromCharCode(27) + "[31mb" + String.fromCharCode(0) + "c\n")).toBe("a[31mbc");
    // C1 controls and bidi overrides too, not only ASCII.
    expect(echoName("a\u0085b\u202ec\u200bd")).toBe("abcd");
  });

  it("describes a non-string without reflecting it", () => {
    expect(echoName(undefined)).toBe("");
    expect(echoName(null)).toBe("");
    expect(echoName({ slug: "x" })).toBe("");
    expect(echoName(42)).toBe("");
  });
});

describe("skillNeeds / skillSummary: what a skill needs against what the user has", () => {
  it("names each service with whether it is connected, and whether the skill is runnable", () => {
    expect(skillNeeds(brief, NONE)).toEqual([
      { service: "google-workspace", name: "Google Workspace", connected: false },
    ]);
    expect(skillSummary(brief, NONE).runnable).toBe(false);
    expect(skillSummary(brief, GOOGLE).runnable).toBe(true);
    expect(skillSummary(brief, GOOGLE)).toMatchObject({
      slug: "morning-brief",
      title: brief.title,
      tools: brief.tools,
    });
  });
});

describe("skillApplyText: the connection preface, then the run message byte for byte", () => {
  it("ends with the same run message the dashboard submits", () => {
    const text = skillApplyText(brief, { connected: GOOGLE, accounts: [], runsAs: new Map(), connectionsUrl: URL });
    expect(text.endsWith(skillRunMessage(brief))).toBe(true);
  });

  it("points a missing service at the connect page and still hands over the skill", () => {
    const text = skillApplyText(brief, { connected: NONE, accounts: [], runsAs: new Map(), connectionsUrl: URL });
    expect(text).toContain("needs Google Workspace, which is not connected");
    expect(text).toContain(URL);
    expect(text.endsWith(skillRunMessage(brief))).toBe(true);
  });

  it("names the account the run will use: the one a call runs as, or the one the client asked for", () => {
    const accounts = [
      { connectorType: "google-workspace", accountEmail: "work@example.com", isDefault: true },
      { connectorType: "google-workspace", accountEmail: "home@example.com", isDefault: false },
    ];
    const runsAs = new Map([["google-workspace", "work@example.com"]]);
    const byDefault = skillApplyText(brief, { connected: GOOGLE, accounts, runsAs, connectionsUrl: URL });
    expect(byDefault).toContain("This run will use work@example.com");
    expect(byDefault).toContain("1 other Google Workspace account connected");
    const asked = skillApplyText(brief, {
      connected: GOOGLE,
      accounts,
      runsAs,
      account: " HOME@example.com ",
      connectionsUrl: URL,
    });
    expect(asked).toContain("This run will use home@example.com");
    // An account the user does not have is ignored, never echoed.
    const stranger = skillApplyText(brief, {
      connected: GOOGLE,
      accounts,
      runsAs,
      account: "stranger@example.org",
      connectionsUrl: URL,
    });
    expect(stranger).toContain("This run will use work@example.com");
    expect(stranger).not.toContain("stranger@example.org");
  });

  it("repeats the pick it is given and makes none of its own, whatever the list's order or flags", () => {
    // Neither the first account listed nor the one flagged default.
    const accounts = [
      { connectorType: "google-workspace", accountEmail: "first-listed@example.test", isDefault: false },
      { connectorType: "google-workspace", accountEmail: "flagged@example.test", isDefault: true },
      { connectorType: "google-workspace", accountEmail: "picked@example.test", isDefault: false },
    ];
    const text = skillApplyText(brief, {
      connected: GOOGLE,
      accounts,
      runsAs: new Map([["google-workspace", "picked@example.test"]]),
      connectionsUrl: URL,
    });
    expect(text).toContain("This run will use picked@example.test; you also have 2 other Google Workspace accounts connected");
    // A call that would name no account is not given one here either.
    const unnamed = skillApplyText(brief, {
      connected: GOOGLE,
      accounts: accounts.map((a) => ({ ...a, isDefault: false })),
      runsAs: new Map([["google-workspace", null]]),
      connectionsUrl: URL,
    });
    expect(unnamed).toContain("Google Workspace is connected.\n");
    expect(unnamed).not.toContain("This run will use");
  });
});

/* SCRUM-366: the catalogue names every connectable service in words. */
describe("serviceName", () => {
  it("names the three connectors and passes an unknown id through", () => {
    expect(serviceName("google-workspace")).toBe("Google Workspace");
    expect(serviceName("atlassian")).toBe("Atlassian");
    expect(serviceName("notion")).toBe("Notion");
    expect(serviceName("dropbox")).toBe("dropbox");
  });
});
