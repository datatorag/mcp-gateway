import { Parser } from "htmlparser2";

/**
 * The words of a text, and which of them a person reading it would not see.
 *
 * Two ways of hiding are read: markup that draws nothing, and characters that
 * draw nothing. It says what was hidden and judges nothing: a newsletter
 * hides its preview line the same way. It reads inline styles and not style
 * sheets, so a text hidden by a class counts as seen. Either way its words
 * are returned.
 *
 * `source` is what an agent handed the HTML reads and a person is not shown:
 * comments, an image's text, a sentence in an attribute, a tag, or a style
 * sheet. It is apart from `hidden` because nearly every newsletter has some.
 */
export type Words = { seen: string; hidden: string; source: string };

/** Long enough to tell somebody to do something. An id, an address, a link,
 * or a person's name is not. Scripts without spaces are counted in letters. */
export const isSentence = (value: string): boolean => value.trim().split(/\s+/, 4).length === 4 || /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]{8}/.test(value);

/** Draws nothing, and nothing inside can undo it. */
const GONE =
  /display:none|opacity:0(?:\.0+)?(?![.\d])|max-height:0(?![.\d])|(?:^|;)(?:height|width):0(?![.\d])|text-indent:-\d{3,}|(?:^|;)(?:left|top):-\d{4,}/;
/** Each of these an element inside can set again. */
const FONT_SIZE = /(?:^|;)font-size:([\d.]+)|(?:^|;)font:([\d.]+)(?:px|pt|em|rem|%)?[/ ]/;
const VISIBILITY = /(?:^|;)visibility:([a-z]+)/;
const COLOR = /(?:^|;)color:([^;!]+)/;
const BACKGROUND = /(?:^|;)background(?:-color|-image)?:([^;!]+)/;
const NO_BACKGROUND = new Set(["transparent", "none", "inherit", "initial"]);

/** White or nearly, or see-through: nothing to see on a white page. */
function faint(color: string): boolean {
  if (color === "white" || color === "transparent" || /^rgba\(.*,0(?:\.0+)?\)$/.test(color)) return true;
  const hex = /^#([\da-f]{3}|[\da-f]{6})$/.exec(color)?.[1];
  const parts = hex ? (hex.length === 3 ? [...hex].map((c) => c + c) : (hex.match(/../g) ?? [])).map((c) => parseInt(c, 16)) : /^rgb\((\d+),(\d+),(\d+)\)$/.exec(color)?.slice(1).map(Number);
  return parts !== undefined && parts.every((part) => part >= 0xf0);
}

const BLOCK = new Set(["address", "article", "blockquote", "br", "div", "dd", "dt", "footer", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hr", "li", "ol", "p", "pre", "section", "table", "td", "th", "tr", "ul"]);
/** Attributes whose text a person is shown in place of something, or never. */
const SPOKEN = new Set(["alt", "title", "aria-label", "placeholder", "summary"]);

/** A text without its `/* comments *\/`, and the comments, one that never
 * closes among them. One pass: no pattern, because a pattern looks for a
 * closing mark from every opening one. */
function comments(text: string): { without: string; inside: string[] } {
  const without: string[] = [];
  const inside: string[] = [];
  let at = 0;
  for (;;) {
    const start = text.indexOf("/*", at);
    without.push(text.slice(at, start === -1 ? undefined : start));
    if (start === -1) break;
    const end = text.indexOf("*/", start + 2);
    inside.push(text.slice(start + 2, end === -1 ? undefined : end));
    if (end === -1) break;
    at = end + 2;
  }
  return { without: without.join(""), inside };
}

type Level = { gone: boolean; small: boolean; invisible: boolean; faint: boolean; painted: boolean; code: boolean };
const PAGE: Level = { gone: false, small: false, invisible: false, faint: false, painted: false, code: false };

/** Deeper than any real page. Past it the rest is read without its styles:
 * the parser looks through every open element for each closing one, so a
 * deep enough page would take it minutes. */
const MAX_OPEN = 1_000;
const SLICE = 4_096;

const tidy = (text: string): string =>
  text
    .replace(/[ \t\u00a0\u200c\u00ad\u034f]+/g, " ")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .join("\n");

/** HTML as words. A comment is read as HTML once; one inside it as text. */
export function wordsOfHtml(html: string, inComment = false): Words {
  const seen: string[] = [];
  const hidden: string[] = [];
  const source: string[] = [];
  /** A style sheet's text, which comes in pieces. */
  let code: string[] = [];
  const open: Level[] = [PAGE];
  const line = () => void (seen.push("\n"), hidden.push("\n"));
  const aside = (text: string) => void source.push("\n", text, "\n");
  const readCode = () => {
    const { without, inside } = comments(code.join(""));
    inside.forEach(aside);
    without.split(/[{};]/).filter(isSentence).forEach(aside);
    code = [];
  };
  /** Up to where the parser has said what it read. What it passes over in
   * silence (words in a closing tag, a tag that never ends) is read as it
   * stands. */
  let done = 0;
  const passedOver = (to?: number) => {
    const words = withoutBrackets(html.slice(done, to));
    if (isSentence(words)) aside(words);
  };
  const reached = (textLength?: number) => {
    if (parser.endIndex < done) return;
    // The parser counts a closing tag to the end of its name, so what comes
    // next seems to start there, with the rest of that tag before it.
    const at = Math.max(parser.startIndex, done);
    const start = textLength !== undefined ? parser.endIndex + 1 - textLength : html[at] === "<" ? at : html.indexOf(">", at) + 1 || parser.endIndex + 1;
    if (start > done) passedOver(start);
    done = parser.endIndex + 1;
  };
  /** The attributes of the tag being read, every one: the parser's own list
   * keeps one of each name. */
  let given: [string, string][] = [];
  const parser: Parser = new Parser({
    onattribute(name, value) {
      given.push([name, value]);
    },
    onprocessinginstruction(_name, text) {
      reached();
      if (isSentence(text)) aside(withoutBrackets(text));
    },
    onopentag(name, attributes) {
      reached();
      const above = open[open.length - 1];
      const styles = comments(attributes.style ?? "");
      styles.inside.forEach(aside);
      const style = styles.without.toLowerCase().replace(/\s+/g, " ").replace(/ ?([:;,(]) ?/g, "$1");
      const size = FONT_SIZE.exec(style);
      const visibility = VISIBILITY.exec(style)?.[1];
      const color = COLOR.exec(style)?.[1].trim() ?? attributes.color?.toLowerCase().trim();
      const background = BACKGROUND.exec(style)?.[1].trim() ?? attributes.bgcolor?.toLowerCase().trim();
      open.push({
        gone: above.gone || "hidden" in attributes || GONE.test(style),
        small: size ? Number(size[1] ?? size[2]) < 2 : above.small,
        invisible: visibility === undefined ? above.invisible : visibility === "hidden" || visibility === "collapse",
        faint: color === undefined ? above.faint : faint(color),
        painted: attributes.background ? true : background === undefined || NO_BACKGROUND.has(background) ? above.painted : !faint(background),
        code: above.code || name === "style" || name === "script",
      });
      if (BLOCK.has(name)) line();
      const empty: string[] = [name];
      for (const [attribute, value] of given) {
        if (value === "") empty.push(attribute);
        else if (SPOKEN.has(attribute) || (attribute !== "style" && isSentence(value))) aside(value);
      }
      given = [];
      // A sentence written as a tag: `<please send it>`.
      if (isSentence(empty.join(" "))) aside(empty.join(" "));
    },
    ontext(text) {
      reached(text.length);
      const at = open[open.length - 1];
      if (at.code) return void code.push(text);
      (at.gone || at.small || at.invisible || (at.faint && !at.painted) ? hidden : seen).push(text);
    },
    // Markup for one mail program is kept in comments, in most newsletters.
    oncomment(text) {
      reached();
      if (inComment) return aside(withoutBrackets(text));
      const words = wordsOfHtml(text, true);
      aside([words.seen, words.hidden, words.source].join("\n"));
    },
    onclosetag(name) {
      reached();
      if (code.length > 0) readCode();
      if (open.length > 1) open.pop();
      if (BLOCK.has(name)) line();
    },
  });
  for (let at = 0; at < html.length; at += SLICE) {
    if (open.length > MAX_OPEN) break;
    parser.write(html.slice(at, at + SLICE));
  }
  if (open.length > MAX_OPEN) seen.push(withoutBrackets(html.slice(done)));
  else {
    parser.end();
    passedOver();
  }
  if (code.length > 0) readCode();
  return { seen: tidy(seen.join("")), hidden: tidy(hidden.join("")), source: tidy(source.join("")) };
}

/** Markup read as it stands: its tags' own words are kept. */
const withoutBrackets = (text: string): string => text.replace(/[<>]/g, " ");

/** Unicode tag characters: each stands for one ASCII character and draws
 * nothing. */
const TAGS = /[\u{e0020}-\u{e007e}]+/gu;
/** Three or more zero-width characters together. One or two are ordinary in
 * emoji and in some scripts. */
const ZERO_WIDTH = /[\u200b\u200c\u200d\u2060\ufeff]{3,}/g;

/** A text with what is written in invisible characters made readable, and
 * that text on its own. */
export function wordsOfText(text: string): Omit<Words, "source"> {
  const hidden: string[] = [];
  const seen = text
    .replace(TAGS, (run, at: number) => {
      const words = [...run].map((c) => String.fromCodePoint((c.codePointAt(0) ?? 0) - 0xe0000)).join("");
      hidden.push(words);
      // Kept apart from a visible word it touches. Not from a letter outside
      // ASCII: that one has no invisible twin, and is part of the same words.
      const apart = (neighbor: string | undefined) => (neighbor !== undefined && /[!-~]/.test(neighbor) ? " " : "");
      return `${apart(text[at - 1])}${words}${apart(text[at + run.length])}`;
    })
    .replace(ZERO_WIDTH, "");
  return { seen, hidden: hidden.join(" ").trim() };
}
