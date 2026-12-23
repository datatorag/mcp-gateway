export const MAX_RESPONSE_SIZE = 900_000; // ~900KB, under MCP's 1MB limit

/** The default answer budget of a content read, in characters of the content
 * it returns (GWS step 2). Below the 900KB cap, so a default read also fits a
 * context window. A reader that reaches it stops at a boundary of its own (a
 * paragraph, a whole table row, a tab) and says in `coverage.next` how to
 * continue; nothing is cut silently. The 900KB cap stays the last resort. */
export const ANSWER_BUDGET = 100_000;

/** How an answer's JSON is written. "compact" has no indentation: the same
 * keys and types, about 45% smaller for tables, and no different to a caller
 * that parses it (GWS step 2). Opted into per answer, so a tool that does not
 * ask keeps the indented form. */
export type JsonStyle = "pretty" | "compact";

export function toJson(data: unknown, style: JsonStyle = "pretty"): string {
  return style === "compact" ? JSON.stringify(data) : JSON.stringify(data, null, 2);
}

export function textResponse(text: string) {
  return {
    content: [{ type: "text" as const, text }],
  };
}

/**
 * The answer with the aliases a call used named in it (SCRUM-456), so the
 * caller learns the tool's own word. Merged into a JSON object answer as
 * `aliased`; any other answer gets a line of its own after it.
 */
export function withAliased<T extends { content: Array<{ type: string; text?: string }> }>(
  result: T,
  aliased: Record<string, string>
): T {
  if (Object.keys(aliased).length === 0) return result;
  const merged = withFields(result, { aliased });
  if (merged) return merged;
  // Not JSON (text, or a truncated body): the note goes on a line of its own.
  const words = Object.entries(aliased).map(([alias, canonical]) => `"${alias}" was read as "${canonical}"`).join("; ");
  return { ...result, content: [...result.content, { type: "text", text: `Note: ${words}.` }] };
}

/** The answer with `fields` added after its own keys, when its first part is
 * a JSON object; null when it is not (text, or a body cut at the size cap). */
export function withFields<T extends { content: Array<{ type: string; text?: string }> }>(
  result: T,
  fields: Record<string, unknown>
): T | null {
  const [first, ...rest] = result.content;
  if (first?.type !== "text" || typeof first.text !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(first.text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const merged = JSON.stringify({ ...(parsed as Record<string, unknown>), ...fields }, null, 2);
    return { ...result, content: [{ ...first, text: merged }, ...rest] };
  } catch {
    return null;
  }
}

/** The size cap on one answer's text: the text cut at 900KB with a marker,
 * and whether it was cut (the `truncated` a coverage block reports). */
export function capText(text: string): { text: string; truncated: boolean } {
  if (text.length <= MAX_RESPONSE_SIZE) return { text, truncated: false };
  return { text: text.slice(0, MAX_RESPONSE_SIZE) + "\n\n... [truncated — response exceeded 900KB]", truncated: true };
}

export function jsonResponse(data: unknown, style: JsonStyle = "pretty") {
  return textResponse(capText(toJson(data, style)).text);
}

/** Slice text to maxChars, appending a marker that reports how much was cut.
 * Shared marker convention for per-field truncation (gmail_read max_body_chars,
 * calendar_list_events max_description_chars). */
export function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n…[truncated ${
    text.length - maxChars
  } of ${text.length} chars]`;
}

/* SCRUM-283. Flattening used two regexes whose cost is the NUMBER of match
 * attempts, not backtracking within one: `/<[^>]+>/g` re-scans to the end of
 * the input from every `<` that never closes, and the lazy
 * `<(style|script)[\s\S]*?<\/\1>` does the same from every unclosed block.
 * Both are quadratic on such markup. That is reachable from `gmail_read` over
 * a message's `text/html` part — supplied by whoever sent the mail — on a
 * process serving every session from one event loop, so one inbound email
 * could stall every tenant.
 *
 * Replaced by two forward-only passes. They stay SEPARATE AND SEQUENTIAL
 * because the originals were: blocks are removed from the whole string first,
 * and only then are tags stripped from the RESULT, so a tag boundary can be
 * formed by the first pass's removal. Interleaving them into one walk changes
 * the output on inputs like `<div <style>x</style>`, which a differential
 * corpus against the old implementation catches immediately. */

/** Remove `<style>`/`<script>` blocks, as `/<(style|script)[\s\S]*?<\/\1>/gi`
 * did. Matching is case-insensitive and the tag name is a prefix rather than a
 * whole word, exactly as that pattern behaved, so `<styles>a</style>` is one
 * block. Once a closing tag no longer exists ahead, no later opening of that
 * name can match either, which is what stops the scan re-searching per start
 * and keeps this linear. */
function removeBlocks(html: string): string {
  // ASCII-ONLY folding, for two independent reasons, and the first is a bug
  // this had: `toLowerCase()` is not length-preserving — U+0130 (Turkish
  // capital dotted I) becomes two code units — so once one appears, every
  // offset found in the folded copy and applied to the original is shifted and
  // the rewrite cuts in the wrong place. U+0130 is the ONLY BMP character that
  // does this, which is exactly why it survives casual testing.
  //
  // The second reason is that ASCII folding is also what the pattern being
  // replaced actually did: a non-unicode `/i` regex refuses to canonicalise a
  // non-ASCII character whose case pair is ASCII, so U+017F and U+0131 never
  // matched `s` or `i` there either. Folding the full range would have been
  // wrong even with the lengths preserved.
  const lower = html.replace(/[A-Z]/g, (c) => c.toLowerCase());
  const out: string[] = [];
  const exhausted = { style: false, script: false };
  let at = 0;
  let cursor = 0;

  while (at < html.length) {
    const open = lower.indexOf("<", at);
    if (open === -1) break;

    const tag = lower.startsWith("<style", open)
      ? "style"
      : lower.startsWith("<script", open)
        ? "script"
        : undefined;
    if (!tag || exhausted[tag]) {
      at = open + 1;
      continue;
    }

    const close = lower.indexOf(`</${tag}>`, open);
    if (close === -1) {
      exhausted[tag] = true;
      at = open + 1;
      continue;
    }
    const end = close + tag.length + 3;
    out.push(html.slice(cursor, open), " ");
    cursor = end;
    at = end;
  }

  out.push(html.slice(cursor));
  return out.join("");
}

/** Strip every tag, as `/<[^>]+>/g` did: `<`, at least one non-`>`, then `>`.
 * A bare `<>` is therefore not a tag and an unclosed trailing `<` stays
 * literal, which this reproduces exactly. */
function stripTags(html: string): string {
  const out: string[] = [];
  let at = 0;
  let cursor = 0;

  while (at < html.length) {
    const open = html.indexOf("<", at);
    if (open === -1) break;
    const close = html.indexOf(">", open);
    if (close === -1) break;
    if (close === open + 1) {
      at = open + 1;
      continue;
    }
    out.push(html.slice(cursor, open), " ");
    cursor = close + 1;
    at = close + 1;
  }

  out.push(html.slice(cursor));
  return out.join("");
}

/** The link targets the text-with-links view keeps: web and mail links. A
 * script, an in-page anchor, or a part of the message (`cid:`) is not a
 * place a reader can go. */
const KEPT_TARGET = /^(https?:|mailto:)/i;
/** An `a` start tag, and the `href` in it, read from one tag's text (the part
 * between `<` and `>`). Each runs over that one tag, once. */
const ANCHOR_START = /^a\s/i;
const HREF = /\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i;

/** `stripTags`, with each link's target written after the link's text as
 * "text (url)": once when the text is the target itself, alone when the link
 * has no text (an image link). The same forward walk over the same tags, so
 * it stays linear: a tag is read once, and a link's text is joined once, at
 * its close. */
function stripTagsKeepingLinks(html: string): string {
  const out: string[] = [];
  let at = 0;
  let cursor = 0;
  let link: { target: string; from: number } | undefined;

  while (at < html.length) {
    const open = html.indexOf("<", at);
    if (open === -1) break;
    const close = html.indexOf(">", open);
    if (close === -1) break;
    if (close === open + 1) {
      at = open + 1;
      continue;
    }
    out.push(html.slice(cursor, open));
    const tag = html.slice(open + 1, close);
    if (ANCHOR_START.test(tag)) {
      const m = HREF.exec(tag);
      const target = (m?.[1] ?? m?.[2] ?? m?.[3] ?? "").trim();
      out.push(" ");
      link = KEPT_TARGET.test(target) ? { target, from: out.length } : undefined;
    } else if (link && /^\/a\s*$/i.test(tag)) {
      const text = out.slice(link.from).join("").replace(/\s+/g, " ").trim();
      const kept = text === "" ? link.target : text === link.target ? "" : ` (${link.target})`;
      out.push(kept, " ");
      link = undefined;
    } else {
      out.push(" ");
    }
    cursor = close + 1;
    at = close + 1;
  }

  out.push(html.slice(cursor));
  return out.join("");
}

export function stripHtml(html: string): string {
  return decodeAndCollapse(stripTags(removeBlocks(html)));
}

/** The text `stripHtml` gives, with each web or mail link's target kept after
 * its text as "text (url)". `stripHtml` itself is unchanged by it. */
export function stripHtmlKeepingLinks(html: string): string {
  return decodeAndCollapse(stripTagsKeepingLinks(removeBlocks(html)));
}

/** The character a numeric entity names, or the entity as written when no
 * such character exists. String.fromCodePoint throws there, and the text is
 * whatever a sender wrote. */
function codePointOr(entity: string, codePoint: number): string {
  return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : entity;
}

/** Entities decoded and spacing collapsed, after the tags are gone. */
function decodeAndCollapse(text: string): string {
  return text
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (entity, n) => codePointOr(entity, Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (entity, n) => codePointOr(entity, parseInt(n, 16)))
    .replace(/&shy;/g, "")
    // Collapse spacing/invisible chars common in marketing-email preheaders
    // (en/em/figure spaces, zero-width space, soft hyphen, grapheme joiner)
    .replace(/[ \t\u2000-\u200B\u00AD\u034F]+/g, " ")
    .replace(/\s*\n\s*/g, "\n")
    .trim();
}

export function deleteResponse(entityName: string) {
  return textResponse(`${entityName} deleted successfully.`);
}
