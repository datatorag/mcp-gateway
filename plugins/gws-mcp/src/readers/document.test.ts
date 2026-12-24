import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../create-server.js";
import { GwsClient } from "../gws-client.js";
import { retryClock } from "../google-api/rate-limit-retry.js";
import { MAX_RESPONSE_BYTES } from "../google-api/direct-transport.js";
import { ANSWER_BUDGET } from "../tools/response.js";
import { masked } from "./field-mask.test-helper.js";

/* GWS step 2, PR 1: the document reader returns the content the text read
 * used to leave out (tables as rows, link targets, headers, footers, and
 * footnotes), reads one tab by name or every tab, and stops a long answer at
 * a paragraph or a whole table row with the exact arguments of the next call.
 *
 * Driven through the MCP server the way the gateway calls it, against a
 * stubbed fetch answering with the shapes the Docs API reference documents:
 * Document (legacy first-tab fields), Tab (`tabs[].documentTab`, `childTabs`),
 * Table (`table.tableRows[].tableCells[].content[]`), FootnoteReference,
 * `headers`, `footers`, and `footnotes` keyed by id. The stub routes on the
 * request, never on call order, and answers only what the request's `fields`
 * mask names, as Google does. */

const TOKEN = "fixture-bearer-not-a-real-token";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const GOOGLE_DOC = "application/vnd.google-apps.document";
const GOOGLE_SLIDES = "application/vnd.google-apps.presentation";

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

/* ---------- fixtures, in the API's own shapes ---------- */

const para = (start: number, ...runs: Array<string | Record<string, unknown>>) => {
  let at = start;
  const elements = runs.map((r) => {
    const el = typeof r === "string" ? { textRun: { content: r, textStyle: {} } } : r;
    const len = typeof r === "string" ? r.length : ((r as { len?: number }).len ?? 1);
    const out = { startIndex: at, endIndex: at + len, ...el };
    delete (out as { len?: number }).len;
    at += len;
    return out;
  });
  return { startIndex: start, endIndex: at, paragraph: { elements } };
};
const cell = (text: string) => ({ content: [{ paragraph: { elements: [{ textRun: { content: `${text}\n` } }] } }] });

/** The body of the first tab: a heading, a paragraph with a link and a
 * footnote reference, a 2x2 table with one empty cell, and a closing empty
 * paragraph. */
const firstTabBody = {
  content: [
    { endIndex: 1, sectionBreak: { sectionStyle: {} } },
    para(1, "Budget heading\n"),
    para(
      16,
      "See the ",
      { textRun: { content: "pricing page", textStyle: { underline: true, link: { url: "https://example.com/pricing" } } }, len: 12 },
      { footnoteReference: { footnoteId: "kix.fn1", footnoteNumber: "1" }, len: 1 },
      " for details\n"
    ),
    {
      startIndex: 50,
      endIndex: 70,
      table: {
        rows: 2,
        columns: 2,
        tableRows: [
          { startIndex: 51, endIndex: 61, tableCells: [cell("Budget"), cell("budget-42000")] },
          { startIndex: 61, endIndex: 70, tableCells: [cell("Deadline"), cell("")] },
        ],
      },
    },
    para(70, "\n"),
  ],
};
const segment = (text: string) => ({ content: [{ startIndex: 0, endIndex: text.length, paragraph: { elements: [{ textRun: { content: text } }] } }] });
const firstTabParts = {
  body: firstTabBody,
  headers: { "kix.h1": { headerId: "kix.h1", ...segment("Header text\n") } },
  footers: { "kix.f1": { footerId: "kix.f1", ...segment("Footer text\n") } },
  footnotes: { "kix.fn1": { footnoteId: "kix.fn1", ...segment(" A note\n") } },
  documentStyle: { defaultHeaderId: "kix.h1", defaultFooterId: "kix.f1" },
};

/** documents.get without includeTabsContent: the first tab, on the Document. */
const legacyDoc = { documentId: "doc-1", title: "Budget", ...firstTabParts };

const FIRST_TAB_TEXT =
  "Budget heading\n" +
  "See the pricing page (https://example.com/pricing)[^1] for details\n" +
  "| Budget | budget-42000 |\n" +
  "| Deadline |  |\n" +
  "\n" +
  "=== Header ===\nHeader text\n" +
  "=== Footer ===\nFooter text\n" +
  "=== Footnotes ===\n[^1]: A note\n";

const secondTab = {
  tabProperties: { tabId: "t.abc", title: "Notes", index: 1 },
  documentTab: { body: { content: [{ endIndex: 1, sectionBreak: {} }, para(1, "Second tab text\n")] } },
};
/** documents.get with includeTabsContent and no mask: every tab's content. */
const tabbedDoc = {
  documentId: "doc-1",
  title: "Budget",
  tabs: [{ tabProperties: { tabId: "t.0", title: "Tab 1", index: 0 }, documentTab: firstTabParts }, secondTab],
};
/** The tab-tree call's answer: properties only. */
const tree = (doc: { tabs: Array<{ tabProperties: unknown }> }) => ({ tabs: doc.tabs.map((t) => ({ tabProperties: t.tabProperties })) });

const isTreeCall = (url: URL) => (url.searchParams.get("fields") ?? "").startsWith("tabs(");
const isTabsContentCall = (url: URL) => url.searchParams.get("includeTabsContent") === "true" && !isTreeCall(url);

function docs(legacy: unknown, tabbed: { tabs: Array<{ tabProperties: unknown }> }, file?: unknown) {
  return google(({ url }) => {
    if (url.hostname !== "docs.googleapis.com") return json(file ?? { name: "Budget", mimeType: GOOGLE_DOC });
    if (isTreeCall(url)) return json(tree(tabbed));
    return json(masked(url, isTabsContentCall(url) ? tabbed : legacy));
  });
}

const ONE_TAB = { documentId: "doc-1", title: "Budget", tabs: [tabbedDoc.tabs[0]] };

/* ---------- the fuller text ---------- */

describe("text mode returns tables, link targets, headers, footers, and footnotes", () => {
  it("renders them in place and in marked sections, and says complete", async () => {
    docs(legacyDoc, ONE_TAB);
    const res = await call("docs_get", { document_id: "doc-1" });
    expect(res.isError).toBeFalsy();
    const out = body(res);
    expect(out.text).toBe(FIRST_TAB_TEXT);
    expect(out.coverage).toEqual({
      complete: true,
      tabs: { total: 1, returned: 1, not_returned: [] },
      skipped: { tables: 0, table_of_contents: 0, links: 0, headers: 0, footers: 0, footnotes: 0 },
      truncated: false,
    });
  });

  it("keeps an empty cell as an empty column", async () => {
    docs(legacyDoc, ONE_TAB);
    expect(String(body(await call("docs_get", { document_id: "doc-1" })).text)).toContain("| Deadline |  |\n");
  });

  it("names a first-page header and an internal link by what they are", async () => {
    const doc = {
      ...legacyDoc,
      body: {
        content: [
          para(1, { textRun: { content: "jump", textStyle: { link: { headingId: "h.abc" } } }, len: 4 }, " here\n"),
        ],
      },
      documentStyle: { firstPageHeaderId: "kix.h1", useFirstPageHeaderFooter: true },
      footers: undefined,
      footnotes: undefined,
    };
    docs(doc, ONE_TAB);
    const text = String(body(await call("docs_get", { document_id: "doc-1" })).text);
    expect(text).toBe("jump (#heading=h.abc) here\n=== Header (first page) ===\nHeader text\n");
  });

  it("a table of contents is still left out and counted", async () => {
    const doc = {
      ...legacyDoc,
      body: { content: [para(1, "Intro\n"), { startIndex: 7, endIndex: 20, tableOfContents: { content: [para(8, "Budget heading\n")] } }] },
    };
    docs(doc, ONE_TAB);
    const cov = body(await call("docs_get", { document_id: "doc-1" })).coverage as Record<string, unknown>;
    expect(cov.complete).toBe(false);
    expect((cov.skipped as Record<string, number>).table_of_contents).toBe(1);
  });
});

describe("drive_read_file on a Doc goes through the same reader", () => {
  it("content equals docs_get's text, and the coverage blocks are equal", async () => {
    docs(legacyDoc, tabbedDoc);
    const viaDocs = body(await call("docs_get", { document_id: "doc-1" }));
    vi.restoreAllMocks();
    docs(legacyDoc, tabbedDoc);
    const viaDrive = body(await call("drive_read_file", { file_id: "doc-1" }));
    expect(viaDrive.content).toBe(viaDocs.text);
    expect(viaDrive.coverage).toEqual(viaDocs.coverage);
  });

  it("takes tab and start_index the same way", async () => {
    docs(legacyDoc, tabbedDoc);
    const viaDocs = body(await call("docs_get", { document_id: "doc-1", tab: "Notes" }));
    vi.restoreAllMocks();
    docs(legacyDoc, tabbedDoc);
    const viaDrive = body(await call("drive_read_file", { file_id: "doc-1", tab: "Notes" }));
    expect(viaDrive.content).toBe("Second tab text\n");
    expect(viaDrive.content).toBe(viaDocs.text);
  });

  it("a Word file reads through its converted copy, and a missing tab is refused as the caller's, not as a failed conversion", async () => {
    const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    const answer = (tab: string) => {
      google(({ method, url }) => {
        if (url.hostname === "docs.googleapis.com") return json(masked(url, isTabsContentCall(url) || isTreeCall(url) ? tabbedDoc : legacyDoc));
        if (method === "POST" && url.pathname.endsWith("/copy")) return json({ id: "tmp-1", mimeType: GOOGLE_DOC });
        if (method === "DELETE") return new Response(null, { status: 204 });
        return json({ name: "Budget.docx", mimeType: DOCX });
      });
      return call("drive_read_file", { file_id: "docx-1", tab });
    };
    expect(body(await answer("Notes")).content).toBe("Second tab text\n");
    vi.restoreAllMocks();
    const res = await answer("Missing");
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain('no tab "Missing"');
    expect(res.content[0].text).not.toContain("could not convert");
  });

  it("refuses tab on a file that is not a document", async () => {
    google(() => json({ name: "Deck", mimeType: GOOGLE_SLIDES }));
    const res = await call("drive_read_file", { file_id: "deck-1", tab: "Notes" });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("tab and start_index apply to a Google Doc or Word file");
  });
});

/* ---------- tabs ---------- */

describe("tabs", () => {
  it("the default read is the top tab, and coverage names the others", async () => {
    const sent = docs(legacyDoc, tabbedDoc);
    const out = body(await call("docs_get", { document_id: "doc-1" }));
    expect(out.text).toBe(FIRST_TAB_TEXT);
    expect(out).not.toHaveProperty("tabs");
    expect(out.coverage).toMatchObject({ complete: false, tabs: { total: 2, returned: 1, not_returned: ["Notes"] } });
    // Two calls, as before: the first tab's content, and the tab tree.
    expect(sent).toHaveLength(2);
    expect(sent.some((s) => isTabsContentCall(s.url))).toBe(false);
  });

  it("tab by title reads that tab, in one call with every tab's content", async () => {
    const sent = docs(legacyDoc, tabbedDoc);
    const out = body(await call("docs_get", { document_id: "doc-1", tab: "Notes" }));
    expect(out.text).toBe("Second tab text\n");
    expect(out.coverage).toEqual({
      complete: false,
      tabs: { total: 2, returned: 1, not_returned: ["Tab 1"] },
      skipped: { tables: 0, table_of_contents: 0, links: 0, headers: 0, footers: 0, footnotes: 0 },
      truncated: false,
    });
    expect(sent).toHaveLength(1);
    expect(isTabsContentCall(sent[0].url)).toBe(true);
  });

  it("tab by id reads the same tab", async () => {
    docs(legacyDoc, tabbedDoc);
    expect(body(await call("docs_get", { document_id: "doc-1", tab: "t.abc" })).text).toBe("Second tab text\n");
  });

  it("a child tab is found by its title", async () => {
    const nested = {
      ...tabbedDoc,
      tabs: [{ ...tabbedDoc.tabs[0], childTabs: [{ ...secondTab, tabProperties: { tabId: "t.kid", title: "Child" } }] }],
    };
    docs(legacyDoc, nested);
    expect(body(await call("docs_get", { document_id: "doc-1", tab: "Child" })).text).toBe("Second tab text\n");
  });

  it('tab "all" returns every tab in tabs, title and id beside each text', async () => {
    docs(legacyDoc, tabbedDoc);
    const out = body(await call("docs_get", { document_id: "doc-1", tab: "all" }));
    expect(out).not.toHaveProperty("text");
    expect(out.tabs).toEqual([
      { title: "Tab 1", id: "t.0", text: FIRST_TAB_TEXT },
      { title: "Notes", id: "t.abc", text: "Second tab text\n" },
    ]);
    expect(out.coverage).toEqual({
      complete: true,
      tabs: { total: 2, returned: 2, not_returned: [] },
      skipped: { tables: 0, table_of_contents: 0, links: 0, headers: 0, footers: 0, footnotes: 0 },
      truncated: false,
    });
  });

  it("a tab the document does not have is refused with the tabs it has", async () => {
    docs(legacyDoc, tabbedDoc);
    const res = await call("docs_get", { document_id: "doc-1", tab: "Missing" });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain('no tab "Missing"');
    expect(res.content[0].text).toContain('"Notes" (t.abc)');
  });

  it("tab with mode index or full, and a range with tab all, are refused before any call", async () => {
    const sent = docs(legacyDoc, tabbedDoc);
    for (const args of [
      { tab: "Notes", mode: "index" },
      { tab: "Notes", mode: "full" },
      { tab: "all", start_index: 1 },
    ]) {
      const res = await call("docs_get", { document_id: "doc-1", ...args });
      expect(res.isError, JSON.stringify(args)).toBe(true);
    }
    expect(sent).toHaveLength(0);
  });
});

/* ---------- the answer budget ---------- */

/** A body far past the budget: 990 paragraphs of 100 characters, a 30-row
 * table across the budget line, then 600 more paragraphs. */
function longBody() {
  const content: unknown[] = [{ endIndex: 1, sectionBreak: {} }];
  const expected: string[] = [];
  let at = 1;
  const line = (n: number) => `line ${String(n).padStart(5, "0")} `.padEnd(99, "x") + "\n";
  for (let n = 0; n < 990; n++) {
    const text = line(n);
    content.push(para(at, text));
    expected.push(text);
    at += text.length;
  }
  const rows = [];
  const tableStart = at;
  at += 1;
  for (let r = 0; r < 30; r++) {
    const a = `row ${String(r).padStart(2, "0")} a`.padEnd(40, "a");
    const b = `row ${String(r).padStart(2, "0")} b`.padEnd(40, "b");
    rows.push({ startIndex: at, endIndex: at + 84, tableCells: [cell(a), cell(b)] });
    expected.push(`| ${a} | ${b} |\n`);
    at += 84;
  }
  content.push({ startIndex: tableStart, endIndex: at, table: { rows: 30, columns: 2, tableRows: rows } });
  for (let n = 990; n < 1590; n++) {
    const text = line(n);
    content.push(para(at, text));
    expected.push(text);
    at += text.length;
  }
  return { body: { content }, expected: expected.join(""), rows };
}

const oneTab = (b: unknown) => ({ documentId: "doc-1", title: "Long", tabs: [{ tabProperties: { tabId: "t.0", title: "Tab 1" }, documentTab: { body: b } }] });

describe("a default read is never cut by the answer budget", () => {
  it("a tab longer than the budget comes back whole, as today", async () => {
    const { body: long, expected } = longBody();
    expect(expected.length).toBeGreaterThan(ANSWER_BUDGET);
    docs({ documentId: "doc-1", title: "Long", body: long }, oneTab(long));
    const out = body(await call("docs_get", { document_id: "doc-1" }));
    expect(out.text).toBe(expected);
    expect(out.coverage).toMatchObject({ complete: true, truncated: false });
    expect(out.coverage).not.toHaveProperty("next");
  });

  it("a named tab and a range that fit the cap come back whole too", async () => {
    const { body: long, expected } = longBody();
    docs({ documentId: "doc-1", title: "Long", body: long }, oneTab(long));
    expect(body(await call("docs_get", { document_id: "doc-1", tab: "Tab 1" })).text).toBe(expected);
    expect(body(await call("docs_get", { document_id: "doc-1", start_index: 1 })).text).toBe(expected);
  });
});

describe('tab "all" stops at a boundary within the budget and says how to continue', () => {
  it("stops at a whole row, with next, and the next call continues with no gap or overlap", async () => {
    const { body: long, expected, rows } = longBody();
    docs({}, oneTab(long));

    const first = body(await call("docs_get", { document_id: "doc-1", tab: "all" }));
    const text1 = (first.tabs as Array<{ text: string }>)[0].text;
    const cov1 = first.coverage as { complete: boolean; truncated: boolean; next?: Record<string, unknown> };
    expect(text1.length).toBeLessThanOrEqual(ANSWER_BUDGET);
    expect(cov1.complete).toBe(false);
    expect(cov1.truncated).toBe(false);
    // The boundary falls in the table: the answer ends on a whole row.
    expect(text1.endsWith(" |\n")).toBe(true);
    const nextRow = rows.find((r) => r.startIndex === cov1.next?.start_index);
    expect(nextRow, "next starts at a row").toBeDefined();
    expect(cov1.next).toEqual({ tab: "t.0", start_index: nextRow!.startIndex });

    const second = body(await call("docs_get", { document_id: "doc-1", ...cov1.next }));
    expect((second.coverage as { next?: unknown }).next).toBeUndefined();
    expect(text1 + String(second.text)).toBe(expected);
  });

  it("stops at a paragraph when no table is near the line", async () => {
    const content: unknown[] = [];
    let at = 1;
    for (let n = 0; n < 1500; n++) {
      const t = `${n} `.padEnd(99, "p") + "\n";
      content.push(para(at, t));
      at += t.length;
    }
    docs({}, oneTab({ content }));
    const out = body(await call("docs_get", { document_id: "d", tab: "all" }));
    expect((out.tabs as Array<{ text: string }>)[0].text.length).toBe(ANSWER_BUDGET);
    expect((out.coverage as { next?: unknown }).next).toEqual({ tab: "t.0", start_index: 1 + ANSWER_BUDGET });
  });

  it("stops inside the second tab and next names that tab", async () => {
    const tabBody = (prefix: string) => {
      const content: unknown[] = [];
      let at = 1;
      for (let n = 0; n < 600; n++) {
        const t = `${prefix}${n} `.padEnd(99, "q") + "\n";
        content.push(para(at, t));
        at += t.length;
      }
      return { content };
    };
    const tabbed = {
      documentId: "d",
      title: "t",
      tabs: [
        { tabProperties: { tabId: "t.0", title: "One" }, documentTab: { body: tabBody("a") } },
        { tabProperties: { tabId: "t.1", title: "Two" }, documentTab: { body: tabBody("b") } },
        { tabProperties: { tabId: "t.2", title: "Three" }, documentTab: { body: tabBody("c") } },
      ],
    };
    docs({}, tabbed);
    const out = body(await call("docs_get", { document_id: "d", tab: "all" }));
    const tabs = out.tabs as Array<{ id: string; text: string }>;
    expect(tabs.map((t) => t.id)).toEqual(["t.0", "t.1"]);
    expect(tabs[0].text.length).toBe(60_000);
    expect(tabs[0].text.length + tabs[1].text.length).toBe(ANSWER_BUDGET);
    expect(out.coverage).toMatchObject({
      complete: false,
      tabs: { total: 3, returned: 2, not_returned: ["Three"] },
      next: { tab: "t.1", start_index: 1 + 40_000 },
    });
  });

  it("a tab whose first paragraph does not fit is named by next and not returned", async () => {
    const big = (prefix: string, n: number) => ({ content: [para(1, prefix.padEnd(n - 1, "z") + "\n")] });
    const tabbed = {
      documentId: "d",
      title: "t",
      tabs: [
        { tabProperties: { tabId: "t.0", title: "One" }, documentTab: { body: big("a", 70_000) } },
        { tabProperties: { tabId: "t.1", title: "Two" }, documentTab: { body: big("b", 70_000) } },
      ],
    };
    docs({}, tabbed);
    const out = body(await call("docs_get", { document_id: "d", tab: "all" }));
    expect((out.tabs as unknown[]).length).toBe(1);
    expect(out.coverage).toMatchObject({ tabs: { total: 2, returned: 1, not_returned: ["Two"] }, next: { tab: "t.1" } });
  });

  it("the sections follow on the next call when the body fills the budget", async () => {
    const content: unknown[] = [];
    let at = 1;
    for (let n = 0; n < 1000; n++) {
      const t = `${n} `.padEnd(99, "s") + "\n";
      content.push(para(at, t));
      at += t.length;
    }
    const tab = { body: { content }, headers: firstTabParts.headers, documentStyle: firstTabParts.documentStyle };
    docs({}, { tabs: [{ tabProperties: { tabId: "t.0", title: "Tab 1" }, documentTab: tab }] } as never);
    const out = body(await call("docs_get", { document_id: "d", tab: "all" }));
    const cov = out.coverage as { next?: Record<string, unknown>; skipped: Record<string, number> };
    expect(cov.next).toEqual({ tab: "t.0", start_index: at });
    expect(cov.skipped.headers).toBe(1);
  });
});

describe("a tab past the 900 KB cap stops at a paragraph, says so, and says how to continue", () => {
  it("one JSON part, truncated true, next, and the next call continues", async () => {
    const content: unknown[] = [];
    const lines: string[] = [];
    let at = 1;
    for (let n = 0; n < 11_000; n++) {
      const t = `${n} `.padEnd(99, "k") + "\n";
      content.push(para(at, t));
      lines.push(t);
      at += t.length;
    }
    const legacy = { documentId: "d", title: "Huge", body: { content } };
    docs(legacy, oneTab({ content }));
    const res = await call("docs_get", { document_id: "d" });
    expect(res.content).toHaveLength(1);
    const out = body(res);
    // The cap holds the answer without its coverage block, as it always has.
    const { coverage: _block, ...answer } = out;
    expect(JSON.stringify(answer).length).toBeLessThanOrEqual(900_000);
    const cov = out.coverage as { complete: boolean; truncated: boolean; next?: Record<string, unknown> };
    expect(cov).toMatchObject({ complete: false, truncated: true });
    expect(String(out.text).endsWith("\n")).toBe(true);
    // At least what the old cut returned, less only the room the block takes.
    expect(String(out.text).length).toBeGreaterThan(880_000);
    const rest = body(await call("docs_get", { document_id: "d", ...cov.next }));
    expect(String(out.text) + String(rest.text)).toBe(lines.join(""));
  });
});

describe("a range read says it is part of the tab", () => {
  it("skipped keeps its old meaning (inside the range); what lies outside is counted under range.outside", async () => {
    docs(legacyDoc, ONE_TAB);
    const out = body(await call("docs_get", { document_id: "doc-1", start_index: 16, end_index: 50 }));
    expect(out.text).toBe("See the pricing page (https://example.com/pricing)[^1] for details\n");
    expect(out.coverage).toEqual({
      complete: false,
      tabs: { total: 1, returned: 1, not_returned: [] },
      range: { start_index: 16, end_index: 50, total_end_index: 71, outside: { tables: 1, table_of_contents: 0, links: 0 } },
      skipped: { tables: 0, table_of_contents: 0, links: 0, headers: 1, footers: 1, footnotes: 1 },
      truncated: false,
    });
  });

  it("summing skipped over pages that cover the tab counts each thing once", async () => {
    docs(legacyDoc, ONE_TAB);
    const pages = [
      { start_index: 1, end_index: 30 },
      { start_index: 30, end_index: 55 },
      { start_index: 55 },
    ];
    const sum: Record<string, number> = {};
    for (const p of pages) {
      const cov = body(await call("docs_get", { document_id: "doc-1", ...p })).coverage as { skipped: Record<string, number> };
      for (const k of ["tables", "table_of_contents", "links"]) sum[k] = (sum[k] ?? 0) + cov.skipped[k];
    }
    // The table and the link are each returned in exactly one page, so
    // nothing is left out across the three.
    expect(sum).toEqual({ tables: 0, table_of_contents: 0, links: 0 });
  });
});

/* ---------- paging never returns a row or a link target twice ---------- */

describe("pages joined by nextStartIndex repeat nothing and drop nothing", () => {
  const pagesOf = async (cuts: number[]) => {
    let text = "";
    let at = 1;
    for (const end of [...cuts, undefined]) {
      const out = body(await call("docs_get", { document_id: "doc-1", start_index: at, ...(end ? { end_index: end } : {}) }));
      text += String(out.text);
      if (end) expect(out.nextStartIndex).toBe(end);
      at = end ?? at;
    }
    return text;
  };

  it("a split inside a table row returns the row once, in the page where it starts", async () => {
    docs(legacyDoc, ONE_TAB);
    // Row 1 is [51, 61) and row 2 [61, 70): cut inside each.
    const joined = await pagesOf([55, 65]);
    expect(joined).toBe(FIRST_TAB_TEXT);
    expect(joined.split("| Budget | budget-42000 |").length).toBe(2);
  });

  it("a split inside a link returns its target once, in the page holding the link's end", async () => {
    docs(legacyDoc, ONE_TAB);
    // The link's words are [24, 36): cut inside them.
    const joined = await pagesOf([30]);
    expect(joined).toBe(FIRST_TAB_TEXT);
    expect(joined.split("(https://example.com/pricing)").length).toBe(2);
  });
});

/* ---------- a call that fit before still returns every paragraph ---------- */

const MAX = 900_000;
/** The old answer's envelope: origin/main wrote docs_get as indented JSON, and
 * its text read fit when that JSON was at most 900,000 characters. */
const oldEnvelope = (doc: { documentId: string; title: string }) =>
  JSON.stringify({ documentId: doc.documentId, title: doc.title, text: "" }, null, 2).length - 2;
/** drive_read_file's old envelope, larger: its keys are fileId, name,
 * mimeType, and content, and the content is the text. */
const oldDriveEnvelope = (file: { fileId: string; name: string }) =>
  JSON.stringify({ fileId: file.fileId, name: file.name, mimeType: GOOGLE_DOC, content: "" }, null, 2).length - 2;
const jsonLength = (text: string) => JSON.stringify(text).length;

/** Paragraphs of 9,999 characters and a newline, numbered, then one sized so
 * the old indented answer is exactly 900,000 characters. */
function paragraphsToCap(envelope: number, startAt = 1) {
  const content: unknown[] = [];
  const texts: string[] = [];
  let at = startAt;
  let room = MAX - envelope - 2;
  for (let n = 0; room > 0; n++) {
    const size = Math.min(10_001, room) - 1;
    const t = `p${n} `.padEnd(size - 1, "w") + "\n";
    content.push(para(at, t));
    texts.push(t);
    at += t.length;
    room -= jsonLength(t) - 2;
  }
  return { body: { content }, text: texts.join("") };
}

describe("a read that fit the old cap returns every paragraph in its first answer", () => {
  it("a paragraph-only doc whose old answer was exactly 900,000 characters comes back whole and complete", async () => {
    const doc = { documentId: "d", title: "t" };
    const { body: b, text } = paragraphsToCap(oldEnvelope(doc));
    expect(oldEnvelope(doc) + jsonLength(text)).toBe(MAX);
    expect(text.length).toBeGreaterThan(897_000);
    docs({ ...doc, body: b }, oneTab(b));
    const res = await call("docs_get", { document_id: "d" });
    expect(res.content).toHaveLength(1);
    const out = body(res);
    expect(out.text).toBe(text);
    expect(out.coverage).toMatchObject({ complete: true, truncated: false });
  });

  it("the same through drive_read_file, sized to its own old envelope", async () => {
    const file = { fileId: "d", name: "t" };
    const { body: b, text } = paragraphsToCap(oldDriveEnvelope(file));
    expect(oldDriveEnvelope(file) + jsonLength(text)).toBe(MAX);
    docs({ documentId: "d", title: "t", body: b }, oneTab(b), { name: "t", mimeType: GOOGLE_DOC });
    const res = await call("drive_read_file", { file_id: "d" });
    expect(res.content).toHaveLength(1);
    const out = body(res);
    expect(out.content).toBe(text);
    expect(out.coverage).toMatchObject({ complete: true, truncated: false });
  });

  it("when the first paragraph's link target alone does not fit beside the old text, next reads that paragraph and never the same thing twice", async () => {
    const doc = { documentId: "d", title: "t" };
    const url = `https://example.com/${"u".repeat(5_000)}`;
    const first = "Linked words here\n";
    // The rest of the paragraphs start after the first and fill the old cap.
    const { body: rest, text: restText } = paragraphsToCap(oldEnvelope(doc) + jsonLength(first) - 2, 1 + first.length);
    const content = [para(1, { textRun: { content: "Linked words", textStyle: { link: { url } } }, len: 12 }, " here\n"), ...rest.content];
    docs({ ...doc, body: { content } }, oneTab({ content }));
    const out = body(await call("docs_get", { document_id: "d" }));
    // Every paragraph, as the old read returned it.
    expect(out.text).toBe(first + restText);
    const cov = out.coverage as { next?: Record<string, unknown>; paragraphs_only_from?: number; truncated?: boolean };
    expect(cov.paragraphs_only_from).toBe(1);
    expect(cov.truncated).toBe(false);
    expect(cov.next).toEqual({ tab: "t.0", start_index: 1, end_index: 1 + first.length });
    const again = body(await call("docs_get", { document_id: "d", ...cov.next }));
    expect(again.text).toBe(`Linked words (${url}) here\n`);
  });

  it("800,000 characters of paragraphs and 150,000 of table rows: every paragraph, as much table as fits, and next", async () => {
    const content: unknown[] = [];
    const paras: string[] = [];
    let at = 1;
    const addParas = (from: number, count: number) => {
      for (let n = from; n < from + count; n++) {
        const t = `para ${n} `.padEnd(9_999, "v") + "\n";
        content.push(para(at, t));
        paras.push(t);
        at += t.length;
      }
    };
    addParas(0, 40);
    const rows = [];
    const tableStart = at;
    at += 1;
    for (let r = 0; r < 150; r++) {
      rows.push({ startIndex: at, endIndex: at + 1_000, tableCells: [cell(`row ${r} `.padEnd(493, "r")), cell("".padEnd(493, "c"))] });
      at += 1_000;
    }
    content.push({ startIndex: tableStart, endIndex: at, table: { rows: 150, columns: 2, tableRows: rows } });
    addParas(40, 40);
    const doc = { documentId: "d", title: "t", body: { content } };
    // The old answer: the paragraphs alone, and they fit.
    expect(oldEnvelope(doc) + jsonLength(paras.join(""))).toBeLessThan(MAX);
    docs(doc, oneTab(doc.body));

    const res = await call("docs_get", { document_id: "d" });
    expect(res.content).toHaveLength(1);
    const out = body(res);
    const text = String(out.text);
    // Take the table rows out and what is left is the old text, exactly.
    const withoutRows = text.split("\n").filter((l) => !l.startsWith("| ")).join("\n");
    expect(withoutRows).toBe(paras.join(""));
    expect(text).toContain("| row 0 ");
    const cov = out.coverage as { complete: boolean; truncated: boolean; next?: { start_index: number }; paragraphs_only_from?: number; skipped: Record<string, number> };
    // Every paragraph the old read returned is here, so the answer is not
    // truncated, as main said; complete, paragraphs_only_from, and next
    // carry what was left out.
    expect(cov).toMatchObject({ complete: false, truncated: false });
    expect(cov.skipped.tables).toBe(1);
    expect(cov.next?.start_index).toBeGreaterThan(rows[0].startIndex);
    expect(cov.paragraphs_only_from).toBe(cov.next?.start_index);
    // The next call returns the rows left out, from the row where this stopped.
    const rest = body(await call("docs_get", { document_id: "d", ...cov.next }));
    const stoppedRow = rows.findIndex((r) => r.startIndex === cov.next?.start_index);
    expect(String(rest.text).startsWith(`| row ${stoppedRow} `)).toBe(true);
  });
});

/* ---------- the cap is held against the answer as it is really sent ---------- */

describe("a ranged read that stops at the cap stays under it with the slice fields it really carries", () => {
  it("text that fills the cap for the unclipped slice still fits once nextStartIndex and clipped true are added", async () => {
    // A doc over the old cap: paragraphs, then one more than fits. The
    // paragraphs fill the answer to exactly 900,000 characters as measured
    // with the slice an unclipped read carries; the stop adds nextStartIndex.
    const doc = { documentId: "d", title: "t" };
    const tail = `tail `.padEnd(49_999, "z") + "\n";
    // totalEndIndex has six digits for a body this size, so its length in
    // the envelope is fixed before the sizes are chosen.
    const envelopeFor = (total: number) =>
      JSON.stringify({ documentId: "d", title: "t", text: "", totalEndIndex: total, clipped: false }).length;
    let room = MAX - envelopeFor(999_999);
    const content: unknown[] = [];
    const texts: string[] = [];
    let at = 1;
    for (let n = 0; room > 0; n++) {
      const size = Math.min(10_001, room) - 1;
      const t = `m${n} `.padEnd(size - 1, "m") + "\n";
      content.push(para(at, t));
      texts.push(t);
      at += t.length;
      room -= jsonLength(t) - 2;
    }
    content.push(para(at, tail));
    texts.push(tail);
    const total = at + tail.length;
    expect(String(total).length).toBe(6);
    docs({ ...doc, body: { content } }, oneTab({ content }));

    const res = await call("docs_get", { document_id: "d", start_index: 1 });
    expect(res.content).toHaveLength(1);
    const out = body(res);
    const { coverage: _block, ...answer } = out;
    expect(JSON.stringify(answer).length).toBeLessThanOrEqual(MAX);
    expect(out).toMatchObject({ clipped: true });
    const cov = out.coverage as { truncated: boolean; next?: Record<string, unknown> };
    expect(cov.truncated).toBe(true);
    const rest = body(await call("docs_get", { document_id: "d", ...cov.next }));
    expect(String(out.text) + String(rest.text)).toBe(texts.join(""));
  });
});

/* ---------- next never repeats the call it answers ---------- */

describe("a paragraph whose full form is over the cap on its own", () => {
  it("following next ends, never repeats arguments, and names the paragraph in full_form_too_large", async () => {
    const doc = { documentId: "d", title: "t" };
    const url = `https://example.com/${"u".repeat(950_000)}`;
    const p1 = "Opening paragraph\n";
    const p2words = "a link too long";
    const p3 = "Closing paragraph\n";
    const p2Start = 1 + p1.length;
    const p3Start = p2Start + p2words.length + 1;
    const content = [
      para(1, p1),
      para(p2Start, { textRun: { content: p2words, textStyle: { link: { url } } }, len: p2words.length }, "\n"),
      para(p3Start, p3),
    ];
    docs({ ...doc, body: { content } }, oneTab({ content }));

    const seen = new Set<string>();
    let args: Record<string, unknown> = {};
    const answers: Array<Record<string, unknown>> = [];
    for (let step = 0; step < 6; step++) {
      const key = JSON.stringify(args);
      expect(seen.has(key), `repeated arguments ${key}`).toBe(false);
      seen.add(key);
      const out = body(await call("docs_get", { document_id: "d", ...args }));
      answers.push(out);
      const next = (out.coverage as { next?: Record<string, unknown> }).next;
      if (!next) break;
      expect(next).not.toEqual({ tab: "t.0", ...args });
      args = next;
    }
    const last = answers[answers.length - 1];
    expect((last.coverage as { next?: unknown }).next).toBeUndefined();
    // The call that met the paragraph returned it in its old form, said
    // why, and moved on.
    const met = answers.find((a) => (a.coverage as { full_form_too_large?: unknown }).full_form_too_large);
    expect(met).toBeDefined();
    expect((met!.coverage as Record<string, unknown>).full_form_too_large).toEqual({ start_index: p2Start, end_index: p3Start });
    expect(String(met!.text).startsWith(`${p2words}\n`)).toBe(true);
    expect(met!.coverage).toMatchObject({ complete: false });
    expect(((met!.coverage as { skipped: Record<string, number> }).skipped).links).toBe(1);
    // Every paragraph's text reached the caller.
    const all = answers.map((a) => String(a.text)).join("");
    for (const t of [p1, p2words, p3]) expect(all).toContain(t);
  });
});

/* ---------- compact output ---------- */

describe("compact JSON", () => {
  const isCompact = (text: string) => text === JSON.stringify(JSON.parse(text));

  it("docs_get text mode and drive_read_file answer compact", async () => {
    docs(legacyDoc, tabbedDoc);
    expect(isCompact((await call("docs_get", { document_id: "doc-1" })).content[0].text)).toBe(true);
    vi.restoreAllMocks();
    docs(legacyDoc, tabbedDoc);
    expect(isCompact((await call("drive_read_file", { file_id: "doc-1" })).content[0].text)).toBe(true);
  });

  it("docs_get index and full modes are unchanged: pretty, one call, no coverage", async () => {
    for (const mode of ["index", "full"]) {
      const sent = docs(legacyDoc, tabbedDoc);
      const res = await call("docs_get", { document_id: "doc-1", mode });
      expect(res.content[0].text).toContain('\n  "');
      expect(body(res)).not.toHaveProperty("coverage");
      expect(sent).toHaveLength(1);
      vi.restoreAllMocks();
    }
  });

  it("index mode still returns runs with positions, not the rendered table", async () => {
    docs(legacyDoc, tabbedDoc);
    const out = body(await call("docs_get", { document_id: "doc-1", mode: "index" }));
    expect(JSON.stringify(out.content)).not.toContain("| Budget");
    expect((out.content as unknown[])[0]).toEqual({ startIndex: 1, endIndex: 16, text: "Budget heading\n" });
  });
});

/* ---------- what an existing caller sees ---------- */

describe("a docs_get call made the old way keeps the old answer shape", () => {
  it("no range: documentId, title, text as a string, and coverage, in that order, plus inlineObjects when the doc has them", async () => {
    docs({ ...legacyDoc, inlineObjects: { "kix.img": { objectId: "kix.img" } } }, tabbedDoc);
    const out = body(await call("docs_get", { document_id: "doc-1", mode: "text" }));
    expect(Object.keys(out)).toEqual(["documentId", "title", "text", "inlineObjects", "coverage"]);
    expect(typeof out.text).toBe("string");
    expect(out.documentId).toBe("doc-1");
    expect(out.inlineObjects).toEqual({ "kix.img": { objectId: "kix.img" } });
    const cov = out.coverage as Record<string, unknown>;
    for (const key of ["complete", "tabs", "skipped", "truncated"]) expect(cov).toHaveProperty(key);
    expect(Object.keys(cov.skipped as object)).toEqual(["tables", "table_of_contents", "links", "headers", "footers", "footnotes"]);
  });

  it("a range: text, totalEndIndex, clipped, and nextStartIndex as before", async () => {
    docs(legacyDoc, tabbedDoc);
    const out = body(await call("docs_get", { document_id: "doc-1", start_index: 1, end_index: 16 }));
    expect(Object.keys(out)).toEqual(["documentId", "title", "text", "totalEndIndex", "clipped", "nextStartIndex", "coverage"]);
    expect(out).toMatchObject({ text: "Budget heading\n", totalEndIndex: 71, clipped: true, nextStartIndex: 16 });
  });

  /* A paragraph-only doc (no tables, links, chips, footnotes, headers, or
   * footers): text EQUALS what origin/main returns. The two literals were
   * taken by running origin/main's docs.ts (transpiled as it was) on this
   * fixture, not written by hand. */
  const plainDoc = {
    documentId: "doc-plain",
    title: "Plain",
    body: {
      content: [
        { endIndex: 1, sectionBreak: { sectionStyle: {} } },
        { startIndex: 1, endIndex: 16, paragraph: { elements: [{ startIndex: 1, endIndex: 16, textRun: { content: "Quarterly plan\n", textStyle: {} } }] } },
        {
          startIndex: 16,
          endIndex: 52,
          paragraph: {
            elements: [
              { startIndex: 16, endIndex: 27, textRun: { content: "Bold start ", textStyle: { bold: true } } },
              { startIndex: 27, endIndex: 28, inlineObjectElement: { inlineObjectId: "kix.img1", textStyle: {} } },
              { startIndex: 28, endIndex: 52, textRun: { content: " then caf\u00e9\u000bnext line.\n", textStyle: {} } },
            ],
          },
        },
        { startIndex: 52, endIndex: 53, paragraph: { elements: [{ startIndex: 52, endIndex: 53, textRun: { content: "\n", textStyle: {} } }] } },
        { startIndex: 53, endIndex: 71, paragraph: { elements: [{ startIndex: 53, endIndex: 71, textRun: { content: "Closing paragraph\n", textStyle: {} } }] } },
      ],
    },
  };
  const plainTabs = { tabs: [{ tabProperties: { tabId: "t.0", title: "Tab 1" }, documentTab: { body: plainDoc.body } }] };

  it("byte for byte: a default read of a paragraph-only doc equals origin/main's text", async () => {
    docs(plainDoc, plainTabs);
    const out = body(await call("docs_get", { document_id: "doc-plain" }));
    expect(out.text).toBe("Quarterly plan\nBold start [image:kix.img1] then caf\u00e9\u000bnext line.\n\nClosing paragraph\n");
    expect(Object.keys(out)).toEqual(["documentId", "title", "text", "coverage"]);
  });

  it("byte for byte: a ranged read of a paragraph-only doc equals origin/main's text and slice fields", async () => {
    docs(plainDoc, plainTabs);
    const out = body(await call("docs_get", { document_id: "doc-plain", start_index: 20, end_index: 60 }));
    expect(out.text).toBe(" start [image:kix.img1] then caf\u00e9\u000bnext line.\n\nClosing");
    expect(out).toMatchObject({ totalEndIndex: 71, clipped: true, nextStartIndex: 60 });
    expect(Object.keys(out)).toEqual(["documentId", "title", "text", "totalEndIndex", "clipped", "nextStartIndex", "coverage"]);
  });
});

/* ---------- what is asked of Google ---------- */

/* Google's answer carries every element's styles, many times the size of the
 * text, and the transport refuses an answer over MAX_RESPONSE_BYTES. The
 * reader asks only for what it renders. */
describe("a text read asks Google only for what it renders", () => {
  const style = {
    bold: true,
    weightedFontFamily: { fontFamily: "Arial", weight: 400 },
    foregroundColor: { color: { rgbColor: { red: 0.1, green: 0.2, blue: 0.3 } } },
  };
  const link = (url: string) => ({ ...style, link: { url } });
  const textCell = (text: string) => ({
    tableCellStyle: { contentAlignment: "TOP" },
    content: [{ paragraph: { paragraphStyle: { direction: "LEFT_TO_RIGHT" }, elements: [{ textRun: { content: `${text}\n`, textStyle: style } }] } }],
  });
  /** Each kind of element the reader renders, once, in and out of a table. */
  const everyKind = {
    body: {
      content: [
        { endIndex: 1, sectionBreak: { sectionStyle: {} } },
        para(
          1,
          { textRun: { content: "docs", textStyle: link("https://example.com/docs") }, len: 4 },
          " by ",
          { person: { personId: "p1", personProperties: { name: "Ada", email: "ada@example.com" } } },
          { richLink: { richLinkId: "r1", richLinkProperties: { title: "Plan", uri: "https://example.com/plan", mimeType: "x/y" } } },
          { inlineObjectElement: { inlineObjectId: "kix.img", textStyle: link("https://example.com/img") } },
          { footnoteReference: { footnoteId: "kix.fn1", footnoteNumber: "1", textStyle: style } },
          "\n"
        ),
        {
          startIndex: 20,
          endIndex: 60,
          table: {
            tableStyle: {},
            tableRows: [
              {
                startIndex: 21,
                endIndex: 60,
                tableCells: [
                  {
                    content: [
                      para(
                        22,
                        { textRun: { content: "in", textStyle: link("https://example.com/in") }, len: 2 },
                        { person: { personProperties: { email: "bo@example.com" } } },
                        { richLink: { richLinkProperties: { title: "Sheet", uri: "https://example.com/sheet" } } },
                        { inlineObjectElement: { inlineObjectId: "kix.img2", textStyle: style } },
                        { footnoteReference: { footnoteId: "kix.fn2", footnoteNumber: "2" } },
                        "\n"
                      ),
                      { startIndex: 30, endIndex: 40, table: { tableRows: [{ tableCells: [textCell("deep"), textCell("er")] }] } },
                    ],
                  },
                ],
              },
            ],
          },
        },
        { startIndex: 60, endIndex: 70, tableOfContents: { content: [para(61, "docs\n")] } },
      ],
    },
    headers: {
      "kix.h1": { headerId: "kix.h1", ...segment("Usual\n") },
      "kix.h2": { headerId: "kix.h2", ...segment("First\n") },
      "kix.h3": { headerId: "kix.h3", ...segment("Even\n") },
    },
    footers: {
      "kix.f1": { footerId: "kix.f1", ...segment("Usual foot\n") },
      "kix.f2": { footerId: "kix.f2", ...segment("First foot\n") },
      "kix.f3": { footerId: "kix.f3", ...segment("Even foot\n") },
    },
    footnotes: { "kix.fn1": { footnoteId: "kix.fn1", ...segment(" One\n") } },
    documentStyle: {
      background: { color: {} },
      defaultHeaderId: "kix.h1",
      firstPageHeaderId: "kix.h2",
      evenPageHeaderId: "kix.h3",
      defaultFooterId: "kix.f1",
      firstPageFooterId: "kix.f2",
      evenPageFooterId: "kix.f3",
    },
    inlineObjects: { "kix.img": { objectId: "kix.img", inlineObjectProperties: { embeddedObject: { title: "Logo" } } } },
    namedStyles: { styles: [{ namedStyleType: "NORMAL_TEXT", textStyle: style }] },
    lists: { "kix.l1": { listProperties: {} } },
  };
  const EVERY_KIND_TEXT =
    "docs (https://example.com/docs) by Ada (ada@example.com)Plan (https://example.com/plan)[image:kix.img] (https://example.com/img)[^1]\n" +
    "| in (https://example.com/in)bo@example.comSheet (https://example.com/sheet)[image:kix.img2][^2]<br>| deep | er | |\n" +
    "=== Header ===\nUsual\n=== Header (first page) ===\nFirst\n=== Header (even pages) ===\nEven\n" +
    "=== Footer ===\nUsual foot\n=== Footer (first page) ===\nFirst foot\n=== Footer (even pages) ===\nEven foot\n" +
    "=== Footnotes ===\n[^1]: One\n";
  const everyKindDoc = { documentId: "doc-1", title: "Budget", revisionId: "r", ...everyKind };
  /** The same content four tabs deep, as deep as the reader's masks reach. */
  const deepTab = (depth: number): Record<string, unknown> => ({
    tabProperties: { tabId: `t.${depth}`, title: `Level ${depth}`, index: 0 },
    documentTab: everyKind,
    ...(depth < 4 ? { childTabs: [deepTab(depth + 1)] } : {}),
  });
  const deepDoc = { documentId: "doc-1", title: "Budget", tabs: [deepTab(1)] } as unknown as typeof tabbedDoc;

  it("every kind of element renders the same from the masked answer, on the default read", async () => {
    docs(everyKindDoc, ONE_TAB);
    const out = body(await call("docs_get", { document_id: "doc-1" }));
    expect(out.text).toBe(EVERY_KIND_TEXT);
    expect(out.inlineObjects).toEqual(everyKind.inlineObjects);
    expect(out.title).toBe("Budget");
    expect((out.coverage as { skipped: unknown }).skipped).toMatchObject({ table_of_contents: 1 });
  });

  it("and from a named tab and from every tab, four deep", async () => {
    docs(everyKindDoc, deepDoc);
    const named = body(await call("docs_get", { document_id: "doc-1", tab: "Level 4" }));
    expect(named).toMatchObject({ documentId: "doc-1", title: "Budget", text: EVERY_KIND_TEXT });
    expect(named.inlineObjects).toEqual(everyKind.inlineObjects);
    const all = body(await call("docs_get", { document_id: "doc-1", tab: "all" }));
    expect((all.tabs as Array<{ title: string; text: string }>).map((t) => [t.title, t.text])).toEqual(
      [1, 2, 3, 4].map((n) => [`Level ${n}`, EVERY_KIND_TEXT])
    );
  });

  it("a range still knows where the tab ends and what lies past it", async () => {
    docs(everyKindDoc, deepDoc);
    for (const args of [{}, { tab: "Level 2" }]) {
      const out = body(await call("docs_get", { document_id: "doc-1", start_index: 1, end_index: 50, ...args }));
      expect(out).toMatchObject({ totalEndIndex: 70, clipped: true, nextStartIndex: 50 });
      expect((out.coverage as { range: unknown }).range).toMatchObject({ total_end_index: 70, outside: { table_of_contents: 1 } });
    }
  });

  it("a document whose full answer is over the transport's limit is read, because its styles are not asked for", async () => {
    const heavy = { ...style, note: "s".repeat(20_000) };
    const lines = Array.from({ length: 600 }, (_, n) => `line ${String(n).padStart(4, "0")}\n`);
    const content = lines.map((t, n) => para(1 + n * 10, { textRun: { content: t, textStyle: heavy }, len: 10 }));
    const legacy = { documentId: "doc-1", title: "Heavy", body: { content } };
    expect(JSON.stringify(legacy).length).toBeGreaterThan(MAX_RESPONSE_BYTES);
    docs(legacy, oneTab({ content }));
    for (const args of [{}, { tab: "Tab 1" }]) {
      const res = await call("docs_get", { document_id: "doc-1", ...args });
      expect(res.isError, res.content[0].text.slice(0, 200)).toBeFalsy();
      expect(body(res).text).toBe(lines.join(""));
    }
    const viaDrive = await call("drive_read_file", { file_id: "doc-1" });
    expect(body(viaDrive).content).toBe(lines.join(""));
  });

  it("image details are asked for only by the tool that returns them", async () => {
    const asked = async (name: string, args: Record<string, unknown>) => {
      const sent = docs(everyKindDoc, deepDoc);
      await call(name, args);
      const read = sent.find((s) => s.url.hostname === "docs.googleapis.com" && !isTreeCall(s.url))!;
      vi.restoreAllMocks();
      return /\binlineObjects\b/.test(read.url.searchParams.get("fields") ?? "inlineObjects");
    };
    expect(await asked("docs_get", { document_id: "doc-1" })).toBe(true);
    expect(await asked("docs_get", { document_id: "doc-1", tab: "Level 1" })).toBe(true);
    expect(await asked("docs_get", { document_id: "doc-1", tab: "all" })).toBe(false);
    expect(await asked("drive_read_file", { file_id: "doc-1" })).toBe(false);
  });
});
