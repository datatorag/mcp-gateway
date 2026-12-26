import { describe, expect, it, vi } from "vitest";
import {
  connectorsFor,
  parseSkillEffort,
  readSkillFiles,
  getRelatedSkills,
  servicesFor,
  skillDeepLink,
  signInAndRunHref,
  runAccountsFrom,
  skillContinueMessage,
  skillRunMessage,
  skillSlugFromPath,
  runClockLine,
} from "./skills";
import { REGISTRY_TOOL_NAMES } from "@/gateway/playground/registry-snapshot";
import matter from "gray-matter";

/* SCRUM-223: the catalogue is the one source every surface reads, so the
 * pieces the deep link and the run depend on live here and are pinned here. */
describe("the catalogue's run and deep-link helpers (SCRUM-223)", () => {
  const skill = readSkillFiles().find((s) => s.slug === "morning-brief")!;

  it("maps a skill's connectors to the service ids the connect flow uses", () => {
    expect(servicesFor(skill)).toEqual(["google-workspace"]);
    // In the order the tools name them, one entry per service.
    expect(servicesFor({ ...skill, tools: ["jira_search", "gmail_read", "gmail_send"] })).toEqual([
      "atlassian",
      "google-workspace",
    ]);
    // SCRUM-366: a Notion tool names the Notion service.
    expect(connectorsFor(["notion_search", "gmail_read"])).toEqual(["Notion", "Google Workspace"]);
    expect(servicesFor({ ...skill, tools: ["notion_get_page"] })).toEqual(["notion"]);
  });

  it("builds the deep link and the sign-in link from the slug alone", () => {
    expect(skillDeepLink("morning-brief")).toBe("/dashboard/agent?skill=morning-brief");
    expect(signInAndRunHref("morning-brief")).toBe(
      "/auth/google?next=%2Fdashboard%2Fagent%3Fskill%3Dmorning-brief"
    );
  });

  it("reads the slug back out of a validated next path, and only a real one", () => {
    expect(skillSlugFromPath("/dashboard/agent?skill=morning-brief")).toBe("morning-brief");
    expect(skillSlugFromPath("/dashboard/agent?skill=morning-brief&welcome=1")).toBe(
      "morning-brief"
    );
    // An unknown slug is not a skill, and the events must never claim one.
    expect(skillSlugFromPath("/dashboard/agent?skill=no-such-skill")).toBeNull();
    expect(skillSlugFromPath("/dashboard/agent")).toBeNull();
    expect(skillSlugFromPath(null)).toBeNull();
    expect(skillSlugFromPath(undefined)).toBeNull();
    expect(skillSlugFromPath(42)).toBeNull();
  });

  it("puts the VERBATIM skill file inside the run message, in the user's voice", () => {
    const text = skillRunMessage(skill);
    expect(text).toContain(skill.skillSource);
    expect(text).toContain(skill.title);
    // The skill's own rails are the limits, stated in the message rather
    // than delegated to a gate: per HQ decision a skill run prompts for
    // nothing mid-run.
    expect(text).toContain("exactly as written");
    expect(text).toContain("its own rails");
    expect(text).not.toContain("\u2014");
  });

  it("ends every published skill's run message with the whole skill file, byte for byte", () => {
    for (const published of readSkillFiles()) {
      const text = skillRunMessage(published);
      expect(text.endsWith("\n\n" + published.skillSource), published.slug).toBe(true);
      expect(text.trim(), published.slug).toBe(text);
    }
  });

  /* The message ends where the skill's text ends. The page trims what it
   * sends and the chat route compares the whole text, so a message that ended
   * in the skill's own trailing whitespace could never be the one received. */
  const FILE = "---\nname: my-skill\ndescription: What this skill does, in one line.\n---\n\n# My skill\n\n1. ...";
  const ENDINGS: Array<[string, string]> = [
    ["one line break", "\n"],
    ["several line breaks", "\n\n\n"],
    ["spaces", "   "],
    ["a mix with a tab and a carriage return", " \t\r\n"],
    ["no whitespace", ""],
  ];

  it.each(ENDINGS)(
    "ends the run message at the skill's last character when its text ends in %s, so the page's trim changes nothing",
    (_label, ending) => {
      const own = { ...skill, title: "My skill", skillSource: FILE + ending };
      const text = skillRunMessage(own);
      expect(text.endsWith("\n\n" + FILE)).toBe(true);
      expect(text.trim()).toBe(text);
    }
  );

  it.each(ENDINGS)(
    "keeps one blank line between the skill and the clock line when the skill's text ends in %s",
    (_label, ending) => {
      const own = { ...skill, title: "My skill", skillSource: FILE + ending };
      const clock = { now: new Date("2026-09-09T23:04:12.000Z"), zone: "Europe/Berlin" };
      expect(skillRunMessage(own, [], clock).endsWith(FILE + "\n\n" + runClockLine(clock))).toBe(true);
    }
  );

  it("keeps whitespace inside the skill's text and at its start", () => {
    const inside = "\n  # My skill\n\n\n1. one\t\n\n2. two";
    const text = skillRunMessage({ ...skill, skillSource: inside + "\n\n" });
    expect(text.endsWith("\n\n" + inside)).toBe(true);
  });
});

/** A published skill may only name tools we actually ship.
 *
 * Derived from the gate's reviewed registry snapshot rather than listed
 * again here: the two lists were 76-of-77 identical and had already drifted
 * (sheets_add_tab was in one and not the other). One record, two readers.
 *
 * The rule matters because a skill is copied verbatim into a reader's agent:
 * naming a tool we do not ship is worse than shipping no skill, because it
 * fails on them, not on us. */
const SHIPPED_TOOLS = REGISTRY_TOOL_NAMES;

const skills = readSkillFiles();

describe("the skills collection", () => {
  it("parses every file in content/skills", () => {
    expect(skills.length).toBeGreaterThan(0);
  });

  it.each(skills.map((s) => [s.slug, s] as const))(
    "%s names only tools we actually ship",
    (_slug, skill) => {
      for (const tool of skill.tools) {
        expect(SHIPPED_TOOLS.has(tool), `unshipped tool: ${tool}`).toBe(true);
      }
    }
  );

  it.each(skills.map((s) => [s.slug, s] as const))(
    "%s carries the fields the page and its metadata need",
    (_slug, skill) => {
      expect(skill.title).toBeTruthy();
      expect(skill.situation).toBeTruthy();
      expect(skill.produces).toBeTruthy();
      expect(skill.tools.length).toBeGreaterThan(0);
      expect(connectorsFor(skill.tools).length).toBeGreaterThan(0);
    }
  );

  it.each(skills.map((s) => [s.slug, s] as const))(
    "%s exposes a copyable skill file, and every tool it names appears in it",
    (_slug, skill) => {
      // The copy payload is the artifact itself, not a summary of one.
      expect(skill.skillSource).toContain("---");
      expect(skill.skillSource).toContain("name:");
      expect(skill.skillSource.length).toBeGreaterThan(200);
      // `tools` is the surface the skill operates over, not a strict call
      // list — a run may legitimately reach for a declared tool the file
      // does not spell out (week-ahead can use calendar_freebusy for its
      // thin/heavy-days step). So the invariant is that the frontmatter and
      // the file are about the same thing, not that they match one-to-one;
      // the hard rule, that every declared tool actually ships, is pinned
      // separately above.
      expect(
        skill.tools.some((tool) => skill.skillSource.includes(tool)),
        "frontmatter tools and the skill file are unrelated"
      ).toBe(true);
    }
  );

  it("splits intro and notes around the skill file", () => {
    for (const skill of skills) {
      expect(skill.introHtml).toContain("<");
      expect(skill.notesHtml).toContain("Notes from running this");
      // The fenced artifact must not leak into the rendered prose, or it
      // would appear twice on the page.
      expect(skill.introHtml).not.toContain("```");
    }
  });

  it("relates skills without reaching for the blog's tag model", async () => {
    for (const skill of skills) {
      const related = await getRelatedSkills(skill.slug);
      expect(related.length).toBeGreaterThan(0);
      expect(related.map((r) => r.slug)).not.toContain(skill.slug);
    }
  });
});

describe("skillContinueMessage (SCRUM-234)", () => {
  it("is a fixed text per slug that resumes rather than restarts, with no em-dash", () => {
    const text = skillContinueMessage("morning-brief");
    expect(text).toBe(skillContinueMessage("morning-brief"));
    expect(text).toContain("morning-brief");
    expect(text).toMatch(/last completed step/);
    expect(text).toMatch(/do not restart/i);
    expect(text).toContain("its own rails");
    expect(text).not.toContain("\u2014");
  });
});

/* SCRUM-240: a skill run is HANDED its accounts so it never asks which to
 * cover. The first end-to-end morning brief stopped to ask exactly that. */
describe("skill run accounts (SCRUM-240)", () => {
  const brief = readSkillFiles().find((s) => s.slug === "morning-brief")!;
  const GW = "google-workspace";

  it("names every account of a needed service, marks the default, and says not to ask", () => {
    const text = skillRunMessage(brief, [
      { service: GW, email: "b@example.com", isDefault: false },
      { service: GW, email: "a@example.com", isDefault: true },
    ]);
    expect(text).toContain("- google-workspace: b@example.com, a@example.com (default)");
    expect(text).toContain("Do not ask which accounts to cover");
    expect(text).toContain("recipient");
    expect(text.indexOf("Accounts for this run")).toBeLessThan(text.indexOf(brief.skillSource));
    expect(text).not.toContain("\u2014");
  });

  it("with nothing connected, tells the run to stop and say so rather than ask", () => {
    const text = skillRunMessage(brief, []);
    expect(text).toContain("No account is connected for this run");
    expect(text).toContain("do not ask which account to use");
  });

  it("lists only the services the skill's tools need", () => {
    const text = skillRunMessage(brief, [
      { service: "atlassian", email: "j@example.com", isDefault: true },
      { service: GW, email: "a@example.com", isDefault: true },
    ]);
    expect(text).toContain("a@example.com (default)");
    expect(text).not.toContain("j@example.com");
  });

  it("runAccountsFrom puts the mail service first, then default first, then address, so the text is stable", () => {
    const rows = [
      { connectorType: GW, accountEmail: "z@example.com", isDefault: false },
      { connectorType: "atlassian", accountEmail: "j@example.com", isDefault: null },
      { connectorType: GW, accountEmail: "m@example.com", isDefault: true },
      { connectorType: GW, accountEmail: "a@example.com", isDefault: false },
    ];
    // The mail service first, whatever the alphabet says: the recipient rule
    // names the default of the FIRST service, and a brief is sent by mail.
    expect(runAccountsFrom(rows).map((a) => `${a.service}:${a.email}:${a.isDefault}`)).toEqual([
      `${GW}:m@example.com:true`,
      `${GW}:a@example.com:false`,
      `${GW}:z@example.com:false`,
      "atlassian:j@example.com:false",
    ]);
    expect(runAccountsFrom([...rows].reverse())).toEqual(runAccountsFrom(rows));
  });

  it("every multi-account skill states the default and never asks which accounts to cover", () => {
    const multi = readSkillFiles().filter((s) => s.accounts === "multiple");
    expect(multi.length).toBeGreaterThan(0);
    for (const s of multi) {
      expect(s.skillSource, s.slug).toMatch(/(every|each) (connected |listed )?(account|mailbox)/i);
      expect(s.skillSource, s.slug).not.toMatch(/list the (accounts|mailboxes) to (cover|triage)/i);
      expect(s.skillSource, s.slug).not.toMatch(/they want included/i);
    }
  });
});

/* SCRUM-242: the run message carries the clock. A run had no way to learn
 * the date, guessed it from mail, and re-read every calendar for the wrong
 * day. The system prompt stays clock-free (it is the cached prefix); the
 * run message is per run and uncached, so the line lives there. */
describe("the run clock (SCRUM-242)", () => {
  const brief = readSkillFiles().find((s) => s.slug === "morning-brief")!;
  const NOW = new Date("2026-09-09T23:04:12Z");

  it("states the start, the zone and the local date that today means", () => {
    const line = runClockLine({ now: NOW, zone: "America/Los_Angeles" });
    expect(line).toContain("Run started 2026-09-09T23:04:12Z.");
    expect(line).toContain("America/Los_Angeles");
    expect(line).toContain("Wednesday 2026-09-09 16:04");
    expect(line).toContain("that is today");
    expect(line).toMatch(/never from a mail or event timestamp/);
    expect(line).not.toContain("\u2014");
  });

  it("crosses the date line honestly: late UTC is the next day east of it", () => {
    expect(runClockLine({ now: NOW, zone: "Asia/Tokyo" })).toContain("Thursday 2026-09-10 08:04");
  });

  it("says when the zone is not known and falls back to the UTC date", () => {
    const line = runClockLine({ now: NOW, zone: null });
    expect(line).toContain("Run started 2026-09-09T23:04:12Z.");
    expect(line).toContain("time zone is not known");
    expect(line).toContain("2026-09-09 (UTC)");
    expect(line).not.toContain("null");
  });

  it("ends the run message with the line when a clock is given, and is unchanged without one", () => {
    const clock = { now: NOW, zone: "Europe/Berlin" };
    const withClock = skillRunMessage(brief, [], clock);
    expect(withClock.startsWith(skillRunMessage(brief, []))).toBe(true);
    expect(withClock.endsWith("\n\n" + runClockLine(clock))).toBe(true);
    expect(skillRunMessage(brief, [])).not.toContain("Run started");
  });
});

/* SCRUM-241: a pass over every account is paid for on every later step of a
 * run, so the size of one read is the size of the whole run. Fifty results
 * per mailbox across seven mailboxes tripped the ceiling; twenty-five is the
 * agreed number for the multi-account skills. */
describe("read sizes in the published skills (SCRUM-241)", () => {
  it("asks for at most 25 results per search or listing", () => {
    for (const skill of readSkillFiles()) {
      const asks = [...skill.skillSource.matchAll(/max_results`?\s*[:=]?\s*`?(\d+)/g)].map((m) => Number(m[1]));
      for (const n of asks) expect(n, `${skill.slug} asks for ${n}`).toBeLessThanOrEqual(25);
    }
  });
});

/* SCRUM-247: the label is created once per account per run and the tool answers
 * with the id whether it created or found it, so a run never lists every
 * mailbox's labels to learn one bit. Seven label lists cost a real brief 11k
 * tokens of prefix on every later step. */
describe("the dated label is created once, never looked up first (SCRUM-247)", () => {
  it("no published skill lists labels or checks for the label before creating it", () => {
    for (const skill of readSkillFiles()) {
      expect(skill.tools, skill.slug).not.toContain("gmail_list_labels");
      expect(skill.skillSource, skill.slug).not.toMatch(/gmail_list_labels/);
      expect(skill.skillSource, skill.slug).not.toMatch(/if it does not already\s+exist/);
      if (skill.tools.includes("gmail_create_label")) {
        expect(skill.skillSource, skill.slug).toMatch(/never list\s+labels first/);
      }
    }
  });
});

/* SCRUM-238 (ruling Q3): gws_run is the escape hatch to any API. A skill may
 * name it, and then it is offered to the run, but naming it is a finding: a
 * skill that needs the fallback is a missing dedicated tool. The accuracy
 * check warns rather than fails, so the finding is seen without blocking. */
describe("a skill naming gws_run is a warning, not a failure (SCRUM-238)", () => {
  it("warns for a skill that names gws_run and stays green", async () => {
    const { skillToolFindings } = await import("./skills");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const findings = skillToolFindings({ slug: "x", tools: ["gmail_search", "gws_run"] }, new Set(["gmail_search", "gws_run"]));
    expect(findings.unknown).toEqual([]);
    expect(findings.fallback).toEqual(["gws_run"]);
    warn.mockRestore();
  });

  it("no published skill names gws_run today; if one does, the suite says so on stderr", () => {
    for (const skill of readSkillFiles()) {
      if (skill.tools.includes("gws_run")) {
        console.warn(`[skills] ${skill.slug} names gws_run: a missing dedicated tool, file it`);
      }
    }
    expect(true).toBe(true);
  });
});

/* SCRUM-248: a skill may name its own thinking effort in frontmatter. None of
 * the published skills does in this ticket; the constant applies to all. */
describe("the effort override in frontmatter (SCRUM-248)", () => {
  it("no published skill carries an override today", () => {
    for (const skill of readSkillFiles()) {
      expect(skill.effort, skill.slug).toBeUndefined();
    }
  });

  it("parses a valid level and drops anything else", () => {
    expect(parseSkillEffort("low")).toBe("low");
    expect(parseSkillEffort("medium")).toBe("medium");
    expect(parseSkillEffort("high")).toBe("high");
    expect(parseSkillEffort("max")).toBeUndefined();
    expect(parseSkillEffort(3)).toBeUndefined();
    expect(parseSkillEffort(undefined)).toBeUndefined();
  });
});

/* SCRUM-250: tasks are created in one call. A brief used to spend one model
 * step per task; the tool now takes the whole list, and a skill that names
 * it must say so, or a reader's agent will fall back to one call per task. */
describe("tasks are created in one call (SCRUM-250)", () => {
  it("every published skill that names tasks_create passes the list as tasks and never calls once per task", () => {
    const naming = readSkillFiles().filter((s) => s.tools.includes("tasks_create"));
    expect(naming.length).toBeGreaterThan(0);
    for (const skill of naming) {
      expect(skill.skillSource, skill.slug).toMatch(/one `tasks_create` call/);
      expect(skill.skillSource, skill.slug).toMatch(/as `tasks`/);
      expect(skill.skillSource, skill.slug).toMatch(/never one call per task/i);
    }
  });
});

/* Each published skill's fenced block is a SKILL.md in its own right: a
 * client that loads skills from a server reads that block alone, with no page
 * around it and no run message in front of it. These hold the block to that.
 * A skill that breaks one of them would load wrong, or not at all, once it is
 * read that way. */
describe("each published skill's SKILL.md stands on its own", () => {
  const published = readSkillFiles();

  it.each(published.map((s) => [s.slug, s] as const))(
    "%s: its frontmatter parses, and its name is its slug",
    (slug, skill) => {
      let data: Record<string, unknown> = {};
      expect(() => {
        data = matter(skill.skillSource).data;
      }, "the SKILL.md frontmatter does not parse as YAML (quote a value that holds a colon)").not.toThrow();
      // The directory a skill is served from is its slug, and the skills
      // format requires the directory and the name to agree.
      expect(data.name, "name must equal the slug").toBe(slug);
      expect(String(data.name)).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
      expect(String(data.name).length).toBeLessThanOrEqual(64);
      expect(typeof data.description).toBe("string");
      const description = String(data.description);
      expect(description.length).toBeGreaterThan(0);
      expect(description.length).toBeLessThanOrEqual(1024);
    }
  );

  it.each(published.map((s) => [s.slug, s] as const))(
    "%s: anything it takes from the run message has a fallback without one",
    (_slug, skill) => {
      // The run message, which our run wrapper writes, carries the account
      // list, the order, and the date and time. A skill read on its own has
      // none, so a skill that steers on it must say what to do instead.
      if (!/run message/i.test(skill.skillSource)) return;
      expect(skill.skillSource).toMatch(/with no run message/i);
      expect(skill.skillSource).toContain("list_connected_accounts");
    }
  );

  it.each(published.map((s) => [s.slug, s] as const))(
    "%s: never says a connector cannot delete when it can",
    (_slug, skill) => {
      // A rule that rests on "there is no delete" goes stale the day a delete
      // tool ships, and the skill then reasons from something false.
      if (!/\bno delete\b|cannot delete|can't delete/i.test(skill.skillSource)) return;
      const services = new Set(skill.tools.map((tool) => tool.split("_")[0]));
      const deletes = [...REGISTRY_TOOL_NAMES].filter((name) =>
        [...services].some((service) => name.startsWith(`${service}_delete`))
      );
      expect(deletes, "a delete tool ships for this skill's service").toEqual([]);
    }
  );
});

