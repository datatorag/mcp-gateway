import type { GwsClient } from "../gws-client.js";
import type { CoverageParts, SkippedCounts } from "../tools/coverage.js";
import { MAX_RESPONSE_SIZE } from "../tools/response.js";

/* The deck reader (GWS step 2): one reader for a Google Slides presentation,
 * and for a PowerPoint file through its converted copy, called by slides_get
 * and by drive_read_file. It returns the slides and their coverage from the
 * same pass, so the two tools cannot drift.
 *
 * WHAT A SLIDE RETURNS. The keys it always had, unchanged and first:
 * `objectId`, `placeholder_map` (top-level placeholders), and `elements`,
 * whose leading entries are the placeholder and text shapes exactly as
 * before ({objectId, placeholderType?, text?}, text raw). After them, in
 * page order, each table as {objectId, table: [[cell text]]} (rows in order,
 * every cell kept, an empty one as "") and each group as
 * {objectId, group: [children]}, the children rendered by the same rules, so
 * text inside groups comes back. Then `n` (1-based), `notes` (the speaker
 * notes shape's text, "" when none) and `images` (pictures on the slide,
 * inside groups too). Cell and notes text drop the last paragraph's newline.
 * Pictures, linked charts, and videos are counted in coverage.skipped and
 * not returned.
 *
 * Read from presentations.get with no fields mask, as before: the notes page
 * comes with it, and the layouts and masters in the raw answer (about 355,000
 * characters on a new deck) are trimmed here, never passed on. The deck's txt
 * export is not used: it flattens a table to one cell per line.
 *
 * HOW MUCH. A read returns its whole range (the deck by default) up to the
 * 900KB answer cap; the 100,000-character answer budget does not apply,
 * because a slide read always returned the whole deck. Under the cap the old
 * content goes first: as many slides as fit in their old form (the old keys
 * and `n`), then, slide by slide in order, the new content of each, while the
 * answer still fits. So a deck whose old answer fitted still returns every
 * old element in its first answer. The cap is held as the document reader
 * holds it: against the tool's real answer without its coverage block (the
 * caller passes its answer's shape), so no reserve is held. A stop says
 * `truncated`, and coverage.next is {start_slide} (with the
 * caller's end_slide) at the first slide not returned in full. Old content
 * first wins over no repeats: a slide in coverage.slides.outline_only came
 * with its old keys only and is returned again, in full, by that call. */

interface TextContent {
  textElements?: Array<{ textRun?: { content?: string } }>;
}
interface PageElement {
  objectId?: string;
  shape?: { placeholder?: { type?: string }; text?: TextContent };
  table?: { tableRows?: Array<{ tableCells?: Array<{ text?: TextContent }> }> };
  elementGroup?: { children?: PageElement[] };
  image?: unknown;
  sheetsChart?: unknown;
  video?: unknown;
}
export interface Slide {
  objectId?: string;
  pageElements?: PageElement[];
  slideProperties?: {
    notesPage?: {
      notesProperties?: { speakerNotesObjectId?: string };
      pageElements?: PageElement[];
    };
  };
}

/** What the caller asked for. `tool` names the tool in a refusal. */
export interface DeckReadArgs {
  tool: string;
  start?: unknown;
  end?: unknown;
}

/** A read the caller asked for that the deck cannot serve: a slide number
 * that is not one, or past the deck's end. The caller's mistake; typed so a
 * PowerPoint file's conversion does not reword it as a failed conversion. */
export class DeckArgumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeckArgumentError";
  }
}

const isSlideNumber = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 1;

/** Refusals that need no call. */
export function checkDeckArgs(args: DeckReadArgs): { start?: number; end?: number } {
  const { tool, start, end } = args;
  for (const [name, v] of [["start_slide", start], ["end_slide", end]] as const) {
    if (v !== undefined && !isSlideNumber(v)) {
      throw new DeckArgumentError(`${tool}: ${name} is a slide number, 1 or more.`);
    }
  }
  const s = start as number | undefined;
  const e = end as number | undefined;
  if (s !== undefined && e !== undefined && s > e) {
    throw new DeckArgumentError(`${tool}: start_slide (${s}) is after end_slide (${e}).`);
  }
  return { start: s, end: e };
}

/* ---------- one slide ---------- */

const textOf = (t: TextContent | undefined) => (t?.textElements ?? []).map((te) => te.textRun?.content ?? "").join("");
/** Text without its last paragraph's newline, for a cell or the notes. */
const trimmed = (t: TextContent | undefined) => textOf(t).replace(/\n$/, "");

type OutlineElement = { objectId?: string; placeholderType?: string; text?: string };

/** A placeholder or text shape as the outline has always written it, or
 * undefined for anything else. */
function outlineElement(el: PageElement): OutlineElement | undefined {
  if (!(el.shape?.placeholder || el.shape?.text?.textElements?.length)) return undefined;
  const result: OutlineElement = { objectId: el.objectId };
  if (el.shape?.placeholder?.type) result.placeholderType = el.shape.placeholder.type;
  const text = textOf(el.shape?.text);
  if (text) result.text = text;
  return result;
}

/** A table or group, rendered with what is inside it; undefined otherwise. */
function containerElement(el: PageElement): unknown {
  if (el.table) {
    return { objectId: el.objectId, table: (el.table.tableRows ?? []).map((r) => (r.tableCells ?? []).map((c) => trimmed(c.text))) };
  }
  if (el.elementGroup) {
    const group = (el.elementGroup.children ?? []).map((c) => outlineElement(c) ?? containerElement(c)).filter((c) => c !== undefined);
    return { objectId: el.objectId, group };
  }
  return undefined;
}

/** Pictures, charts, and videos at any depth of a list of elements. */
function deepCounts(els: PageElement[] | undefined, into = { images: 0, charts: 0, videos: 0 }) {
  for (const el of els ?? []) {
    if (el.image) into.images++;
    if (el.sheetsChart) into.charts++;
    if (el.video) into.videos++;
    deepCounts(el.elementGroup?.children, into);
  }
  return into;
}

function speakerNotes(slide: Slide): TextContent | undefined {
  const page = slide.slideProperties?.notesPage;
  const id = page?.notesProperties?.speakerNotesObjectId;
  if (!id) return undefined;
  return (page?.pageElements ?? []).find((el) => el.objectId === id)?.shape?.text;
}

const KINDS = ["tables", "groups", "images", "charts", "notes", "videos"] as const;
type Counts = Record<(typeof KINDS)[number], number>;

/** One slide in its two forms, as the JSON each takes in the answer, with
 * what each leaves out. The outline form is the old answer's slide and `n`;
 * its counts are the old ones (a table, group, picture, chart, or video on
 * the slide, counted once each, and notes that hold text). */
interface SlideForms {
  outline: string;
  full: string;
  outlineLeft: Counts;
  fullLeft: Counts;
}

/** A slide as the outline has always written it: objectId, placeholder_map
 * (top-level placeholders), and its placeholder and text elements. Also
 * slides_create's answer. */
export function outlineSlide(slide: Slide) {
  const elements = (slide.pageElements ?? []).map(outlineElement).filter((e): e is OutlineElement => e !== undefined);
  const placeholderMap: Record<string, string> = {};
  for (const el of elements) {
    if (el.placeholderType && el.objectId) placeholderMap[el.placeholderType] = el.objectId;
  }
  return { objectId: slide.objectId, placeholder_map: placeholderMap, elements };
}

function slideForms(slide: Slide, n: number): SlideForms {
  const top = slide.pageElements ?? [];
  const { objectId, placeholder_map: placeholderMap, elements } = outlineSlide(slide);
  const containers = top.map(containerElement).filter((e) => e !== undefined);
  const notes = trimmed(speakerNotes(slide));
  const deep = deepCounts(top);
  const outline = { objectId, placeholder_map: placeholderMap, elements, n };
  const full = { objectId, placeholder_map: placeholderMap, elements: [...elements, ...containers], n, notes, images: deep.images };
  const outlineLeft: Counts = { tables: 0, groups: 0, images: 0, charts: 0, notes: notes.trim() ? 1 : 0, videos: 0 };
  for (const el of top) {
    if (el.table) outlineLeft.tables++;
    if (el.elementGroup) outlineLeft.groups++;
    if (el.image) outlineLeft.images++;
    if (el.sheetsChart) outlineLeft.charts++;
    if (el.video) outlineLeft.videos++;
  }
  return {
    outline: JSON.stringify(outline),
    full: JSON.stringify(full),
    outlineLeft,
    fullLeft: { tables: 0, groups: 0, images: deep.images, charts: deep.charts, notes: 0, videos: deep.videos },
  };
}

/* ---------- the reader ---------- */

export interface DeckMeta {
  presentationId: unknown;
  title: unknown;
}

/** The answer a read becomes, built from its slides, as the document
 * reader's AnswerShape is built from its text: the reader measures the real
 * envelope from it (everything in the answer but the slides), so the size cap
 * is held exactly, with no fixed reserve. The caller's answer is this same
 * object; the reader returns it as `data`. */
export type DeckShape = (meta: DeckMeta, slides: unknown[]) => Record<string, unknown>;

export interface DeckRead {
  data: Record<string, unknown>;
  slides: unknown[];
  coverage: CoverageParts;
}

/** Reads a deck. Throws DeckArgumentError on a range it cannot serve. */
export async function readDeck(client: GwsClient, presentationId: unknown, args: DeckReadArgs, shape: DeckShape): Promise<DeckRead> {
  const { start, end } = checkDeckArgs(args);
  const result = await client.api("slides", "presentations", "get", { params: { presentationId } });
  const raw = (result.data ?? {}) as { presentationId?: unknown; title?: unknown; slides?: Slide[] };
  const meta: DeckMeta = { presentationId: raw.presentationId, title: raw.title };
  const all = raw.slides ?? [];
  const total = all.length;
  const first = start ?? 1;
  if (first > Math.max(total, 1)) {
    throw new DeckArgumentError(`${args.tool}: start_slide is ${first}, and the presentation has ${total} slide${total === 1 ? "" : "s"}.`);
  }
  const last = Math.min(end ?? total, total);
  const forms = all.slice(first - 1, last).map((s, i) => slideForms(s, first + i));
  const ranged = start !== undefined || end !== undefined;

  /** Coverage for an answer holding `m` slides, the first `k` in full. */
  const partsFor = (m: number, k: number): CoverageParts => {
    const skipped: SkippedCounts = Object.fromEntries(KINDS.map((kind) => [kind, 0]));
    forms.slice(0, m).forEach((f, i) => {
      const left = i < k ? f.fullLeft : f.outlineLeft;
      for (const kind of KINDS) skipped[kind] += left[kind];
    });
    const endSlide = first + m - 1;
    const stopped = k < forms.length;
    const parts: CoverageParts = { skipped };
    if (ranged || stopped) {
      parts.slides = {
        total,
        start_slide: first,
        end_slide: endSlide,
        ...(k < m ? { outline_only: { start_slide: first + k, end_slide: endSlide } } : {}),
      };
      parts.rangePartial = first > 1 || endSlide < total;
    }
    if (stopped) {
      parts.cut = true;
      parts.next = { start_slide: first + k, ...(end !== undefined ? { end_slide: end } : {}) };
    }
    return parts;
  };

  // The cap is held against the answer without its coverage block, as the
  // document reader holds it and as the old answer was checked: the
  // envelope is the real one (the answer with no slides), and each slide
  // adds its own JSON and a comma.
  const envelope = JSON.stringify(shape(meta, [])).length;
  const comma = (count: number) => (count > 0 ? 1 : 0);

  // Old content first: as many slides in their outline form as fit (the
  // first always goes, so every call moves the read on), then the new
  // content of each in order while the answer still fits.
  let m = Math.min(1, forms.length);
  let size = envelope + (m ? forms[0].outline.length : 0);
  while (m < forms.length && size + comma(m) + forms[m].outline.length <= MAX_RESPONSE_SIZE) {
    size += comma(m) + forms[m].outline.length;
    m++;
  }
  let k = 0;
  while (k < m && size - forms[k].outline.length + forms[k].full.length <= MAX_RESPONSE_SIZE) {
    size += forms[k].full.length - forms[k].outline.length;
    k++;
  }

  const slides = forms.slice(0, m).map((f, i) => JSON.parse(i < k ? f.full : f.outline) as unknown);
  return { data: shape(meta, slides), slides, coverage: partsFor(m, k) };
}
