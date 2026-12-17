import { describe, expect, it } from "vitest";
import { stripHtml, stripHtmlKeepingLinks } from "./response.js";

/* The text-with-links view: HTML turned into the same text `stripHtml` gives,
 * with each link's target kept after its text as "text (url)". `stripHtml` is
 * not changed by it: the text view answers exactly what it answered before. */

describe("stripHtmlKeepingLinks", () => {
  it("keeps a link's target after its text", () => {
    expect(stripHtmlKeepingLinks('<p>See <a href="https://example.test/plan">the plan</a>.</p>')).toBe(
      "See the plan (https://example.test/plan) ."
    );
  });

  it("decodes entities in the target as in the text", () => {
    expect(stripHtmlKeepingLinks('<a href="https://example.test/a?x=1&amp;y=2">go</a>')).toBe("go (https://example.test/a?x=1&y=2)");
  });

  it("takes single-quoted and unquoted targets, and any attribute order", () => {
    expect(stripHtmlKeepingLinks("<a class='c' href='https://example.test/1'>one</a>")).toBe("one (https://example.test/1)");
    expect(stripHtmlKeepingLinks("<A target=_blank HREF=https://example.test/2>two</A>")).toBe("two (https://example.test/2)");
  });

  it("writes a target once when the text is the target", () => {
    expect(stripHtmlKeepingLinks('<a href="https://example.test/b">https://example.test/b</a>')).toBe("https://example.test/b");
  });

  it("writes the target for a link with no text, such as an image link", () => {
    expect(stripHtmlKeepingLinks('<a href="https://example.test/i"><img src="cid:x"></a>')).toBe("https://example.test/i");
  });

  it("keeps mailto targets and leaves out targets that are not web or mail links", () => {
    expect(stripHtmlKeepingLinks('<a href="mailto:sam@example.test">Sam</a>')).toBe("Sam (mailto:sam@example.test)");
    expect(stripHtmlKeepingLinks('<a href="javascript:alert(1)">x</a> <a href="#top">top</a> <a href="cid:abc">c</a>')).toBe("x top c");
  });

  it("drops style and script blocks as stripHtml does, links inside them included", () => {
    expect(stripHtmlKeepingLinks('<style>a{}</style><script><a href="https://example.test/s">s</a></script><a href="https://example.test/k">k</a>')).toBe(
      "k (https://example.test/k)"
    );
  });

  it("is the same text as stripHtml when there are no links", () => {
    const html = '<div dir="ltr"><p>Hi&nbsp;there,</p>\n<p>Two &amp; three &#8212; done</p><style>p{}</style></div>';
    expect(stripHtmlKeepingLinks(html)).toBe(stripHtml(html));
  });

  it("an anchor with no href, or never closed, adds nothing", () => {
    expect(stripHtmlKeepingLinks('<a name="x">anchor</a> and <a href="https://example.test/open">open')).toBe("anchor and open");
  });

  it("does not stall on a hostile part: many unclosed anchors", () => {
    const hostile = '<a href="https://example.test/x" '.repeat(Math.ceil((2 * 1024 * 1024) / 34));
    const started = Date.now();
    stripHtmlKeepingLinks(hostile);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("does not stall on many anchors that open and never close", () => {
    const hostile = '<a href="https://example.test/x">t'.repeat(60_000);
    const started = Date.now();
    stripHtmlKeepingLinks(hostile);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
