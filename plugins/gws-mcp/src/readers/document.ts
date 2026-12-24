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
  /** The answer a one-tab read becomes, built from its text: the reader
   * measures the real envelope from it (everything in the answer but the
   * text), so the size cap is held exactly and never with a reserve larger
   * than the envelope. The caller builds its answer with the same function. */
  shape: AnswerShape;
}

/** What an answer is built from, besides the text. */
export interface AnswerParts {
  documentId: unknown;
  title: unknown;
  slice?: { totalEndIndex: number; clipped: boolean; nextStartIndex?: number };
  inlineObjects?: unknown;
}
export type AnswerShape = (text: string, parts: AnswerParts) => Record<string, unknown>;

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

/** The link groups of a paragraph, the way renderParagraph renders them:
 * adjacent elements with one target are one link. Each group's `end` is the
 * end index of its last element; `target` is undefined for text that is not
 * a link. Indexed by the element each piece came from. */
function linkGroups(elements: ParagraphElement[]): { of: Array<number | undefined>; groups: Array<{ end: number; target?: string }> } {
  const of: Array<number | undefined> = [];
  const groups: Array<{ end: number; target?: string }> = [];
  let open: string | undefined;
  for (const el of elements) {
    const p = piece(el);
    if (!p) {
      of.push(undefined);
      continue;
    }
    if (groups.length === 0 || p.target !== open) {
      groups.push({ end: el.endIndex ?? 0, target: p.target });
      open = p.target;
    } else {
      groups[groups.length - 1].end = el.endIndex ?? 0;
    }
    of.push(groups.length - 1);
  }
  return { of, groups };
}

/** A paragraph's text with each link's target after its text. With a range,
 * elements outside it are dropped and a text run that crosses its edge is
 * trimmed, as before; a link's target goes only in the page that holds the
 * link's end, where it sits in the whole text, so pages joined repeat it
 * nowhere. `links` counts the targets written. */
function renderParagraph(elements: ParagraphElement[], from = -Infinity, to = Infinity): { text: string; links: number } {
  const ranged = from !== -Infinity || to !== Infinity;
  const { of, groups } = linkGroups(elements);
  let out = "";
  let links = 0;
  let current: number | undefined;
  const close = () => {
    const g = current === undefined ? undefined : groups[current];
    if (g?.target !== undefined && g.end <= to) {
      const at = trimmedEnd(out);
      out = `${out.slice(0, at)} (${g.target})${out.slice(at)}`;
      links++;
    }
    current = undefined;
  };
  elements.forEach((el, i) => {
    const s = el.startIndex ?? 0;
    const e = el.endIndex ?? 0;
    if (ranged && !overlaps(s, e, from, to)) return;
    const g = of[i];
    if (g === undefined) return;
    let text = piece(el)!.text;
    if (el.textRun?.content && (from > s || to < e)) {
      text = text.slice(Math.max(from, s) - s, Math.min(to, e) - s);
    }
    if (g !== current) {
      close();
      current = g;
    }
    out += text;
  });
  close();
  return { text: out, links };
}

/** A paragraph's text as the read before step 2 returned it: text runs and
 * inline images only, trimmed to a range the same way. */
function renderPlain(elements: ParagraphElement[], from = -Infinity, to = Infinity): string {
  const ranged = from !== -Infinity || to !== Infinity;
  let out = "";
  for (const el of elements) {
    const s = el.startIndex ?? 0;
    const e = el.endIndex ?? 0;
    if (ranged && !overlaps(s, e, from, to)) continue;
    if (el.textRun?.content) {
      out += from > s || to < e ? el.textRun.content.slice(Math.max(from, s) - s, Math.min(to, e) - s) : el.textRun.content;
    } else if (el.inlineObjectElement?.inlineObjectId) {
      out += `[image:${el.inlineObjectElement.inlineObjectId}]`;
    }
  }
  return out;
}

/** Link groups in a paragraph whose end lies in (from, to], and outside it. */
function countLinks(elements: ParagraphElement[], from = -Infinity, to = Infinity): { inside: number; outside: number } {
  let inside = 0;
  let outside = 0;
  for (const g of linkGroups(elements).groups) {
    if (g.target === undefined) continue;
    if (g.end > from && g.end <= to) inside++;
    else outside++;
  }
  return { inside, outside };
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
    if (el.paragraph) n += countLinks(el.paragraph.elements ?? []).inside;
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
 * continues before it begins. A paragraph also carries `plain`, its text as
 * the read before step 2 returned it. */
interface Unit {
  start: number;
  text: string;
  links: number;
  plain?: string;
  table?: number;
}

interface TabWalk {
  units: Unit[];
  /** The body's extent, and where its content starts. */
  bodyStart: number;
  totalEndIndex: number;
  /** Per table, its rows in the range read, to tell one returned whole from
   * one cut. */
  tableRowsInRange: number[];
  /** Tables of contents and links inside the range read (or the whole tab
   * when no range was given). */
  toc: number;
  linksInside: number;
  /** What lies outside the range read; zero without a range. */
  outside: { tables: number; table_of_contents: number; links: number };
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

/** The tab's body as units, with what lies inside and outside the range.
 * A table row belongs to the page where it starts (`from <= start < to`), so
 * pages split inside a row return it once. */
function walkTab(tab: TabContent, start?: number, end?: number): TabWalk {
  const content = tab.body?.content ?? [];
  const from = start ?? -Infinity;
  const to = end ?? Infinity;
  const ranged = start !== undefined || end !== undefined;
  const units: Unit[] = [];
  const tableRowsInRange: number[] = [];
  const footnoteNumbers = new Map<string, string>();
  const outside = { tables: 0, table_of_contents: 0, links: 0 };
  let toc = 0;
  let linksInside = 0;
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
      const links = countLinks(elements, from, to);
      linksInside += links.inside;
      outside.links += links.outside;
      if (ranged && !overlaps(s, e, from, to)) continue;
      const r = renderParagraph(elements, from, to);
      units.push({ start: ranged ? Math.max(s, from) : s, text: r.text, links: r.links, plain: renderPlain(elements, from, to) });
    } else if (el.table) {
      const rows = el.table.tableRows ?? [];
      const id = tableRowsInRange.length;
      let inRange = 0;
      for (const row of rows) {
        const rs = row.startIndex ?? s;
        const rowLinks = (row.tableCells ?? []).reduce((n, c) => n + cellLinks(c.content), 0);
        if (ranged && !(rs >= from && rs < to)) {
          outside.links += rowLinks;
          continue;
        }
        inRange++;
        linksInside += rowLinks;
        const r = rowText(row);
        units.push({ start: rs, text: r.text, links: r.links, table: id });
      }
      tableRowsInRange.push(inRange);
      if (inRange < rows.length) outside.tables++;
    } else if (el.tableOfContents) {
      if (!ranged || overlaps(s, e, from, to)) toc++;
      else outside.table_of_contents++;
    }
  }
  if (bodyStart === Infinity) bodyStart = totalEndIndex;
  return {
    units,
    bodyStart,
    totalEndIndex,
    tableRowsInRange,
    toc,
    linksInside,
    outside,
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
  /** Where the answer goes on with paragraph text only, the old form, when
   * the fuller text did not fit but the old text did. */
  plainFrom?: number;
  /** When that happened at the first unit, where the next unit starts: the
   * next call reads that one unit, so it is never asked for the same thing
   * twice. */
  plainUnitEnd?: number;
  /** A unit whose fuller text is over the budget on its own, returned in its
   * old form: no call can return it whole, so the read moves past it. */
  fullFormTooLarge?: { start_index: number; end_index: number };
  /** Whether the answer stops short of paragraph text the old read returned:
   * the one case reported as `truncated`. */
  shortOfOld: boolean;
  skipped: SkippedCounts;
}

/** What a tab read left out, inside what was asked for. */
function skippedOf(walk: TabWalk, linksReturned: number, rowsReturned: number[], sectionsReturned: boolean): SkippedCounts {
  const s = walk.sections.counts;
  return {
    tables: rowsReturned.filter((n, i) => n < walk.tableRowsInRange[i]).length,
    table_of_contents: walk.toc,
    links: walk.linksInside - linksReturned,
    headers: sectionsReturned ? 0 : s.headers,
    footers: sectionsReturned ? 0 : s.footers,
    footnotes: sectionsReturned ? 0 : s.footnotes,
  };
}

/** The tab's units in order until the budget runs out, then the sections
 * when the read reaches the body's end.
 *
 * With `keepParagraphs` (a read of one tab, held to the size cap): when the
 * fuller text does not fit but the paragraph text the old read returned
 * does, every paragraph is still returned. The fuller text goes as far as it
 * fits while leaving room for the rest of the paragraphs in their old form;
 * from there (`plainFrom`) only paragraph text follows, tables, link targets,
 * markers, and sections are left out and counted, and `stoppedAt` is that
 * point, so the next call returns them from there. */
function takeTab(walk: TabWalk, budget: Budget, keepParagraphs = false): TabRead {
  let text = "";
  let stoppedAt: number | undefined;
  let plainFrom: number | undefined;
  let plainUnitEnd: number | undefined;
  let linksReturned = 0;
  const rowsReturned = walk.tableRowsInRange.map(() => 0);
  const sectionsText = walk.reachesEnd ? walk.sections.text : "";

  const richTotal = walk.units.reduce((n, u) => n + budget.cost(u.text), 0) + (sectionsText ? budget.cost(sectionsText) : 0);
  const startLeft = budget.left;
  let reserved = 0;
  let protect = false;
  let fullFormTooLarge: TabRead["fullFormTooLarge"];
  let shortOfOld = false;
  if (keepParagraphs && richTotal > budget.left && walk.units.some((u) => u.plain !== undefined)) {
    const plainTotal = walk.units.reduce((n, u) => n + (u.plain === undefined ? 0 : budget.cost(u.plain)), 0);
    if (plainTotal <= budget.left) {
      protect = true;
      reserved = plainTotal;
    }
  }

  const fits = (t: string) => {
    const c = budget.cost(t);
    // Keeping paragraphs, the first unit has no pass: the old text fits, so
    // the answer moves forward whatever is taken.
    if ((budget.used || protect) && c + reserved > budget.left) return false;
    budget.left -= c;
    budget.used = true;
    return true;
  };

  for (const [i, unit] of walk.units.entries()) {
    if (protect && unit.plain !== undefined) reserved -= budget.cost(unit.plain);
    if (plainFrom !== undefined) {
      if (unit.plain !== undefined) {
        text += unit.plain;
        budget.left -= budget.cost(unit.plain);
      }
      continue;
    }
    if (fits(unit.text)) {
      text += unit.text;
      linksReturned += unit.links;
      if (unit.table !== undefined) rowsReturned[unit.table]++;
      continue;
    }
    stoppedAt = unit.start;
    if (!protect) {
      shortOfOld = walk.units.slice(i).some((u) => u.plain !== undefined);
      break;
    }
    plainFrom = unit.start;
    if (text === "") {
      const after = walk.units[i + 1]?.start ?? walk.totalEndIndex;
      if (budget.cost(unit.text) > startLeft) {
        // No answer can carry this unit's fuller text: name it and move on,
        // so next never asks for the same thing again.
        fullFormTooLarge = { start_index: unit.start, end_index: after };
        stoppedAt = walk.units[i + 1]?.start ?? (sectionsText ? walk.totalEndIndex : undefined);
      } else {
        plainUnitEnd = after;
      }
    }
    if (unit.plain !== undefined) {
      text += unit.plain;
      budget.left -= budget.cost(unit.plain);
    }
  }
  let sectionsReturned = false;
  if (stoppedAt === undefined && sectionsText) {
    if (fits(sectionsText)) {
      text += sectionsText;
      sectionsReturned = true;
    } else {
      stoppedAt = walk.totalEndIndex;
    }
  }
  return {
    text,
    stoppedAt,
    plainFrom,
    plainUnitEnd,
    fullFormTooLarge,
    shortOfOld,
    skipped: skippedOf(walk, linksReturned, rowsReturned, sectionsReturned),
  };
}

const addSkipped = (a: SkippedCounts, b: SkippedCounts): SkippedCounts =>
  Object.fromEntries(Object.keys(b).map((k) => [k, (a[k] ?? 0) + b[k]]));

/** A budget held to the 900KB answer cap, measured in the characters the text
 * takes inside the JSON answer (a newline is two). `envelope` is the real
 * rest of the answer, measured from the answer itself: the cap checks the
 * answer without its coverage block, as it always has, so no more is held
 * back than the old answer's envelope, which was larger (indented). */
function capBudget(envelope: number): Budget {
  return { left: MAX_RESPONSE_SIZE - envelope, cost: (t) => JSON.stringify(t).length - 2, used: false };
}

/* ---------- tabs ---------- */

const TAB_PROPS = "tabProperties(tabId,title)";
/** `tabs(...)` with `each` asked for in every tab. Docs nests tabs three
 * deep; the mask reaches four. */
const inEveryTab = (each: string) => `tabs(${each},childTabs(${each},childTabs(${each},childTabs(${each}))))`;

/** The tab tree and nothing else: a mask naming `tabs` makes documents.get
 * answer with tabs (includeTabsContent is sent as well, to say so), and
 * naming only `tabProperties` and `childTabs` leaves out every tab's
 * `documentTab`, so no tab body is fetched. */
export const DOC_TABS_FIELDS = inEveryTab(TAB_PROPS);

/* ---------- what a read asks for ---------- */

/* Without a mask the answer carries the style of every element, many times
 * the size of the text, and a long document passes the most one response may
 * be. The mask names what the types at the top of this file name: a field
 * added there to be rendered is added here, or it is never there. */

const LINK_ONLY = "textStyle(link)";
const ELEMENT_FIELDS =
  `elements(startIndex,endIndex,textRun(content,${LINK_ONLY}),inlineObjectElement(inlineObjectId,${LINK_ONLY}),` +
  "footnoteReference(footnoteId,footnoteNumber),richLink(richLinkProperties(title,uri)),person(personProperties(name,email)))";
/** A list of structural elements, with `table` as given. */
const contentFields = (table: string, more = "") => `content(startIndex,endIndex,paragraph(${ELEMENT_FIELDS}),${table}${more})`;
/** A table inside a cell is asked for whole, since a mask cannot recurse. A
 * table of contents is only counted, so one field says it is there. */
const BODY_FIELDS = contentFields(`table(tableRows(startIndex,endIndex,tableCells(${contentFields("table")})))`, ",tableOfContents(content(startIndex))");
/** Headers, footers, and footnotes are maps keyed by id, and Docs refuses a
 * mask that reaches past the key, so each is asked for whole. */
const TAB_CONTENT_FIELDS =
  `body(${BODY_FIELDS}),headers,footers,footnotes,` +
  "documentStyle(defaultHeaderId,firstPageHeaderId,evenPageHeaderId,defaultFooterId,firstPageFooterId,evenPageFooterId)";
/** What a tab's content is asked for: the images' details only for the read
 * that returns them. */
const tabContentFields = (inlineObjects: boolean | undefined) => TAB_CONTENT_FIELDS + (inlineObjects ? ",inlineObjects" : "");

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
function readOneTab(tab: TabContent, args: DocumentReadArgs, tabId: string | undefined, meta: { documentId: unknown; title: unknown }) {
  const walk = walkTab(tab, args.start, args.end);
  const ranged = args.start !== undefined || args.end !== undefined;
  const sliceAt = (to: number): AnswerParts["slice"] => {
    if (!ranged) return undefined;
    const clipped = to < walk.totalEndIndex;
    return { totalEndIndex: walk.totalEndIndex, clipped, ...(clipped ? { nextStartIndex: to } : {}) };
  };
  const fullTo = Math.min(args.end ?? walk.totalEndIndex, walk.totalEndIndex);
  const inlineObjects = args.inlineObjects && tab.inlineObjects ? tab.inlineObjects : undefined;
  const parts = (to: number): AnswerParts => ({
    ...meta,
    ...(ranged ? { slice: sliceAt(to) } : {}),
    ...(inlineObjects !== undefined ? { inlineObjects } : {}),
  });
  // The envelope is everything in the answer but the text's own characters
  // (its two quotes included), measured from the answer the read will send.
  // First with the slice of an answer that returns everything asked for, the
  // one the old read sent when it fit. When the read stops short of the
  // range's end, the slice it sends carries nextStartIndex and clipped true,
  // so it is measured again with that slice at its longest and read again.
  const envelopeOf = (p: AnswerParts) => JSON.stringify(args.shape("", p)).length;
  const sliceEnd = (r: TabRead) => (r.plainFrom !== undefined ? fullTo : (r.stoppedAt ?? fullTo));
  let read = takeTab(walk, capBudget(envelopeOf(parts(fullTo))), true);
  if (ranged && sliceEnd(read) < walk.totalEndIndex && fullTo === walk.totalEndIndex) {
    const longest: AnswerParts = { ...parts(fullTo), slice: { totalEndIndex: walk.totalEndIndex, clipped: true, nextStartIndex: walk.totalEndIndex } };
    read = takeTab(walk, capBudget(envelopeOf(longest)), true);
  }

  const coverage: CoverageParts = { skipped: read.skipped };
  if (ranged) {
    const startAt = args.start ?? walk.bodyStart;
    coverage.range = { start_index: startAt, end_index: fullTo, total_end_index: walk.totalEndIndex, outside: walk.outside };
    coverage.rangePartial = startAt > walk.bodyStart || fullTo < walk.totalEndIndex;
  }
  // truncated means the answer stops short of what the old read returned;
  // when every old paragraph is here, complete, paragraphs_only_from, and
  // next say what is left.
  if (read.shortOfOld) coverage.cut = true;
  if (read.fullFormTooLarge) coverage.full_form_too_large = read.fullFormTooLarge;
  if (read.stoppedAt !== undefined) {
    const endAt = read.plainUnitEnd !== undefined ? Math.min(read.plainUnitEnd, args.end ?? Infinity) : args.end;
    const next = {
      ...(tabId ? { tab: tabId } : {}),
      start_index: read.stoppedAt,
      ...(endAt !== undefined ? { end_index: endAt } : {}),
    };
    // A next equal to the call being answered would be followed forever.
    const same = next.start_index === (args.start ?? walk.bodyStart) && (next as { end_index?: number }).end_index === args.end;
    if (!same) coverage.next = next;
  }
  if (read.plainFrom !== undefined) coverage.paragraphs_only_from = read.plainFrom;
  // The slice fields describe the paragraphs returned: with paragraphs kept
  // past the stop, they reach as far as the old read did.
  const to = sliceEnd(read);
  return { text: read.text, answer: parts(to), coverage };
}

/** Reads a document in text mode. Throws on an argument it cannot serve; a
 * failure of the tab-tree call of a default read does not fail the read. */
export async function readDocument(client: GwsClient, documentId: unknown, args: DocumentReadArgs): Promise<DocumentRead> {
  checkDocumentArgs(args);

  if (args.tab === undefined) {
    const [result, tree] = await Promise.all([
      client.api("docs", "documents", "get", {
        params: { documentId, fields: `documentId,title,${tabContentFields(args.inlineObjects)}` },
      }),
      tabTree(client, documentId),
    ]);
    const data = (result.data ?? {}) as TabContent & { documentId?: unknown; title?: unknown };
    const tabs = "tabs" in tree ? tree.tabs : undefined;
    const one = readOneTab(data, args, tabs?.[0] ? idOf(tabs[0]) : undefined, { documentId: data.documentId, title: data.title });
    return {
      ...one.answer,
      text: one.text,
      coverage: {
        ...(tabs ? { tabs: tabsCoverage(tabs, tabs.slice(0, 1)) } : { unavailable: unavailable("tab list", (tree as { failed: unknown }).failed) }),
        ...one.coverage,
      },
    };
  }

  // A read of every tab returns no image details, whoever asks.
  const content = tabContentFields(args.inlineObjects && args.tab !== "all");
  const result = await client.api("docs", "documents", "get", {
    params: { documentId, includeTabsContent: true, fields: `documentId,title,${inEveryTab(`${TAB_PROPS},documentTab(${content})`)}` },
  });
  const data = (result.data ?? {}) as { documentId?: unknown; title?: unknown; tabs?: Tab[] };
  const all = flatten(data.tabs);

  if (args.tab !== "all") {
    const tab = findTab(args.tool, all, args.tab);
    const content = tab.documentTab ?? {};
    const one = readOneTab(content, args, idOf(tab), { documentId: data.documentId, title: data.title });
    return {
      ...one.answer,
      text: one.text,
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
