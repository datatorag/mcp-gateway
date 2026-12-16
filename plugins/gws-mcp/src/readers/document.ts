import type { GwsClient } from "../gws-client.js";
import { unavailable, type CoverageParts, type SkippedCounts, type TabsCoverage } from "../tools/coverage.js";
import { ANSWER_BUDGET, MAX_RESPONSE_SIZE } from "../tools/response.js";

/* The document reader (GWS step 2): one reader for a Google Doc, and for a
 * Word file through its converted copy, called by docs_get in text mode and by
 * drive_read_file. It returns the content and its coverage from the same pass,
 * so the two tools cannot drift.
 *
 * What text mode returns, from the structured document (never Drive's markdown
 * export, which joins every tab with no boundary and has no index space):
 *
 *  - paragraphs as their text, a link's target beside its text as
 *    `text (url)` (an internal link as `(#heading=...)`, `(#bookmark=...)`, or
 *    `(#tab=...)`, the fragments the Docs URL itself uses), an inline image as
 *    `[image:<id>]`, a footnote reference as `[^n]`, a smart chip for a file as
 *    `title (url)` and one for a person as `name (email)`;
 *  - each table row in place as `| a | b |`, empty cells kept;
 *  - after the body, the headers, footers, and footnotes, each under a marked
 *    line (`=== Header ===`, `=== Footer ===`, `=== Footnotes ===`).
 *
 * A table of contents is still left out (its entries repeat the headings) and
 * counted.
 *
 * WHICH TAB. With no `tab`, the top tab, as documents.get returns it without
 * includeTabsContent, plus a call for the tab tree so coverage names the
 * others (two calls, as before). A `tab` (a title or a tab id) or `"all"`
 * takes one call with includeTabsContent, which returns every tab's content.
 *
 * HOW MUCH. A read of one tab returns the whole tab, as it always has, up to
 * the 900KB answer cap; there it stops at a paragraph or a whole table row,
 * says `truncated` and gives `next`, so the answer stays one valid JSON object.
 * `tab: "all"` is the one read held to the answer budget (100,000 characters):
 * it stops at a tab, a paragraph, or a whole row, and `next` holds the
 * arguments of the call that continues (the tab, and `start_index` within it).
 * The headers, footers, and footnotes come with the read that reaches the end
 * of the body; `next` for them is `start_index` at the body's end. */

interface Link {
  url?: string;
  headingId?: string;
  bookmarkId?: string;
  tabId?: string;
  heading?: { id?: string };
  bookmark?: { id?: string };
}
interface TextStyle {
  link?: Link;
}
interface ParagraphElement {
  startIndex?: number;
  endIndex?: number;
  textRun?: { content?: string; textStyle?: TextStyle };
  inlineObjectElement?: { inlineObjectId?: string; textStyle?: TextStyle };
  footnoteReference?: { footnoteId?: string; footnoteNumber?: string };
  richLink?: { richLinkProperties?: { title?: string; uri?: string } };
  person?: { personProperties?: { name?: string; email?: string } };
}
interface TableRow {
  startIndex?: number;
  endIndex?: number;
  tableCells?: Array<{ content?: StructuralElement[] }>;
}
interface StructuralElement {
  startIndex?: number;
  endIndex?: number;
  paragraph?: { elements?: ParagraphElement[] };
  table?: { tableRows?: TableRow[] };
  tableOfContents?: unknown;
}
interface Segment {
  content?: StructuralElement[];
}
/** A tab's content: the Document itself for the top tab without
 * includeTabsContent, or `tabs[].documentTab` with it. */
interface TabContent {
  body?: Segment;
  headers?: Record<string, Segment>;
  footers?: Record<string, Segment>;
  footnotes?: Record<string, Segment>;
  documentStyle?: Record<string, unknown>;
  inlineObjects?: unknown;
}
interface Tab {
  tabProperties?: { tabId?: string; title?: string };
  documentTab?: TabContent;
  childTabs?: Tab[];
}

/** What the caller asked for. `tool` names the tool in a refusal. */
export interface DocumentReadArgs {
  tool: string;
  tab?: string;
  start?: number;
  end?: number;
  /** docs_get returns the tab's inlineObjects beside its text, as it always
   * has; drive_read_file never did. */
  inlineObjects?: boolean;
}

export interface DocumentRead {
  documentId: unknown;
  title: unknown;
  /** One tab's text, for a read of one tab. */
  text?: string;
  /** Every tab read, for `tab: "all"`. */
  tabs?: Array<{ title: string; id: string; text: string }>;
  /** The slice fields a ranged read has always reported. */
  slice?: { totalEndIndex: number; clipped: boolean; nextStartIndex?: number };
  inlineObjects?: unknown;
  coverage: CoverageParts;
}

/** A read the caller asked for that the document cannot serve (a tab it does
 * not have, arguments that do not combine). The caller's mistake, metered as
 * any refused argument is; typed so a Word file's conversion does not reword
 * it as a failed conversion. */
export class DocumentArgumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DocumentArgumentError";
  }
}

/** Refusals that need no call. */
export function checkDocumentArgs(args: DocumentReadArgs): void {
  const { tool, tab, start, end } = args;
  if (tab !== undefined && (typeof tab !== "string" || tab.trim() === "")) {
    throw new DocumentArgumentError(`${tool}: tab is a tab's title or id, or "all".`);
  }
  if (tab === "all" && (start !== undefined || end !== undefined)) {
    throw new DocumentArgumentError(`${tool}: start_index and end_index are positions within one tab, so they do not combine with tab "all".`);
  }
  if (start !== undefined && end !== undefined && start >= end) {
    throw new DocumentArgumentError(`${tool}: start_index (${start}) must be less than end_index (${end}).`);
  }
}

/* ---------- rendering ---------- */

function linkTarget(link: Link | undefined): string | undefined {
  if (!link) return undefined;
  if (link.url) return link.url;
  const heading = link.heading?.id ?? link.headingId;
  if (heading) return `#heading=${heading}`;
  const bookmark = link.bookmark?.id ?? link.bookmarkId;
  if (bookmark) return `#bookmark=${bookmark}`;
  if (link.tabId) return `#tab=${link.tabId}`;
  return undefined;
}

/** One paragraph element as text, and the link target it carries. */
function piece(el: ParagraphElement): { text: string; target?: string } | undefined {
  if (el.textRun?.content) return { text: el.textRun.content, target: linkTarget(el.textRun.textStyle?.link) };
  if (el.inlineObjectElement?.inlineObjectId) {
    return { text: `[image:${el.inlineObjectElement.inlineObjectId}]`, target: linkTarget(el.inlineObjectElement.textStyle?.link) };
  }
  if (el.footnoteReference) return { text: `[^${el.footnoteReference.footnoteNumber ?? "?"}]` };
  if (el.richLink) {
    const { title, uri } = el.richLink.richLinkProperties ?? {};
    return { text: uri ? `${title || uri} (${uri})` : (title ?? "") };
  }
  if (el.person) {
    const { name, email } = el.person.personProperties ?? {};
    return { text: name && email ? `${name} (${email})` : (name ?? email ?? "") };
  }
  return undefined;
}

/** The position after the last character that is not a space or newline. */
function trimmedEnd(text: string): number {
  let at = text.length;
  while (at > 0 && /[ \t\n\r]/.test(text[at - 1])) at--;
  return at;
}

const overlaps = (s: number, e: number, from: number, to: number) => e > from && s < to;

/** A paragraph's text with each link's target after its text, adjacent runs
 * with one target counted as one link. With a range, elements outside it are
 * dropped and a text run that crosses its edge is trimmed, as before. */
function renderParagraph(elements: ParagraphElement[], from = -Infinity, to = Infinity): { text: string; links: number } {
  let out = "";
  let open: string | undefined;
  let links = 0;
  const close = () => {
    if (open !== undefined) {
      const at = trimmedEnd(out);
      out = `${out.slice(0, at)} (${open})${out.slice(at)}`;
      links++;
    }
    open = undefined;
  };
  for (const el of elements) {
    const s = el.startIndex ?? 0;
    const e = el.endIndex ?? 0;
    if ((from !== -Infinity || to !== Infinity) && !overlaps(s, e, from, to)) continue;
    const p = piece(el);
    if (!p) continue;
    let text = p.text;
    if (el.textRun?.content && (from > s || to < e)) {
      text = text.slice(Math.max(from, s) - s, Math.min(to, e) - s);
    }
    if (p.target !== open) {
      close();
      open = p.target;
    }
    out += text;
  }
  close();
  return { text: out, links };
}

/** Link groups in a paragraph, counted the way renderParagraph renders them. */
function countLinks(elements: ParagraphElement[]): number {
  let n = 0;
  let open: string | undefined;
  for (const el of elements) {
    const p = piece(el);
    if (!p) continue;
    if (p.target !== open && p.target !== undefined) n++;
    open = p.target;
  }
  return n;
}

/** A cell's text on one line: its paragraphs joined by `<br>`, a pipe escaped
 * so it cannot be read as a column. A nested table is its rows, joined. */
function cellText(content: StructuralElement[] | undefined): { text: string; links: number } {
  let links = 0;
  const parts: string[] = [];
  for (const el of content ?? []) {
    if (el.paragraph) {
      const r = renderParagraph(el.paragraph.elements ?? []);
      links += r.links;
      parts.push(r.text.replace(/\n$/, "").replace(/[\n\u000b]/g, " ").replace(/\|/g, "\\|"));
    } else if (el.table) {
      const rows = (el.table.tableRows ?? []).map((row) => {
        const r = rowText(row);
        links += r.links;
        return r.text.replace(/\n$/, "");
      });
      parts.push(rows.join("<br>"));
    }
  }
  return { text: parts.join("<br>"), links };
}

function rowText(row: TableRow): { text: string; links: number } {
  let links = 0;
  const cells = (row.tableCells ?? []).map((c) => {
    const r = cellText(c.content);
    links += r.links;
    return r.text;
  });
  return { text: `| ${cells.join(" | ")} |\n`, links };
}

function cellLinks(content: StructuralElement[] | undefined): number {
  let n = 0;
  for (const el of content ?? []) {
    if (el.paragraph) n += countLinks(el.paragraph.elements ?? []);
    else if (el.table) for (const row of el.table.tableRows ?? []) for (const c of row.tableCells ?? []) n += cellLinks(c.content);
  }
  return n;
}

/** A header, footer, or footnote's text. */
function segmentText(segment: Segment): string {
  let out = "";
  for (const el of segment.content ?? []) {
    if (el.paragraph) out += renderParagraph(el.paragraph.elements ?? []).text;
    else if (el.table) for (const row of el.table.tableRows ?? []) out += rowText(row).text;
  }
  return out;
}

const ensureNewline = (text: string) => (text === "" || text.endsWith("\n") ? text : `${text}\n`);

/** The order a segment map is shown in: the ids documentStyle names, in the
 * order given, then the rest as the API listed them. */
function orderedIds(map: Record<string, Segment>, named: string[]): string[] {
  const keys = Object.keys(map);
  const first = named.filter((id) => keys.includes(id));
  return [...new Set([...first, ...keys])];
}

/** The headers, footers, and footnotes as marked sections, and how many of
 * each the tab has. */
function sections(tab: TabContent, footnoteNumbers: Map<string, string>): { text: string; counts: SkippedCounts } {
  const style = tab.documentStyle ?? {};
  const label = (kind: "Header" | "Footer", id: string) =>
    id === style[`firstPage${kind}Id`] ? `${kind} (first page)` : id === style[`evenPage${kind}Id`] ? `${kind} (even pages)` : kind;
  let out = "";
  for (const kind of ["Header", "Footer"] as const) {
    const map = (kind === "Header" ? tab.headers : tab.footers) ?? {};
    const ids = orderedIds(map, [`default${kind}Id`, `firstPage${kind}Id`, `evenPage${kind}Id`].map((k) => String(style[k] ?? "")));
    for (const id of ids) {
      const text = segmentText(map[id]);
      if (text.trim() === "") continue;
      out += `=== ${label(kind, id)} ===\n${ensureNewline(text)}`;
    }
  }
  const notes = tab.footnotes ?? {};
  const ids = Object.keys(notes).sort((a, b) => {
    const na = Number(footnoteNumbers.get(a) ?? Infinity);
    const nb = Number(footnoteNumbers.get(b) ?? Infinity);
    return na - nb;
  });
  const lines = ids
    .map((id) => {
      const text = segmentText(notes[id]).replace(/^ /, "").replace(/\n+$/, "").replace(/\n/g, " ");
      return `[^${footnoteNumbers.get(id) ?? id}]: ${text}\n`;
    })
    .join("");
  if (lines) out += `=== Footnotes ===\n${lines}`;
  const count = (m: unknown) => (m && typeof m === "object" ? Object.keys(m).length : 0);
  return { text: out, counts: { headers: count(tab.headers), footers: count(tab.footers), footnotes: count(tab.footnotes) } };
}

/* ---------- the walk ---------- */

/** One piece of the body that is returned whole or not at all: a paragraph
 * (trimmed at a range's edges) or a table row. `start` is where a read that
 * continues before it begins. */
interface Unit {
  start: number;
  text: string;
  links: number;
  table?: number;
}

interface TabWalk {
  units: Unit[];
  /** The body's extent, and where its content starts. */
  bodyStart: number;
  totalEndIndex: number;
  /** Rows per table, to tell a table returned whole from one cut. */
  tableRows: number[];
  tablesOutside: number;
  toc: number;
  linksTotal: number;
  sections: { text: string; counts: SkippedCounts };
  /** Whether the range reaches the body's end, so the sections belong to it. */
  reachesEnd: boolean;
}

function elementRange(el: StructuralElement): [number, number] {
  const els = el.paragraph?.elements ?? [];
  const s = el.startIndex ?? els[0]?.startIndex ?? 0;
  const e = el.endIndex ?? els[els.length - 1]?.endIndex ?? s;
  return [s, e];
}

function walkTab(tab: TabContent, start?: number, end?: number): TabWalk {
  const content = tab.body?.content ?? [];
  const from = start ?? -Infinity;
  const to = end ?? Infinity;
  const ranged = start !== undefined || end !== undefined;
  const units: Unit[] = [];
  const tableRows: number[] = [];
  const footnoteNumbers = new Map<string, string>();
  let tablesOutside = 0;
  let toc = 0;
  let linksTotal = 0;
  let bodyStart = Infinity;
  let totalEndIndex = 0;

  for (const el of content) {
    const [s, e] = elementRange(el);
    if (el.paragraph || el.table || el.tableOfContents) {
      bodyStart = Math.min(bodyStart, s);
      totalEndIndex = Math.max(totalEndIndex, e);
    }
    if (el.paragraph) {
      const elements = el.paragraph.elements ?? [];
      for (const pe of elements) {
        const ref = pe.footnoteReference;
        if (ref?.footnoteId && ref.footnoteNumber) footnoteNumbers.set(ref.footnoteId, ref.footnoteNumber);
      }
      if (!ranged) {
        const r = renderParagraph(elements);
        linksTotal += r.links;
        units.push({ start: s, text: r.text, links: r.links });
        continue;
      }
      linksTotal += countLinks(elements);
      if (!overlaps(s, e, from, to)) continue;
      const r = renderParagraph(elements, from, to);
      units.push({ start: Math.max(s, from), text: r.text, links: r.links });
    } else if (el.table) {
      const rows = el.table.tableRows ?? [];
      const id = tableRows.length;
      tableRows.push(rows.length);
      for (const row of rows) for (const c of row.tableCells ?? []) linksTotal += cellLinks(c.content);
      let any = false;
      for (const row of rows) {
        const rs = row.startIndex ?? s;
        const re = row.endIndex ?? e;
        if (ranged && !overlaps(rs, re, from, to)) continue;
        any = true;
        const r = rowText(row);
        units.push({ start: rs, text: r.text, links: r.links, table: id });
      }
      if (!any) tablesOutside++;
    } else if (el.tableOfContents) {
      toc++;
    }
  }
  if (bodyStart === Infinity) bodyStart = totalEndIndex;
  return {
    units,
    bodyStart,
    totalEndIndex,
    tableRows,
    tablesOutside,
    toc,
    linksTotal,
    sections: sections(tab, footnoteNumbers),
    reachesEnd: end === undefined || end >= totalEndIndex,
  };
}

/** How much a read may return, and how a unit is measured against it. */
interface Budget {
  left: number;
  cost: (text: string) => number;
  /** Whether anything has been returned yet in this answer: the first unit
   * always goes, so every call moves the read forward. */
  used: boolean;
}

interface TabRead {
  text: string;
  /** Where the read stopped, when the budget stopped it. */
  stoppedAt?: number;
  skipped: SkippedCounts;
}

/** The tab's units in order until the budget runs out, then the sections
 * when the read reaches the body's end. */
function takeTab(walk: TabWalk, budget: Budget): TabRead {
  let text = "";
  let stoppedAt: number | undefined;
  let linksReturned = 0;
  const rowsReturned = walk.tableRows.map(() => 0);
  const fits = (t: string) => {
    const c = budget.cost(t);
    if (budget.used && c > budget.left) return false;
    budget.left -= c;
    budget.used = true;
    return true;
  };
  for (const unit of walk.units) {
    if (!fits(unit.text)) {
      stoppedAt = unit.start;
      break;
    }
    text += unit.text;
    linksReturned += unit.links;
    if (unit.table !== undefined) rowsReturned[unit.table]++;
  }
  let sectionsReturned = false;
  if (stoppedAt === undefined && walk.reachesEnd && walk.sections.text) {
    if (fits(walk.sections.text)) {
      text += walk.sections.text;
      sectionsReturned = true;
    } else {
      stoppedAt = walk.totalEndIndex;
    }
  }
  const cutTables = rowsReturned.filter((n, i) => n > 0 && n < walk.tableRows[i]).length;
  const s = walk.sections.counts;
  return {
    text,
    stoppedAt,
    skipped: {
      tables: walk.tablesOutside + cutTables,
      table_of_contents: walk.toc,
      links: walk.linksTotal - linksReturned,
      headers: sectionsReturned ? 0 : s.headers,
      footers: sectionsReturned ? 0 : s.footers,
      footnotes: sectionsReturned ? 0 : s.footnotes,
    },
  };
}

const addSkipped = (a: SkippedCounts, b: SkippedCounts): SkippedCounts =>
  Object.fromEntries(Object.keys(b).map((k) => [k, (a[k] ?? 0) + b[k]]));

/** Room the rest of a one-tab answer takes beside its text: the envelope's
 * keys and the coverage block, whose size is bounded. */
const ENVELOPE_ROOM = 4_000;

/** A budget held to the 900KB answer cap, measured in the characters the text
 * takes inside the JSON answer (a newline is two). */
function capBudget(otherChars: number): Budget {
  return { left: MAX_RESPONSE_SIZE - ENVELOPE_ROOM - otherChars, cost: (t) => JSON.stringify(t).length - 2, used: false };
}

/* ---------- tabs ---------- */

const TAB_PROPS = "tabProperties(tabId,title)";
/** The tab tree and nothing else: a mask naming `tabs` makes documents.get
 * answer with tabs (includeTabsContent is sent as well, to say so), and
 * naming only `tabProperties` and `childTabs` leaves out every tab's
 * `documentTab`, so no tab body is fetched. Docs nests tabs three deep; the
 * mask reaches four. */
export const DOC_TABS_FIELDS = `tabs(${TAB_PROPS},childTabs(${TAB_PROPS},childTabs(${TAB_PROPS},childTabs(${TAB_PROPS}))))`;

/** Every tab, a parent before its children. */
function flatten(tabs: Tab[] | undefined): Tab[] {
  return (tabs ?? []).flatMap((t) => [t, ...flatten(t.childTabs)]);
}
const titleOf = (t: Tab) => t.tabProperties?.title ?? "";
const idOf = (t: Tab) => t.tabProperties?.tabId ?? "";

/** The tab a caller named: by id, then by exact title, then by title in any
 * case. Two tabs with the title are refused with their ids. */
function findTab(tool: string, tabs: Tab[], name: string): Tab {
  const byId = tabs.find((t) => idOf(t) === name);
  if (byId) return byId;
  for (const same of [(t: Tab) => titleOf(t) === name, (t: Tab) => titleOf(t).toLowerCase() === name.toLowerCase()]) {
    const found = tabs.filter(same);
    if (found.length === 1) return found[0];
    if (found.length > 1) {
      throw new DocumentArgumentError(`${tool}: ${found.length} tabs are titled ${JSON.stringify(name)}; name one by its id: ${listTabs(found)}.`);
    }
  }
  throw new DocumentArgumentError(`${tool}: the document has no tab ${JSON.stringify(name)}. Its tabs: ${listTabs(tabs)}.`);
}
const listTabs = (tabs: Tab[]) => tabs.map((t) => `${JSON.stringify(titleOf(t))} (${idOf(t)})`).join(", ");

const tabsCoverage = (all: Tab[], read: Tab[]): TabsCoverage => ({
  total: all.length,
  returned: read.length,
  not_returned: all.filter((t) => !read.includes(t)).map(titleOf),
});

/** The tab tree, for the default read's coverage. A failure does not fail
 * the read; the block says the tabs were not counted. */
async function tabTree(client: GwsClient, documentId: unknown): Promise<{ tabs: Tab[] } | { failed: unknown }> {
  try {
    const result = await client.api("docs", "documents", "get", {
      params: { documentId, includeTabsContent: true, fields: DOC_TABS_FIELDS },
    });
    return { tabs: flatten((result.data as { tabs?: Tab[] } | undefined)?.tabs) };
  } catch (err) {
    return { failed: err };
  }
}

/* ---------- the reader ---------- */

/** One tab read whole up to the cap: its text, the slice fields of a ranged
 * read, and its coverage apart from `tabs`. */
function readOneTab(tab: TabContent, args: DocumentReadArgs, tabId: string | undefined) {
  const walk = walkTab(tab, args.start, args.end);
  const other = args.inlineObjects && tab.inlineObjects !== undefined ? JSON.stringify(tab.inlineObjects).length : 0;
  const read = takeTab(walk, capBudget(other));
  const ranged = args.start !== undefined || args.end !== undefined;
  const coverage: CoverageParts = { skipped: read.skipped };
  if (ranged) {
    const startAt = args.start ?? walk.bodyStart;
    const endAt = Math.min(args.end ?? walk.totalEndIndex, walk.totalEndIndex);
    coverage.range = { start_index: startAt, end_index: endAt, total_end_index: walk.totalEndIndex };
    coverage.rangePartial = startAt > walk.bodyStart || endAt < walk.totalEndIndex;
  }
  if (read.stoppedAt !== undefined) {
    coverage.cut = true;
    coverage.next = {
      ...(tabId ? { tab: tabId } : {}),
      start_index: read.stoppedAt,
      ...(args.end !== undefined ? { end_index: args.end } : {}),
    };
  }
  let slice: DocumentRead["slice"];
  if (ranged) {
    const to = read.stoppedAt ?? Math.min(args.end ?? walk.totalEndIndex, walk.totalEndIndex);
    const clipped = to < walk.totalEndIndex;
    slice = { totalEndIndex: walk.totalEndIndex, clipped, ...(clipped ? { nextStartIndex: to } : {}) };
  }
  return { text: read.text, slice, coverage };
}

/** Reads a document in text mode. Throws on an argument it cannot serve; a
 * failure of the tab-tree call of a default read does not fail the read. */
export async function readDocument(client: GwsClient, documentId: unknown, args: DocumentReadArgs): Promise<DocumentRead> {
  checkDocumentArgs(args);

  if (args.tab === undefined) {
    const [result, tree] = await Promise.all([
      client.api("docs", "documents", "get", { params: { documentId } }),
      tabTree(client, documentId),
    ]);
    const data = (result.data ?? {}) as TabContent & { documentId?: unknown; title?: unknown };
    const tabs = "tabs" in tree ? tree.tabs : undefined;
    const one = readOneTab(data, args, tabs?.[0] ? idOf(tabs[0]) : undefined);
    return {
      documentId: data.documentId,
      title: data.title,
      text: one.text,
      ...(one.slice ? { slice: one.slice } : {}),
      ...(args.inlineObjects && data.inlineObjects ? { inlineObjects: data.inlineObjects } : {}),
      coverage: {
        ...(tabs ? { tabs: tabsCoverage(tabs, tabs.slice(0, 1)) } : { unavailable: unavailable("tab list", (tree as { failed: unknown }).failed) }),
        ...one.coverage,
      },
    };
  }

  const result = await client.api("docs", "documents", "get", { params: { documentId, includeTabsContent: true } });
  const data = (result.data ?? {}) as { documentId?: unknown; title?: unknown; tabs?: Tab[] };
  const all = flatten(data.tabs);

  if (args.tab !== "all") {
    const tab = findTab(args.tool, all, args.tab);
    const content = tab.documentTab ?? {};
    const one = readOneTab(content, args, idOf(tab));
    return {
      documentId: data.documentId,
      title: data.title,
      text: one.text,
      ...(one.slice ? { slice: one.slice } : {}),
      ...(args.inlineObjects && content.inlineObjects ? { inlineObjects: content.inlineObjects } : {}),
      coverage: { tabs: tabsCoverage(all, [tab]), ...one.coverage },
    };
  }

  // Every tab, held to the answer budget.
  const budget: Budget = { left: ANSWER_BUDGET, cost: (t) => t.length, used: false };
  const read: Tab[] = [];
  const out: Array<{ title: string; id: string; text: string }> = [];
  let skipped: SkippedCounts = {};
  let next: Record<string, unknown> | undefined;
  for (const tab of all) {
    const walk = walkTab(tab.documentTab ?? {});
    // A tab past the stop is named in not_returned, and its contents are
    // not counted again in skipped, as a default read counts only its tab.
    if (next) continue;
    const taken = takeTab(walk, budget);
    if (taken.stoppedAt !== undefined) {
      const atStart = taken.text === "";
      next = atStart ? { tab: idOf(tab) } : { tab: idOf(tab), start_index: taken.stoppedAt };
      if (atStart) continue;
    }
    skipped = addSkipped(skipped, taken.skipped);
    read.push(tab);
    out.push({ title: titleOf(tab), id: idOf(tab), text: taken.text });
  }
  return {
    documentId: data.documentId,
    title: data.title,
    tabs: out,
    coverage: { tabs: tabsCoverage(all, read), skipped, ...(next ? { next } : {}) },
  };
}
