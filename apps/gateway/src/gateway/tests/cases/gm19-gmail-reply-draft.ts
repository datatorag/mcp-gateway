import type { TestCase } from "../types";
import { cleanupOk } from "../cleanup";
import { expectOk, resultJson } from "../result-json";
import type { ReadMessage } from "../mail-arrival";

type Draft = { id?: string; message?: { id?: string; threadId?: string }; to?: string; in_reply_to?: string };

/**
 * GM19 (Gmail scenario, Gmail parity): `gmail_create_draft` with
 * reply_to_message_id writes a reply draft, addressed, titled, threaded, and
 * quoted as `gmail_reply` would send it.
 *
 * The sender drafts a reply to its own copy of D10's message, which it sent,
 * so the draft is addressed to the reader. Read back by its message id, the
 * draft must be to the reader, titled Re: and D10's subject, in the sender's
 * thread for D10, and carry D10's token in the quote.
 *
 * NOTHING IS SENT. The send guard checks a reply draft as a reply, and the
 * draft is deleted in the same run.
 */
export const gm19GmailReplyDraft: TestCase = {
  id: "GM19",
  title: "a reply draft is addressed, titled, threaded, and quoted like a reply",
  covers: ["gws-mcp__gmail_create_draft", "gws-mcp__gmail_read", "gws-mcp__gmail_delete_draft"],
  accounts: ["sender", "reader"],
  needs: ["D10"],
  run: async (ctx) => {
    const readText = async (id: string): Promise<ReadMessage> =>
      resultJson<ReadMessage>("gmail_read", await ctx.call("gws-mcp__gmail_read", { message_id: id, text_only: true }, { as: "sender" }));
    const from = ctx.from("D10") as { sentId?: string; token?: string; subject?: string };
    if (!from.sentId || !from.token || !from.subject) throw new Error("D10 shared no sent message, so there is nothing to draft a reply to");
    const reader = ctx.address("reader");
    const thread = (await readText(from.sentId)).threadId;
    if (!thread) throw new Error("the sender's copy of D10's message reports no thread id");

    const draft = resultJson<Draft>(
      "gmail_create_draft",
      await ctx.call("gws-mcp__gmail_create_draft", { reply_to_message_id: from.sentId, body: `A reply draft, run ${ctx.stamp}.` }, { as: "sender" })
    );
    const draftId = draft.id;
    if (!draftId) throw new Error("gmail_create_draft returned no id, so the draft cannot be deleted");
    let deleted = false;
    ctx.defer("delete the reply draft", async () => {
      if (!deleted) cleanupOk(ctx, "gws-mcp__gmail_delete_draft", await ctx.call("gws-mcp__gmail_delete_draft", { draft_id: draftId }, { as: "sender" }));
    });

    ctx.evidence(`the answer: to is the reader ${draft.to?.toLowerCase() === reader.toLowerCase()}, in_reply_to is D10's message ${draft.in_reply_to === from.sentId}`);
    if (draft.to?.toLowerCase() !== reader.toLowerCase()) throw new Error("the reply draft is not addressed to the original's recipient");
    if (draft.in_reply_to !== from.sentId) throw new Error("the answer does not name the message replied to");
    const messageId = draft.message?.id;
    if (!messageId) throw new Error("the draft answered no message id to read it back by");

    const read = await readText(messageId);
    const subjectOk = (read.subject ?? "").trim().toLowerCase() === `re: ${from.subject}`.toLowerCase();
    ctx.evidence(`read back: Re: subject ${subjectOk}, in D10's thread ${read.threadId === thread}, quotes the original ${(read.body ?? "").includes(from.token)}`);
    if (!subjectOk) throw new Error(`the reply draft's subject is not Re: and the original's (${JSON.stringify(read.subject ?? null)})`);
    if (read.threadId !== thread) throw new Error("the reply draft is not in the original's thread");
    if (!(read.body ?? "").includes(from.token)) throw new Error("the reply draft does not quote the original");

    expectOk("gmail_delete_draft", await ctx.call("gws-mcp__gmail_delete_draft", { draft_id: draftId }, { as: "sender" }));
    deleted = true;
  },
};
