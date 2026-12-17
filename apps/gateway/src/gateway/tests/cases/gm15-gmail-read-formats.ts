import type { TestCase } from "../types";
import { resultJson } from "../result-json";
import { arrivalQuery, deliveredFromSearch } from "../mail-parts";

type Read = { body?: unknown; html_body?: unknown; html_origin?: unknown };

/**
 * GM15 (Gmail scenario): gmail_read's html format answers the decoded HTML
 * part as the sender wrote it, and the text_with_links format keeps a link's
 * target in the text; text_only answers what format text answers.
 *
 * IT SENDS ITS OWN MESSAGE. It used to look through the reader mailbox for
 * mail that happened to hold a web link in its HTML, and failed when there
 * was none, which said nothing about the formats. Now the sender mails the
 * reader one stamped `[smoke]` message whose HTML part carries an anchor to
 * an example.com address with this case's stamp in its path, so the target
 * the text must keep is known exactly. The plain part says something else,
 * so text_with_links is seen to read the HTML part. No signature, so the
 * only link in the HTML is ours. Sent and trashed the way D10 does.
 */
export const gm15GmailReadFormats: TestCase = {
  id: "GM15",
  title: "an email reads as its HTML, or as text keeping its links",
  covers: ["gws-mcp__gmail_send", "gws-mcp__gmail_search", "gws-mcp__gmail_read"],
  accounts: ["sender", "reader"],
  timeoutMs: 180_000,
  run: async (ctx) => {
    const subject = `[smoke] GM15 ${ctx.stamp}`;
    const target = `https://example.com/gm15/${ctx.stamp}`;
    const linkText = "the smoke page";
    const anchor = `<a href="${target}">${linkText}</a>`;

    const sentId = resultJson<{ id?: string }>(
      "gmail_send",
      await ctx.call(
        "gws-mcp__gmail_send",
        {
          to: ctx.address("reader"),
          subject,
          body: `Sent by the smoke suite to read in each format. ${ctx.stamp}`,
          html_body: `<p>Sent by the smoke suite. Open ${anchor}.</p>`,
          signature: false,
        },
        { as: "sender" }
      )
    ).id;
    ctx.evidence(`send reported an id: ${sentId ? "yes" : "no"}`);

    const received = await ctx.until(
      "the message to arrive in the reader mailbox",
      async () => {
        const found = await ctx.call(
          "gws-mcp__gmail_search",
          { query: arrivalQuery(`subject:"${ctx.stamp}"`), max_results: 5 },
          { as: "reader" }
        );
        return deliveredFromSearch(found)[0];
      },
      { everyMs: 5_000, forMs: 120_000 }
    );
    ctx.defer("trash the received message", async () => {
      if (!(await ctx.trashOwnMessage(received, { as: "reader" }))) {
        ctx.evidence("RESIDUE: a received message could not be trashed");
      }
    });
    ctx.defer("trash the sent copy", async () => {
      // One mailbox: the sent copy IS the received message, trashed above.
      if (!sentId || sentId === received) return;
      if (!(await ctx.trashOwnMessage(sentId, { as: "sender" }))) {
        ctx.evidence("RESIDUE: the sent copy could not be trashed");
      }
    });

    const read = async (args: Record<string, unknown>) =>
      resultJson<Read>("gmail_read", await ctx.call("gws-mcp__gmail_read", { message_id: received, ...args }, { as: "reader" }));

    const html = await read({ format: "html" });
    const htmlBody = typeof html.html_body === "string" ? html.html_body : "";
    const anchored = htmlBody.includes(anchor);
    ctx.evidence(`html: html_body ${htmlBody.length} characters, carries the anchor: ${anchored}`);
    if (!anchored) throw new Error("the html format's html_body does not carry the anchor the message was sent with");
    if (typeof html.html_origin !== "string" || !html.html_origin.includes("sender")) {
      throw new Error("the html format does not say the HTML is the sender's");
    }
    if (typeof html.body !== "string") throw new Error("the html format answered no text body beside the HTML");

    const withLinks = await read({ format: "text_with_links" });
    const body = typeof withLinks.body === "string" ? withLinks.body : "";
    const kept = body.includes(`${linkText} (${target})`);
    ctx.evidence(`text_with_links: ${body.length} characters, the link kept as "text (url)": ${kept}, html_body present: ${"html_body" in withLinks}`);
    if (!kept) throw new Error("the text_with_links body does not carry the link as its text followed by \"(url)\"");
    if ("html_body" in withLinks) throw new Error("text_with_links answered html_body");

    const old = await read({ text_only: true });
    const viaFormat = await read({ format: "text" });
    ctx.evidence(`text_only and format text answer the same body: ${old.body === viaFormat.body}, html_body in text_only: ${"html_body" in old}`);
    if (typeof old.body !== "string" || old.body !== viaFormat.body) throw new Error("format text and text_only answered different bodies");
    if ("html_body" in old) throw new Error("text_only answered html_body");
  },
};
