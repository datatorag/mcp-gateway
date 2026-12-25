import { describe, expect, it } from "vitest";
import { allTools } from "./index.js";
import { handleCalendar } from "./calendar.js";
import { fakeClient } from "./fake-client.test-helper.js";

/* SCRUM-419. A tool description that DESCRIBES says what the tool does, what
 * it takes and what it returns. One that INSTRUCTS tells the reader's model
 * how to behave ("always", "never", "you must", "only use"), which is the
 * shape a directory reviewer reads as a tool steering its caller.
 *
 * The rule is held for the tools written under it, by name. The older
 * descriptions were written before it and are not claimed here; widening
 * this list is how one of them is brought under the rule. */
const DESCRIBED = [
  "gws_run",
  "sheets_get_metadata",
  "sheets_copy_tab_to",
  "gmail_trash",
  "gmail_untrash",
  "gmail_list_drafts",
  "gmail_get_attachment",
  "drive_get_file",
  "drive_copy_file",
  "drive_move_file",
  "drive_trash_file",
  // SCRUM-428, the built-in connectors' surface.
  "calendar_respond_to_event",
  "calendar_list_calendars",
  "calendar_suggest_time",
  "gmail_trash_thread",
  "gmail_untrash_thread",
  "gmail_read_thread",
  "gmail_mark_spam",
  "gmail_unmark_spam",
  "drive_share_file",
  "drive_get_file_permissions",
  "drive_list_recent_files",
  // GWS step 1, item 5: the four reads say what they read and leave out.
  "drive_read_file",
  "docs_get",
  "slides_get",
  "drive_search",
  // SCRUM-531: the two event writes, rewritten with their new fields.
  "calendar_create_event",
  "calendar_update_event",
  // SCRUM-531 PR 2: the list's latest-first order and delete's this_and_following.
  "calendar_list_events",
  "calendar_delete_event",
  // Gmail parity, search and reading: paging, links, and body formats.
  "gmail_search",
  "gmail_list",
  "gmail_read",
  // Gmail parity, sending and drafts: cc, bcc, overrides, thread_id, reply drafts, and merge.
  "gmail_send",
  "gmail_reply",
  "gmail_forward",
  "gmail_create_draft",
  "gmail_update_draft",
  // Gmail parity, the small items: reading a draft, drafts list content,
  // spam on a thread (gmail_mark_spam and gmail_unmark_spam, above), and
  // label color and visibility.
  "gmail_get_draft",
  "gmail_create_label",
  "gmail_update_label",
  // The three delete tools, which move a file to the Trash.
  "docs_delete",
  "sheets_delete",
  "slides_delete",
  // The delete for good, which takes only a file already in the Trash.
  "drive_delete_trashed_file",
];

/** Words that address the reader's behaviour instead of the tool's. */
const INSTRUCTING_WORDS = /\b(always|never|must|should|do not|don't|only use|make sure|be sure|remember to|you|your|prefer|instead of|first)\b/i;
/** Emphasis by capitals, which is instruction by volume. */
const SHOUTING = /[A-Z]{4,} [A-Z]{4,}/;
const INSTRUCTING = { test: (text: string) => INSTRUCTING_WORDS.test(text) || SHOUTING.test(text) };
const instructing = (text: string) => text.match(INSTRUCTING_WORDS)?.[0] ?? text.match(SHOUTING)?.[0];

describe("descriptions describe and do not instruct (SCRUM-419)", () => {
  it("every tool under the rule is served", () => {
    const served = new Set(allTools.map((t) => t.name));
    expect(DESCRIBED.filter((n) => !served.has(n))).toEqual([]);
  });

  for (const name of DESCRIBED) {
    it(`${name}: no instructing words, in the description or any argument's`, () => {
      const tool = allTools.find((t) => t.name === name)!;
      const texts = [
        tool.description,
        ...Object.values(tool.inputSchema.properties).map((p) => String((p as { description?: string }).description ?? "")),
      ];
      for (const text of texts) {
        expect(instructing(text), text).toBeUndefined();
        expect(text).not.toContain("\u2014");
      }
    });
  }

  it("the pattern still finds what it is for, so it cannot pass by going blind", () => {
    for (const bad of [
      "FALLBACK ONLY, use dedicated tools first.",
      "Always call this before sending.",
      "You must pass a range.",
      "Never use this for drafts.",
      "Use this instead of several calls.",
      "TWO PROPERTIES THAT BITE.",
    ]) {
      expect(INSTRUCTING.test(bad), bad).toBe(true);
    }
    // And it leaves plain description alone.
    expect(INSTRUCTING.test("Moves one Gmail message to Trash. Takes the message ID. Returns the labels.")).toBe(false);
  });

  it("gws_run names the APIs it reaches and where they are documented", () => {
    const { description } = allTools.find((t) => t.name === "gws_run")!;
    for (const api of ["gmail", "calendar", "drive", "sheets", "docs", "slides", "people", "tasks"]) {
      expect(description).toContain(`(${api})`);
    }
    expect(description).toContain("https://developers.google.com/workspace");
  });
});

describe("the reads say what they leave out (GWS step 1, item 5)", () => {
  const described = (name: string) => allTools.find((t) => t.name === name)!.description;

  it("drive_read_file, docs_get, and slides_get name the coverage block", () => {
    for (const name of ["drive_read_file", "docs_get", "slides_get"]) {
      expect(described(name), name).toContain("coverage");
    }
  });

  it("drive_read_file names what it reads, what it refuses, and the route that works", () => {
    const text = described("drive_read_file");
    for (const word of ["top tab", "leftmost visible tab", "A1:Z1000", "PDF", "markdown", "file_download_link", "drive_file"]) {
      expect(text).toContain(word);
    }
  });

  it("docs_get names what text mode returns, the tab it reads, and how a long read continues (GWS step 2)", () => {
    const text = described("docs_get");
    for (const word of ["top tab", "| a | b |", "text (url)", "headers, footers, and footnotes", "table of contents is not returned", '"all"', "coverage.next", "100,000"]) {
      expect(text).toContain(word);
    }
  });

  it("drive_read_file says a Doc reads as docs_get does, and takes tab and start_index (GWS step 2)", () => {
    const text = described("drive_read_file");
    for (const word of ["same reader", "| a | b |", "text (url)", "coverage.next"]) {
      expect(text).toContain(word);
    }
    const props = allTools.find((t) => t.name === "drive_read_file")!.inputSchema.properties;
    expect(Object.keys(props)).toEqual(["file_id", "tab", "start_index", "start_slide", "end_slide", "start_row", "max_rows"]);
  });

  it("slides_get names what the outline leaves out", () => {
    const text = described("slides_get");
    for (const word of ["tables", "groups", "images", "charts", "notes"]) {
      expect(text).toContain(word);
    }
  });

  it("slides_get names what a slide returns, the range, and how a long deck continues (GWS step 2)", () => {
    const text = described("slides_get");
    for (const word of ["table", "group", "speaker notes", "n, its number", "images, the number of pictures", "videos", "start_slide", "end_slide", "coverage.next", "after a whole slide", "outline_only", "return it again in full", "full_form_too_large", "elements holds no table or group", "its position among the slide's page elements", "images_in_groups", "truncated"]) {
      expect(text).toContain(word);
    }
    const props = allTools.find((t) => t.name === "slides_get")!.inputSchema.properties;
    expect(Object.keys(props)).toEqual(["presentation_id", "start_slide", "end_slide"]);
  });

  it("drive_read_file says a deck reads as slides_get does, and takes start_slide and end_slide (GWS step 2)", () => {
    const text = described("drive_read_file");
    for (const word of ["the slides slides_get returns, from the same reader", "speaker notes", "start_slide and end_slide", "outline_only", "return it again in full", "full_form_too_large", "elements holds no table or group", "position among the slide's page elements"]) {
      expect(text).toContain(word);
    }
  });

  it("drive_read_file says what a workbook read returns, how it continues, and takes tab, start_row, and max_rows (GWS step 2)", () => {
    const text = described("drive_read_file");
    for (const word of ["every row and column that holds data", "A1:Z1000 that it returned before", "100,000 characters", "coverage.rows.narrow", "tab and start_row", "max_rows", "coverage.tab_list", "used, the range from A1", "only for the tab read", "full_form_too_large", "one bounded range", "coverage.rest_unread", "coverage.also_returned", "cut there as before", "coverage.grid.returned and complete mean what they meant before", "coverage.whole_tab", "a bounded range of rows from start_row", "answered as an error that names the failure", "coverage.rows.blank", "following coverage.next to the end reaches every cell", "coverage.data_end", "coverage.rows.total is the last row holding data"]) {
      expect(text).toContain(word);
    }
  });

  it("sheets_get_metadata reads no cell unless include_used asks for used, and says how used is read and what a failed read says (GWS step 2)", () => {
    const text = described("sheets_get_metadata");
    for (const word of ["without reading any cell", "include_used", "used, the range from A1", "values.batchGet", "used_unavailable", "not part of the response at any spreadsheet size"]) {
      expect(text).toContain(word);
    }
  });

  it("drive_search names the cap, the fields, and the account", () => {
    const text = described("drive_search");
    for (const word of ["page_size", "truncated", "webViewLink", "account"]) {
      expect(text).toContain(word);
    }
  });
});

describe("gws_run names exactly the services it can reach", () => {
  it("the eight in the description are the eight in the method table", async () => {
    const { METHOD_TABLE } = await import("../google-api/method-table.js");
    const { description } = allTools.find((t) => t.name === "gws_run")!;
    const named = [...description.matchAll(/\(([a-z]+)\)/g)].map((m) => m[1]).sort();
    expect(named).toEqual(Object.keys(METHOD_TABLE).sort());
  });
});

describe("calendar_list_events takes back the page token it hands out (SCRUM-419)", () => {
  it("sends page_token as pageToken, and sends none when none is given", async () => {
    const paged = fakeClient([{ data: { items: [] } }]);
    await handleCalendar(paged.client, "calendar_list_events", { page_token: "tok-2" });
    expect((paged.calls[0].params as Record<string, unknown>).pageToken).toBe("tok-2");

    const first = fakeClient([{ data: { items: [], nextPageToken: "tok-2" } }]);
    const result = await handleCalendar(first.client, "calendar_list_events", {});
    expect(first.calls[0].params).not.toHaveProperty("pageToken");
    expect(JSON.parse(result.content[0].text).nextPageToken).toBe("tok-2");
  });

  it("declares the argument, so the validator lets it through", () => {
    const tool = allTools.find((t) => t.name === "calendar_list_events")!;
    expect(tool.inputSchema.properties).toHaveProperty("page_token");
  });
});
