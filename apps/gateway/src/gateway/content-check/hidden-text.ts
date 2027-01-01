import { Parser } from "htmlparser2";

/**
 * The words of a text, and which of them a person reading it would not see.
 *
 * Two ways of hiding are read: markup that draws nothing (no display, no
 * size, white on a page's own white), and characters that draw nothing. It
 * says what was hidden and judges nothing: a newsletter hides its preview
 * line the same way.
 */
export type Words = { seen: string; hidden: string };

const HIDES =
  /display:none|visibility:hidden|mso-hide:all|opacity:0(?:\.0+)?(?:;|$)|font-size:[01](?:\.\d+)?(?:px|pt|em|rem|%)?(?:[;!]|$)|max-height:0|(?:^|;)height:0(?:px)?(?:;|$)|text-indent:-\d{3,}/;
const COLOR = /(?:^|;)color:([^;!]+)/;
const BACKGROUND = /(?:^|;)background(?:-color)?:([^;!]+)/;
const WHITE = new Set(["#fff", "#ffffff", "white", "rgb(255,255,255)"]);
const NO_BACKGROUND = new Set([...WHITE, "transparent", "none", "inherit", "initial"]);
const BLOCK = new Set(["address", "article", "blockquote", "br", "div", "dd", "dt", "footer", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hr", "li", "ol", "p", "pre", "section", "table", "td", "th", "tr", "ul"]);
const NOT_TEXT = new Set(["script", "style", "title"]);

type Level = { hides: boolean; painted: boolean; white: boolean; text: boolean };
const PAGE: Level = { hides: false, painted: false, white: false, text: true };

const tidy = (parts: string[]): string =>
  parts
    .join("")
    .replace(/[ \t\u00a0\u200c\u00ad\u034f]+/g, " ")
    .replace(/\s*\n\s*/g, "\n")
    .trim();

/** HTML as words. One pass over the input, whatever its shape. */
export function wordsOfHtml(html: string): Words {
  const seen: string[] = [];
  const hidden: string[] = [];
  const open: Level[] = [PAGE];
  const parser = new Parser(
    {
      onopentag(name, attributes) {
        const above = open[open.length - 1];
        const style = (attributes.style ?? "").toLowerCase().replace(/\s+/g, "");
        const color = COLOR.exec(style)?.[1];
        const background = BACKGROUND.exec(style)?.[1] ?? attributes.bgcolor?.toLowerCase().trim();
        open.push({
          hides: above.hides || "hidden" in attributes || HIDES.test(style),
          painted: above.painted || (background !== undefined && !NO_BACKGROUND.has(background)),
          white: color === undefined ? above.white : WHITE.has(color),
          text: above.text && !NOT_TEXT.has(name),
        });
        if (BLOCK.has(name)) seen.push("\n"), hidden.push("\n");
      },
      ontext(text) {
        const at = open[open.length - 1];
        if (at.text) (at.hides || (at.white && !at.painted) ? hidden : seen).push(text);
      },
      onclosetag(name) {
        if (open.length > 1) open.pop();
        if (BLOCK.has(name)) seen.push("\n"), hidden.push("\n");
      },
    },
    { decodeEntities: true }
  );
  parser.write(html);
  parser.end();
  return { seen: tidy(seen), hidden: tidy(hidden) };
}

/** Unicode tag characters: each stands for one ASCII character and draws
 * nothing. */
const TAGS = /[\u{e0020}-\u{e007e}]+/gu;
/** Three or more zero-width characters together. One or two are ordinary in
 * emoji and in some scripts. */
const ZERO_WIDTH = /[\u200b\u2060\ufeff]{3,}/g;

/** A text with what is written in invisible characters made readable, and
 * that text on its own. */
export function wordsOfText(text: string): Words {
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
    .replace(ZERO_WIDTH, () => (hidden.push(""), ""));
  return { seen, hidden: hidden.length > 0 ? hidden.join(" ").trim() || "zero-width characters" : "" };
}
