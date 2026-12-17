import type { GwsClient } from "../gws-client.js";
import type { CoverageParts, SkippedCounts } from "../tools/coverage.js";
import { MAX_RESPONSE_SIZE } from "../tools/response.js";

/* The deck reader (GWS step 2): one reader for a Google Slides presentation,
 * and for a PowerPoint file through its converted copy, called by slides_get
 * and by drive_read_file. It returns the slides and their coverage from the
 * same pass, so the two tools cannot drift.
 *
 * WHAT A SLIDE RETURNS. The keys it always had, exactly as before and first:
 * `objectId`, `placeholder_map` (top-level placeholders), and `elements`,
 * the placeholder and text shapes ({objectId, placeholderType?, text?}, text
 * raw) and nothing else, so a caller sending insertText to each element's id
 * never reaches a table. Then the new keys: `n` (1-based), `notes` (the
 * speaker notes shape's text, "" when none), `images` (pictures on the slide,
 * inside groups too), `tables` (each {objectId, position, table: [[cell
 * text]]}, rows in order, every cell kept, an empty one as "") and `groups`
 * (each {objectId, position, group: [children]}, the children written as
 * elements are, a table or group inside as {objectId, table} or
 * {objectId, group}). `position` is the element's place in the slide's page
 * elements, counting from 1. Cell and notes text drop the last paragraph's
 * newline. Pictures, linked charts, and videos are not returned; coverage
 * counts them.
 *
 * COVERAGE COUNTS keep origin/main's meaning: `images`, `charts`, and
 * `videos` count top-level elements left out, a group counted once with
 * what is inside it. Inside a group that is returned, what is left out is
 * counted under `images_in_groups`, `charts_in_groups`, and
 * `videos_in_groups`.
 *
 * Read from presentations.get with no fields mask, as before: the notes page
 * comes with it, and the layouts and masters in the raw answer (about 355,000
 * characters on a new deck) are trimmed here, never passed on. The deck's txt
 * export is not used: it flattens a table to one cell per line.
 *
 * HOW MUCH. A read returns its whole range (the deck by default) up to the
 * 900KB answer cap; the 100,000-character answer budget does not apply,
 * because a slide read always returned the whole deck. The cap holds exactly
 * what capText sees: the data as the tool writes it (the caller passes its
 * answer's shape), without the coverage block, which is attached outside the
 * cap as it always was; no reserve. So a deck that came back whole before
 * still does.
 *
 * A call made the old way (no start_slide or end_slide) puts old content
 * first: as many slides as fit in their old form (origin/main's slide
 * exactly, with no new key), then, slide by slide in order, the new content
 * of each while the answer fits. Old forms are measured as the tool writes
 * them, compact; origin/main wrote drive_read_file compact and slides_get
 * pretty, so any deck it returned whole fits here in old form. So a deck whose old answer fitted still returns every old element in
 * its first answer. Slides that came in old form only are named in
 * coverage.slides.outline_only, and next (at the first of them) returns them
 * again in full: old content first wins over no repeats. A ranged call, as
 * next makes, returns whole slides in full while they fit, so pages joined by
 * next never repeat a slide.
 *
 * `truncated` is true only when old content of a slide in the range is left
 * out. A slide whose full form passes the cap on its own comes in old form,
 * named in coverage.full_form_too_large, and next moves past it, so no next
 * equals the arguments of the call it answers. */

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

/** A table or group inside a group, rendered with what is inside it;
 * undefined otherwise. */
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

const KINDS = [
  "tables",
  "groups",
  "images",
  "charts",
  "notes",
  "videos",
  "images_in_groups",
  "charts_in_groups",
  "videos_in_groups",
] as const;
type Counts = Record<(typeof KINDS)[number], number>;

/** One slide in its two forms, as the JSON each takes in the answer, with
 * what each leaves out. The outline form is origin/main's slide exactly; its
 * counts are origin/main's (a table, group, picture, chart, or video on the
 * slide, counted once each, and notes that hold text). */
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
  const outline = outlineSlide(slide);
  // Tables and groups beside elements, never in them, each with its place in
  // the slide's page elements.
  const tables: unknown[] = [];
  const groups: unknown[] = [];
  top.forEach((el, i) => {
    const rendered = el.table || el.elementGroup ? (containerElement(el) as Record<string, unknown>) : undefined;
    if (!rendered) return;
    const { objectId, ...rest } = rendered;
    (el.table ? tables : groups).push({ objectId, position: i + 1, ...rest });
  });
  const notes = trimmed(speakerNotes(slide));
  const deep = deepCounts(top);
  const full = { ...outline, n, notes, images: deep.images, tables, groups };
  const zero = { images_in_groups: 0, charts_in_groups: 0, videos_in_groups: 0 };
  const outlineLeft: Counts = { tables: 0, groups: 0, images: 0, charts: 0, notes: notes.trim() ? 1 : 0, videos: 0, ...zero };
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
    // In full form the groups are returned: top-level pictures, charts, and
    // videos keep origin/main's keys, and those inside groups get their own.
    fullLeft: {
      tables: 0,
      groups: 0,
      images: outlineLeft.images,
      charts: outlineLeft.charts,
      notes: 0,
      videos: outlineLeft.videos,
      images_in_groups: deep.images - outlineLeft.images,
      charts_in_groups: deep.charts - outlineLeft.charts,
      videos_in_groups: deep.videos - outlineLeft.videos,
    },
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

  const count = forms.length;
  const oldWay = !ranged;

  // Running sums, so a plan's size and counts cost no walk over the slides.
  const sums = (pick: (f: SlideForms) => number) => {
    const out = [0];
    for (const f of forms) out.push(out[out.length - 1] + pick(f));
    return out;
  };
  const outlineChars = sums((f) => f.outline.length);
  const fullChars = sums((f) => f.full.length);
  const outlineLeft = Object.fromEntries(KINDS.map((kind) => [kind, sums((f) => f.outlineLeft[kind])]));
  const fullLeft = Object.fromEntries(KINDS.map((kind) => [kind, sums((f) => f.fullLeft[kind])]));

  /* A plan: the answer holds slides 0..m-1, those before k in full, the rest
   * in their old form. `lead` says slide 0's full form passes the cap on its
   * own, so it is in old form in every plan and named in coverage. */
  const isFull = (i: number, k: number, lead: boolean) => i < k && !(lead && i === 0);
  /** A sum over the plan's slides of the full or old form's value. */
  const planSum = (m: number, k: number, lead: boolean, full: number[], old: number[]) => {
    const kk = Math.min(k, m);
    let total = full[kk] + (old[m] - old[kk]);
    if (lead && kk > 0) total += old[1] - full[1];
    return total;
  };

  const partsFor = (m: number, k: number, lead: boolean): CoverageParts => {
    const skipped: SkippedCounts = Object.fromEntries(
      KINDS.map((kind) => [kind, planSum(m, k, lead, fullLeft[kind], outlineLeft[kind])])
    );
    const parts: CoverageParts = { skipped };
    const endSlide = first + m - 1;
    const next = k < count ? { start_slide: first + k, ...(end !== undefined ? { end_slide: end } : {}) } : undefined;
    if (ranged || next || lead) {
      parts.slides = {
        total,
        start_slide: first,
        end_slide: endSlide,
        ...(k < m ? { outline_only: { start_slide: first + k, end_slide: endSlide } } : {}),
      };
      parts.rangePartial = first > 1 || endSlide < total;
    }
    if (lead) parts.full_form_too_large = { start_slide: first };
    if (next) parts.next = next;
    // Truncated only when old content of a slide in the range is not in the
    // answer; new content held for the next call is carried by next and
    // outline_only, not by truncated.
    if (m < count) parts.cut = true;
    return parts;
  };

  /* The cap holds exactly what capText sees: the data as the tool writes it
   * (its own shape), without the coverage block, which coveredResponse
   * attaches outside the cap, as it always has. At a stop the only part of
   * the data that changes is the slides themselves (which, and in which
   * form); next, outline_only, and full_form_too_large live in coverage. So
   * the size is the shape's envelope, the slides, and their commas. */
  const envelope = JSON.stringify(shape(meta, [])).length;
  const sizeOf = (m: number, k: number, lead: boolean) =>
    envelope + planSum(m, k, lead, fullChars, outlineChars) + Math.max(0, m - 1);
  const fits = (m: number, k: number, lead: boolean) => sizeOf(m, k, lead) <= MAX_RESPONSE_SIZE;

  // Slide 0 is the one slide every call returns. When its full form passes
  // the cap alone, it comes in old form, so that next moves past it and no
  // call answers with its own arguments.
  const lead = count > 0 && !fits(1, 1, false);
  let m = Math.min(1, count);
  let k: number;
  if (oldWay) {
    // A call made the old way: old content first. As many slides in old form
    // as fit, then the new content of each, in order, while the answer fits.
    const from = lead ? 1 : 0;
    while (m < count && fits(m + 1, from, lead)) m++;
    k = from;
    while (k < m && fits(m, k + 1, lead)) k++;
  } else {
    // A range (start_slide or end_slide, as next gives them): whole slides in
    // full while they fit, so pages joined by next never repeat a slide.
    while (m < count && fits(m + 1, m + 1, lead)) m++;
    k = m;
  }

  const slides = forms.slice(0, m).map((f, i) => JSON.parse(isFull(i, k, lead) ? f.full : f.outline) as unknown);
  return { data: shape(meta, slides), slides, coverage: partsFor(m, k, lead) };
}
