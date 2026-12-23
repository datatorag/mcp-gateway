import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "./create-server.js";
import { GwsClient } from "./gws-client.js";
import { masked } from "./readers/field-mask.test-helper.js";
import { retryClock } from "./google-api/rate-limit-retry.js";
import { coveredResponse } from "./tools/coverage.js";

/* GWS step 1, item 2: every read says what it left out, in one `coverage`
 * block of the same shape. Driven through the MCP server the way the gateway
 * calls it, against a stubbed fetch that answers with the shapes the Drive,
 * Sheets, Docs, and Slides API references document (Discovery schemas
 * Spreadsheet.sheets[].properties, Document and Tab, Presentation and Page).
 * The stub routes on the request, never on call order, so the extra metadata
 * call may run beside the read. */

const TOKEN = "fixture-bearer-not-a-real-token";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

type Result = { isError?: boolean; content: Array<{ text: string }> };
type Sent = { method: string; url: URL };

async function call(name: string, args: Record<string, unknown>) {
  const server = createMcpServer(new GwsClient({ accessToken: TOKEN }));
  const [a, b] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(a), mcp.connect(b)]);
  return (await mcp.callTool({ name, arguments: args })) as Result;
}

function google(respond: (req: Sent) => Response) {
  const sent: Sent[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const req = { method: (init?.method ?? "GET").toUpperCase(), url: new URL(String(input)) };
    sent.push(req);
    return respond(req);
  });
  return sent;
}

const body = (res: Result) => JSON.parse(res.content[0].text) as Record<string, unknown>;

beforeEach(() => {
  vi.spyOn(retryClock, "sleep").mockResolvedValue();
});
afterEach(() => {
  vi.restoreAllMocks();
});

const GOOGLE_SHEET = "application/vnd.google-apps.spreadsheet";
const GOOGLE_DOC = "application/vnd.google-apps.document";
const GOOGLE_SLIDES = "application/vnd.google-apps.presentation";
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const SHEET_FIELDS = "sheets.properties(title,hidden,gridProperties)";

/** spreadsheets.get with the fields mask: three tabs, the first 30 columns
 * wide, the third hidden. */
const threeTabs = {
  sheets: [
    { properties: { title: "Wide", gridProperties: { rowCount: 5, columnCount: 30 } } },
    { properties: { title: "Second", gridProperties: { rowCount: 1000, columnCount: 26 } } },
    { properties: { title: "HiddenThird", hidden: true, gridProperties: { rowCount: 1000, columnCount: 26 } } },
  ],
};
/** values.get answers, by the range asked for: origin/main's A1:Z1000 (no
 * tab named, so the first visible tab, echoed with its name) and, for a grid
 * wider than Z, the bounded read of the rest (GWS step 2). Values come back
 * trimmed to where the data ends. */
type ValueAnswers = Record<string, { range: string; values?: string[][] }>;
const WIDE_ANSWERS: ValueAnswers = {
  "A1:Z1000": { range: "Wide!A1:Z1000", values: [["c01", "c02"], ["1", "2"]] },
  "'Wide'!A1:AD5": { range: "Wide!A1:AD5", values: [["c01", "c02"], ["1", "2"]] },
};

/** A spreadsheet answer for whichever Sheets call was sent. */
function sheetAnswer(url: URL, meta: unknown, answers: ValueAnswers): Response | undefined {
  if (url.hostname !== "sheets.googleapis.com") return undefined;
  const range = /\/values\/(.+)$/.exec(decodeURIComponent(url.pathname));
  return range ? json({ majorDimension: "ROWS", ...answers[range[1]] }) : json(meta);
}

describe("drive_read_file on a Google Sheet reports tabs and grid", () => {
  it("a 3-tab sheet with one hidden tab and a 30-column grid", async () => {
    const sent = google(({ url }) => sheetAnswer(url, threeTabs, WIDE_ANSWERS) ?? json({ name: "repro", mimeType: GOOGLE_SHEET }));
    const res = await call("drive_read_file", { file_id: "sheet-1" });
    expect(res.isError).toBeFalsy();
    const out = body(res);
    // GWS step 2: origin/main's read, then the bounded rest of the same tab;
    // no other tab's values are read.
    expect(out.content).toEqual([["c01", "c02"], ["1", "2"]]);
    const meta = sent.find((s) => s.url.hostname === "sheets.googleapis.com" && !s.url.pathname.includes("/values/"))!;
    expect(decodeURIComponent(meta.url.pathname)).toBe("/v4/spreadsheets/sheet-1");
    expect(meta.url.searchParams.get("fields")).toBe(SHEET_FIELDS);
    const values = sent.filter((s) => s.url.pathname.includes("/values/")).map((s) => decodeURIComponent(s.url.pathname));
    expect(values).toEqual(["/v4/spreadsheets/sheet-1/values/A1:Z1000", "/v4/spreadsheets/sheet-1/values/'Wide'!A1:AD5"]);
    expect(out.coverage).toEqual(THREE_TABS_COVERAGE);
    // Beside the existing keys, which keep their names and order.
    expect(Object.keys(out)).toEqual(["fileId", "name", "mimeType", "content", "coverage"]);
  });

  it("an .xlsx is reported from its converted copy", async () => {
    const sent = google(({ method, url }) => {
      const sheets = sheetAnswer(url, threeTabs, WIDE_ANSWERS);
      if (sheets) return sheets;
      if (method === "POST" && decodeURIComponent(url.pathname).endsWith("/files/xlsx-1/copy")) {
        return json({ id: "tmp-1", mimeType: GOOGLE_SHEET });
      }
      if (method === "DELETE") return new Response(null, { status: 204 });
      return json({ name: "repro.xlsx", mimeType: XLSX });
    });
    const res = await call("drive_read_file", { file_id: "xlsx-1" });
    expect(res.isError).toBeFalsy();
    const out = body(res);
    expect(out.coverage).toEqual(THREE_TABS_COVERAGE);
    const meta = sent.find((s) => s.url.hostname === "sheets.googleapis.com" && !s.url.pathname.includes("/values/"))!;
    expect(decodeURIComponent(meta.url.pathname)).toBe("/v4/spreadsheets/tmp-1");
  });

  it("a sheet read whole is complete", async () => {
    const one = { sheets: [{ properties: { title: "Only", gridProperties: { rowCount: 1000, columnCount: 26 } } }] };
    google(({ url }) => sheetAnswer(url, one, { "A1:Z1000": { range: "Only!A1:Z1000", values: [["a"]] } }) ?? json({ name: "s", mimeType: GOOGLE_SHEET }));
    const out = body(await call("drive_read_file", { file_id: "sheet-2" }));
    expect(out.coverage).toEqual({
      complete: true,
      tabs: { total: 1, returned: 1, not_returned: [] },
      tab_list: [{ title: "Only", hidden: false, rows: 1000, columns: 26, used: "Only!A1:A1" }],
      grid: { columns: 26, rows: 1000, returned: "Only!A1:Z1000" },
      truncated: false,
    });
  });

  it("a hidden first tab is not the tab read: the first visible one is", async () => {
    const hiddenFirst = {
      sheets: [
        { properties: { title: "Secret", hidden: true, gridProperties: { rowCount: 10, columnCount: 5 } } },
        { properties: { title: "Shown", gridProperties: { rowCount: 10, columnCount: 5 } } },
      ],
    };
    google(({ url }) => sheetAnswer(url, hiddenFirst, { "A1:Z1000": { range: "Shown!A1:Z1000", values: [["a"]] } }) ?? json({ name: "s", mimeType: GOOGLE_SHEET }));
    const out = body(await call("drive_read_file", { file_id: "sheet-3" }));
    expect(out.content).toEqual([["a"]]);
    expect(out.coverage).toMatchObject({
      complete: false,
      tabs: { total: 2, returned: 1, not_returned: ["Secret (hidden)"] },
      grid: { columns: 5, rows: 10 },
    });
  });
});

/* The three tabs: the first read whole (grid.returned stays origin/main's
 * echo of its own read, and whole_tab says every cell came back), the other
 * two named, and every tab listed with its grid, with where its data ends
 * only for the tab read (GWS step 2). */
const THREE_TABS_COVERAGE = {
  complete: false,
  tabs: { total: 3, returned: 1, not_returned: ["Second", "HiddenThird (hidden)"] },
  tab_list: [
    { title: "Wide", hidden: false, rows: 5, columns: 30, used: "Wide!A1:B2" },
    { title: "Second", hidden: false, rows: 1000, columns: 26 },
    { title: "HiddenThird", hidden: true, rows: 1000, columns: 26 },
  ],
  grid: { columns: 30, rows: 5, returned: "Wide!A1:Z1000" },
  whole_tab: true,
  truncated: false,
};

/* A Document as documents.get returns it without includeTabsContent: the
 * first tab's body, headers, footers, and footnotes on the Document. */
const docWithEverything = {
  documentId: "doc-1",
  title: "Budget",
  body: {
    content: [
      { endIndex: 1, sectionBreak: { sectionStyle: {} } },
      {
        startIndex: 1,
        endIndex: 16,
        paragraph: { elements: [{ startIndex: 1, endIndex: 16, textRun: { content: "Budget heading\n", textStyle: {} } }] },
      },
      {
        startIndex: 16,
        endIndex: 50,
        paragraph: {
          elements: [
            { startIndex: 16, endIndex: 24, textRun: { content: "See the ", textStyle: {} } },
            {
              startIndex: 24,
              endIndex: 36,
              textRun: { content: "pricing page", textStyle: { underline: true, link: { url: "https://example.com/pricing" } } },
            },
            { startIndex: 36, endIndex: 37, footnoteReference: { footnoteId: "kix.fn1", footnoteNumber: "1" } },
            { startIndex: 37, endIndex: 50, textRun: { content: " for details\n", textStyle: {} } },
          ],
        },
      },
      {
        startIndex: 50,
        endIndex: 80,
        table: {
          rows: 2,
          columns: 2,
          tableRows: [
            { tableCells: [{ content: [{ paragraph: { elements: [{ textRun: { content: "Budget\n" } }] } }] }] },
          ],
        },
      },
      {
        startIndex: 80,
        endIndex: 81,
        paragraph: { elements: [{ startIndex: 80, endIndex: 81, textRun: { content: "\n", textStyle: {} } }] },
      },
    ],
  },
  headers: { "kix.h1": { headerId: "kix.h1", content: [{ paragraph: { elements: [{ textRun: { content: "Header\n" } }] } }] } },
  footnotes: { "kix.fn1": { footnoteId: "kix.fn1", content: [{ paragraph: { elements: [{ textRun: { content: "A note\n" } }] } }] } },
};
/** documents.get with the tab-properties mask: two tabs, no body. */
const twoTabs = {
  tabs: [
    { tabProperties: { tabId: "t.0", title: "Tab 1", index: 0 } },
    { tabProperties: { tabId: "t.abc", title: "Notes", index: 1 } },
  ],
};

/** The tab-properties call carries a fields mask naming tabs; the read's mask starts with the document's id. */
const isTabsCall = (url: URL) => (url.searchParams.get("fields") ?? "").startsWith("tabs(");

function docsAnswer(url: URL, doc: unknown, tabs: unknown): Response | undefined {
  if (url.hostname !== "docs.googleapis.com") return undefined;
  return json(masked(url, isTabsCall(url) ? tabs : doc));
}

/* GWS step 2: the table, the link's target, the header, and the footnote are
 * returned now, so they are no longer counted; the second tab still is. */
const DOC_COVERAGE = {
  complete: false,
  tabs: { total: 2, returned: 1, not_returned: ["Notes"] },
  skipped: { tables: 0, table_of_contents: 0, links: 0, headers: 0, footers: 0, footnotes: 0 },
  truncated: false,
};
const DOC_TEXT =
  "Budget heading\nSee the pricing page (https://example.com/pricing)[^1] for details\n| Budget |\n\n" +
  "=== Header ===\nHeader\n=== Footnotes ===\n[^1]: A note\n";

describe("docs_get text and drive_read_file on a Doc report what the walk skipped", () => {
  it("a doc with a table, a link, a header, a footnote, and two tabs", async () => {
    const sent = google(({ url }) => docsAnswer(url, docWithEverything, twoTabs) ?? json({}));
    const res = await call("docs_get", { document_id: "doc-1", mode: "text" });
    expect(res.isError).toBeFalsy();
    const out = body(res);
    expect(out.text).toBe(DOC_TEXT);
    expect(out.coverage).toEqual(DOC_COVERAGE);
    expect(Object.keys(out)).toEqual(["documentId", "title", "text", "coverage"]);

    // The read names the content it renders; the tab call asks for tab
    // properties only.
    const [read, tabs] = [sent.find((s) => !isTabsCall(s.url))!, sent.find((s) => isTabsCall(s.url))!];
    expect(read.url.searchParams.get("fields")).toMatch(/^documentId,title,body\(/);
    expect(read.url.searchParams.has("includeTabsContent")).toBe(false);
    expect(tabs.url.searchParams.get("includeTabsContent")).toBe("true");
    const mask = tabs.url.searchParams.get("fields")!;
    expect(mask).toContain("tabProperties(tabId,title)");
    expect(mask).toContain("childTabs(");
    expect(mask).not.toContain("documentTab");
    expect(sent).toHaveLength(2);
  });

  it("drive_read_file on the same Doc reports the same block", async () => {
    google(({ url }) => docsAnswer(url, docWithEverything, twoTabs) ?? json({ name: "Budget", mimeType: GOOGLE_DOC }));
    const out = body(await call("drive_read_file", { file_id: "doc-1" }));
    expect(out.content).toBe(DOC_TEXT);
    expect(out.coverage).toEqual(DOC_COVERAGE);
  });

  it("child tabs are counted and named", async () => {
    const nested = {
      tabs: [
        { tabProperties: { tabId: "t.0", title: "Main" }, childTabs: [{ tabProperties: { tabId: "t.1", title: "Sub" } }] },
        { tabProperties: { tabId: "t.2", title: "Other" } },
      ],
    };
    google(({ url }) => docsAnswer(url, docWithEverything, nested) ?? json({}));
    const out = body(await call("docs_get", { document_id: "doc-1" }));
    expect((out.coverage as Record<string, unknown>).tabs).toEqual({ total: 3, returned: 1, not_returned: ["Sub", "Other"] });
  });

  it("a doc with only paragraphs and one tab is complete", async () => {
    const plain = {
      documentId: "doc-2",
      title: "Plain",
      body: {
        content: [
          { startIndex: 1, endIndex: 7, paragraph: { elements: [{ startIndex: 1, endIndex: 7, textRun: { content: "Hello\n" } }] } },
        ],
      },
    };
    google(({ url }) => docsAnswer(url, plain, { tabs: [{ tabProperties: { tabId: "t.0", title: "Tab 1" } }] }) ?? json({}));
    const out = body(await call("docs_get", { document_id: "doc-2" }));
    expect(out.coverage).toEqual({
      complete: true,
      tabs: { total: 1, returned: 1, not_returned: [] },
      skipped: { tables: 0, table_of_contents: 0, links: 0, headers: 0, footers: 0, footnotes: 0 },
      truncated: false,
    });
  });

  it("a range counts only what lies in it; headers and footnotes are never read", async () => {
    google(({ url }) => docsAnswer(url, docWithEverything, twoTabs) ?? json({}));
    const out = body(await call("docs_get", { document_id: "doc-1", start_index: 1, end_index: 16 }));
    expect((out.coverage as Record<string, unknown>).skipped).toEqual({
      tables: 0,
      table_of_contents: 0,
      links: 0,
      headers: 1,
      footers: 0,
      footnotes: 1,
    });
  });

  it("index and full modes are unchanged: one call, no coverage", async () => {
    for (const mode of ["index", "full"]) {
      const sent = google(({ url }) => docsAnswer(url, docWithEverything, twoTabs) ?? json({}));
      const out = body(await call("docs_get", { document_id: "doc-1", mode }));
      expect(out).not.toHaveProperty("coverage");
      expect(sent).toHaveLength(1);
      vi.mocked(globalThis.fetch).mockRestore();
    }
  });

  it("when the tab call fails the read still answers, and says the tabs were not counted", async () => {
    google(({ url }) =>
      isTabsCall(url) ? json({ error: { code: 500, message: "backend", status: "INTERNAL" } }, 500) : json(docWithEverything)
    );
    const res = await call("docs_get", { document_id: "doc-1" });
    expect(res.isError).toBeFalsy();
    const cov = body(res).coverage as Record<string, unknown>;
    expect(cov.complete).toBe(false);
    expect(cov).not.toHaveProperty("tabs");
    expect(String(cov.unavailable)).toMatch(/^The tab list could not be read/);
  });
});

/* A Presentation as presentations.get returns it, with no fields mask: each
 * slide's notes page is in slideProperties.notesPage. */
const notesPage = (id: string, text?: string) => ({
  objectId: `${id}-notes`,
  pageType: "NOTES",
  notesProperties: { speakerNotesObjectId: `${id}-speaker` },
  pageElements: [
    { objectId: `${id}-thumb`, image: { contentUrl: "https://example.com/thumb" } },
    {
      objectId: `${id}-speaker`,
      shape: {
        shapeType: "TEXT_BOX",
        placeholder: { type: "BODY", index: 1 },
        ...(text ? { text: { textElements: [{ paragraphMarker: {} }, { textRun: { content: text } }] } } : {}),
      },
    },
  ],
});
const deck = {
  presentationId: "deck-1",
  title: "Deck",
  slides: [
    {
      objectId: "s1",
      pageType: "SLIDE",
      pageElements: [
        {
          objectId: "s1-title",
          shape: { shapeType: "TEXT_BOX", placeholder: { type: "TITLE" }, text: { textElements: [{ textRun: { content: "Plan\n" } }] } },
        },
        { objectId: "s1-table", table: { rows: 2, columns: 2, tableRows: [] } },
        {
          objectId: "s1-group",
          elementGroup: {
            children: [
              { objectId: "g1", shape: { shapeType: "RECTANGLE" } },
              { objectId: "g2", shape: { shapeType: "TEXT_BOX", text: { textElements: [{ textRun: { content: "in group\n" } }] } } },
            ],
          },
        },
        { objectId: "s1-image", image: { contentUrl: "https://example.com/img", sourceUrl: "" } },
        { objectId: "s1-chart", sheetsChart: { spreadsheetId: "sp-1", chartId: 7, contentUrl: "https://example.com/chart" } },
      ],
      slideProperties: { layoutObjectId: "l1", masterObjectId: "m1", notesPage: notesPage("s1", "Speaker notes text\n") },
    },
    {
      objectId: "s2",
      pageType: "SLIDE",
      pageElements: [],
      slideProperties: { layoutObjectId: "l1", masterObjectId: "m1", notesPage: notesPage("s2") },
    },
  ],
};
/* GWS step 2 returns the table, the group's text, and the notes, so they
 * count 0; the picture and the chart are still left out and counted as
 * before, and videos and what is left out inside a returned group are
 * counted beside them (readers/deck.test.ts holds the rest). */
const DECK_COVERAGE = {
  complete: false,
  skipped: { tables: 0, groups: 0, images: 1, charts: 1, notes: 0, videos: 0, images_in_groups: 0, charts_in_groups: 0, videos_in_groups: 0 },
  truncated: false,
};

describe("slides_get and drive_read_file on Slides report what the read skipped", () => {
  it("a deck with a table, a group, an image, a chart, and notes", async () => {
    const sent = google(() => json(deck));
    const res = await call("slides_get", { presentation_id: "deck-1" });
    expect(res.isError).toBeFalsy();
    const out = body(res);
    expect(out.coverage).toEqual(DECK_COVERAGE);
    expect(Object.keys(out)).toEqual(["presentationId", "title", "slides", "coverage"]);
    // Notes are returned now (GWS step 2), without their last newline.
    expect((out.slides as Array<{ notes?: string }>)[0].notes).toBe("Speaker notes text");
    // Still one call, with no fields mask: the notes page comes with it.
    expect(sent).toHaveLength(1);
    expect(sent[0].url.searchParams.has("fields")).toBe(false);
  });

  it("drive_read_file on the same deck reports the same block", async () => {
    google(({ url }) => (url.hostname === "slides.googleapis.com" ? json(deck) : json({ name: "Deck", mimeType: GOOGLE_SLIDES })));
    const out = body(await call("drive_read_file", { file_id: "deck-1" }));
    expect(out.coverage).toEqual(DECK_COVERAGE);
  });

  it("a deck of text boxes and empty notes is complete", async () => {
    const plain = { presentationId: "d", title: "t", slides: [deck.slides[1]] };
    google(() => json(plain));
    const out = body(await call("slides_get", { presentation_id: "d" }));
    expect(out.coverage).toEqual({
      complete: true,
      skipped: { tables: 0, groups: 0, images: 0, charts: 0, notes: 0, videos: 0, images_in_groups: 0, charts_in_groups: 0, videos_in_groups: 0 },
      truncated: false,
    });
  });
});

describe("truncated comes from the size cap", () => {
  it("a cut answer carries the block in a part of its own, marked truncated and not complete", () => {
    const res = coveredResponse({ text: "x".repeat(950_000) }, { skipped: { tables: 0 } });
    expect(res.content).toHaveLength(2);
    expect(res.content[0].text).toContain("[truncated");
    expect(JSON.parse(res.content[1].text)).toEqual({
      coverage: { complete: false, skipped: { tables: 0 }, truncated: true },
    });
  });

  it("an answer under the cap is one JSON part with truncated false", () => {
    const res = coveredResponse({ text: "short" }, {});
    expect(res.content).toHaveLength(1);
    expect(JSON.parse(res.content[0].text)).toEqual({ text: "short", coverage: { complete: true, truncated: false } });
  });

  it("through the tool: a plain-text file over the cap says it was cut", async () => {
    google(({ url }) =>
      url.searchParams.get("alt") === "media" ? new Response("y".repeat(950_000)) : json({ name: "big.txt", mimeType: "text/plain" })
    );
    const res = await call("drive_read_file", { file_id: "txt-1" });
    expect(res.isError).toBeFalsy();
    expect(JSON.parse(res.content[res.content.length - 1].text).coverage).toEqual({ complete: false, truncated: true });
  });
});
