/**
 * The table of who can write the text a read tool returns.
 *
 * Held here: the table names every known read tool and nothing else, a tool
 * it does not have is answered with the widest class, and the two narrower
 * classes are written out, so moving a tool into either one is a change a
 * reviewer reads twice.
 */

import { describe, expect, it } from "vitest";
import { KNOWN_READ_TOOLS } from "./playground/tools";
import { TEXT_WRITERS, textWritersOf, type TextWriters } from "./text-sources";

const namesOf = (writers: TextWriters) =>
  Object.entries(TEXT_WRITERS)
    .filter(([, value]) => value === writers)
    .map(([name]) => name);

describe("the table and the known read tools are the same set", () => {
  it("every known read tool has an entry, so a new one is classed before it ships", () => {
    expect([...KNOWN_READ_TOOLS].filter((name) => !Object.hasOwn(TEXT_WRITERS, name))).toEqual([]);
  });

  it("every entry names a known read tool", () => {
    expect(Object.keys(TEXT_WRITERS).filter((name) => !KNOWN_READ_TOOLS.has(name))).toEqual([]);
  });
});

describe("a tool the table does not have", () => {
  it.each([
    ["a raw API call", "gws-mcp__gws_run"],
    ["a fetched web page", "scrape_fetch"],
    ["a tool nobody has classed", "gws-mcp__gmail_read_everything"],
    ["a known tool's name under another plugin", "other-mcp__gmail_list_labels"],
    ["a known tool's bare name", "gmail_list_labels"],
    ["a name every object has", "constructor"],
    ["the prototype", "__proto__"],
  ])("%s is answered as anyone's text", (_label, name) => {
    expect(textWritersOf(name)).toBe("anyone");
  });
});

describe("the narrower classes, tool by tool", () => {
  it("only these return nobody else's words", () => {
    expect(namesOf("own")).toEqual([
      "brevo-mcp__campaign_export_recipients",
      "brevo-mcp__email_stats",
      "brevo-mcp__process_get",
      "gws-mcp__calendar_freebusy",
      "gws-mcp__calendar_suggest_time",
      "gws-mcp__gmail_list_filters",
      "gws-mcp__gmail_list_labels",
      "gws-mcp__tasks_list",
      "posthog-mcp__posthog_web_overview",
    ]);
  });

  it("only these return the words of people who were let in, and of nobody else", () => {
    expect(namesOf("shared")).toEqual([
      "atlassian-mcp__confluence_get_attachment",
      "atlassian-mcp__confluence_get_comments",
      "atlassian-mcp__confluence_get_page",
      "atlassian-mcp__confluence_list_pages",
      "atlassian-mcp__confluence_search",
      "atlassian-mcp__jira_get_transitions",
      "atlassian-mcp__jira_list_fields",
      "atlassian-mcp__jira_list_worklogs",
      "brevo-mcp__account_get",
      "brevo-mcp__campaign_get",
      "brevo-mcp__campaigns_list",
      "brevo-mcp__lists_get",
      "brevo-mcp__templates_get",
      "gws-mcp__calendar_list_calendars",
      "gws-mcp__contacts_directory_search",
      "notion-mcp__notion_get_comments",
      "notion-mcp__notion_get_database",
      "notion-mcp__notion_list_meeting_notes",
      "notion-mcp__notion_list_users",
      "posthog-mcp__posthog_dashboards_list",
      "posthog-mcp__posthog_insights_list",
      "posthog-mcp__posthog_project_get",
      "slack-mcp__slack_channels_list",
      "slack-mcp__slack_users_lookup",
    ]);
  });
});
