import type { TestCase } from "../types";
import { resultJson } from "../result-json";

type Read = { body?: unknown; html_body?: unknown; html_origin?: unknown };

/** How many messages GM15 reads, at most, looking for one with an HTML link. */
const LOOK_AT = 20;
/** A web link in an `a` tag of the HTML, its target in group 1. */
const ANCHOR_TARGET = /<a\s[^>]*?href\s*=\s*["']?(https?:[^"'\s>]+)/i;

/**
 * GM15 (Gmail scenario): gmail_read's html format answers the decoded HTML
 * part as the sender wrote it, and the text_with_links format keeps a link's
 * target in the text; text_only answers what it always answered.
 *
 * Read only, so no mail is sent to have something to read: the reader
 * mailbox's own mail is looked through, up to twenty messages by id, for one
 * whose HTML holds a web link in an anchor (account notices and the suite's
 * own HTML mail carry them). That target must appear in the text_with_links
 * body. Evidence names counts and lengths, never a message or a link.
 */
export const gm15GmailReadFormats: TestCase = {
  id: "GM15",
  title: "an email reads as its HTML, or as text keeping its links",
  covers: ["gws-mcp__gmail_search", "gws-mcp__gmail_read"],
  accounts: ["reader"],
  run: async (ctx) => {
    const read = async (args: Record<string, unknown>) =>
      resultJson<Read>("gmail_read", await ctx.call("gws-mcp__gmail_read", args, { as: "reader" }));

    const listed = resultJson<{ messages?: { id?: string }[] }>(
      "gmail_search",
      await ctx.call("gws-mcp__gmail_search", { query: "in:anywhere", max_results: LOOK_AT, view: "ids", paged: true }, { as: "reader" })
    );
    const ids = (listed.messages ?? []).map((m) => m.id).filter((id): id is string => typeof id === "string");

    let found: { id: string; html: Read; target: string } | undefined;
    let looked = 0;
    for (const id of ids) {
      looked++;
      const html = await read({ message_id: id, format: "html" });
      const target = typeof html.html_body === "string" ? ANCHOR_TARGET.exec(html.html_body)?.[1] : undefined;
      if (target) {
        found = { id, html, target };
        break;
      }
    }
    ctx.evidence(`looked at ${looked} of ${ids.length} message(s) for an HTML link: found ${found ? "one" : "none"}`);
    if (!found) throw new Error(`none of ${looked} messages in the reader mailbox has a web link in its HTML, so the formats cannot be told apart`);

    if (typeof found.html.html_origin !== "string" || !found.html.html_origin.includes("sender")) {
      throw new Error("the html format does not say the HTML is the sender's");
    }
    if (typeof found.html.body !== "string") throw new Error("the html format answered no text body beside the HTML");

    const withLinks = await read({ message_id: found.id, format: "text_with_links" });
    const body = typeof withLinks.body === "string" ? withLinks.body : "";
    const decoded = found.target.replace(/&amp;/g, "&");
    const kept = body.includes(decoded) || body.includes(found.target);
    ctx.evidence(`text_with_links: ${body.length} characters, the link's target kept: ${kept}, html_body present: ${"html_body" in withLinks}`);
    if (!kept) throw new Error("the text_with_links body does not carry the target of a link the HTML holds");
    if ("html_body" in withLinks) throw new Error("text_with_links answered html_body");

    const old = await read({ message_id: found.id, text_only: true });
    const viaFormat = await read({ message_id: found.id, format: "text" });
    ctx.evidence(`text_only and format text answer the same body: ${old.body === viaFormat.body}, html_body in text_only: ${"html_body" in old}`);
    if (typeof old.body !== "string" || old.body !== viaFormat.body) throw new Error("format text and text_only answered different bodies");
    if ("html_body" in old) throw new Error("text_only answered html_body");
  },
};
