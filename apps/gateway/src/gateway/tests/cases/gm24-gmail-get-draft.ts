import type { TestCase } from "../types";
import { expectOk, resultJson, resultText } from "../result-json";
import { cleanupOk } from "../cleanup";

type Draft = {
  draft_id?: string;
  message_id?: string;
  thread_id?: string;
  to?: string | null;
  cc?: string | null;
  bcc?: string | null;
  subject?: string | null;
  body?: string;
  snippet?: string;
  html_body?: string | null;
  html_origin?: string;
};
type Listing = { count?: number; drafts?: { draft_id?: string; to?: string | null; subject?: string | null; snippet?: string }[] };

/**
 * GM24 (Gmail scenario, Gmail parity): `gmail_get_draft` reads a draft back
 * by its draft id, in the text, links-kept, html, and metadata views, and
 * `gmail_list_drafts` with view full lists it with its to, subject, and
 * snippet. Once deleted, the draft answers as not found.
 *
 * IT MAKES ITS OWN DRAFT. The sender drafts a stamped `[smoke]` message to
 * the reader with the reader in cc, a plain part, and an HTML part holding a
 * link to an example.com address carrying this case's stamp, so every value
 * read back is known exactly. Nothing is sent; the draft is deleted in the
 * same run, and the deferred cleanup deletes it if a check failed first.
 */
export const gm24GmailGetDraft: TestCase = {
  id: "GM24",
  title: "a draft reads back by its id in each view, and the drafts list shows its content",
  covers: ["gws-mcp__gmail_get_draft", "gws-mcp__gmail_list_drafts", "gws-mcp__gmail_create_draft", "gws-mcp__gmail_delete_draft"],
  accounts: ["sender", "reader"],
  run: async (ctx) => {
    const reader = ctx.address("reader");
    const subject = `[smoke] GM24 ${ctx.stamp}`;
    const target = `https://example.com/gm24/${ctx.stamp}`;
    const plain = `A draft for the smoke suite to read back. ${ctx.stamp}`;

    const created = resultJson<{ id?: string; message?: { id?: string } }>(
      "gmail_create_draft",
      await ctx.call(
        "gws-mcp__gmail_create_draft",
        {
          to: reader,
          cc: reader,
          subject,
          body: plain,
          html_body: `<p>A draft for the smoke suite. Open <a href="${target}">the smoke page</a>.</p>`,
          signature: false,
        },
        { as: "sender" }
      )
    );
    const draftId = created.id;
    if (!draftId) throw new Error("gmail_create_draft returned no id, so the draft cannot be read or deleted");
    let deleted = false;
    ctx.defer("delete the draft", async () => {
      if (!deleted) cleanupOk(ctx, "gws-mcp__gmail_delete_draft", await ctx.call("gws-mcp__gmail_delete_draft", { draft_id: draftId }, { as: "sender" }));
    });

    const read = async (args: Record<string, unknown> = {}) =>
      resultJson<Draft>("gmail_get_draft", await ctx.call("gws-mcp__gmail_get_draft", { draft_id: draftId, ...args }, { as: "sender" }));

    const text = await read();
    const addressed = (text.to ?? "").toLowerCase().includes(reader.toLowerCase()) && (text.cc ?? "").toLowerCase().includes(reader.toLowerCase());
    ctx.evidence(
      `text: same draft ${text.draft_id === draftId}, its message ${text.message_id === created.message?.id}, to and cc the reader ${addressed}, subject ${text.subject === subject}, body carries the stamp ${(text.body ?? "").includes(ctx.stamp)}, bcc ${JSON.stringify(text.bcc)}`
    );
    if (text.draft_id !== draftId || text.message_id !== created.message?.id) throw new Error("the draft read back is not the draft created");
    if (!addressed) throw new Error("the draft read back is not to and cc the reader");
    if (text.subject !== subject) throw new Error("the draft read back has a different subject");
    if (!(text.body ?? "").includes(ctx.stamp)) throw new Error("the draft's text body does not carry the stamp it was written with");
    if (text.bcc !== null) throw new Error("a draft written with no bcc reads back with one");

    const withLinks = await read({ format: "text_with_links" });
    const kept = (withLinks.body ?? "").includes(`the smoke page (${target})`);
    ctx.evidence(`text_with_links keeps the link: ${kept}`);
    if (!kept) throw new Error("the text_with_links view does not keep the link's target");

    const html = await read({ format: "html" });
    ctx.evidence(`html: html_body carries the link ${(html.html_body ?? "").includes(target)}, html_origin present ${typeof html.html_origin === "string"}`);
    if (!(html.html_body ?? "").includes(target)) throw new Error("the html view's html_body does not carry the link the draft was written with");

    const meta = await read({ format: "metadata" });
    ctx.evidence(`metadata: a snippet ${typeof meta.snippet === "string"}, no body ${!("body" in meta)}`);
    if (typeof meta.snippet !== "string" || "body" in meta) throw new Error("the metadata view did not answer a snippet in place of the body");

    const listed = await ctx.until(
      "the draft to be listed with its content",
      async () => {
        const list = resultJson<Listing>(
          "gmail_list_drafts",
          await ctx.call("gws-mcp__gmail_list_drafts", { query: `subject:"${ctx.stamp}"`, max_results: 10, view: "full" }, { as: "sender" })
        );
        return (list.drafts ?? []).find((d) => d.draft_id === draftId);
      },
      { everyMs: 3_000, forMs: 30_000 }
    );
    ctx.evidence(`view full: subject ${listed.subject === subject}, to the reader ${(listed.to ?? "").toLowerCase().includes(reader.toLowerCase())}, a snippet ${typeof listed.snippet === "string"}`);
    if (listed.subject !== subject || !(listed.to ?? "").toLowerCase().includes(reader.toLowerCase()) || typeof listed.snippet !== "string") {
      throw new Error("the drafts list in view full does not carry the draft's to, subject, and snippet");
    }

    expectOk("gmail_delete_draft", await ctx.call("gws-mcp__gmail_delete_draft", { draft_id: draftId }, { as: "sender" }));
    deleted = true;
    const gone = await ctx.call("gws-mcp__gmail_get_draft", { draft_id: draftId }, { as: "sender" });
    ctx.evidence(`after the delete: isError=${gone.isError === true}, names the draft: ${resultText(gone).includes(draftId)}`);
    if (!gone.isError) throw new Error("a deleted draft still reads back");
  },
};
