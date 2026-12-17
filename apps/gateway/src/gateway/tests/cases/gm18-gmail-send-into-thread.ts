import type { TestCase } from "../types";
import { resultJson } from "../result-json";
import { deferSweep, deliveredWithToken, readText, type MailCalls } from "../mail-arrival";

type Sent = { threadId?: string; thread_id?: string; threaded_for_recipients?: boolean; threading_note?: string };

/**
 * GM18 (Gmail scenario, Gmail parity): `gmail_send` with thread_id sends a
 * new message into an existing conversation, for the sender and for the
 * recipient.
 *
 * The sender sends to the reader into its own conversation for D10's
 * message, with D10's subject as a reply. The answer must name the thread
 * and say it threads for recipients; the sent message must sit in the
 * sender's thread, and the copy the reader receives must sit in the reader's
 * thread for D10's message.
 *
 * To the reader only, as every send of a test run is. The send guard allows
 * thread_id only on a thread whose every message carries this run's stamp,
 * so no case can send into a real conversation. What it sent is trashed in
 * both mailboxes.
 */
export const gm18GmailSendIntoThread: TestCase = {
  id: "GM18",
  title: "a new message sent with a thread id joins that conversation for both sides",
  covers: ["gws-mcp__gmail_send", "gws-mcp__gmail_search", "gws-mcp__gmail_read"],
  accounts: ["sender", "reader"],
  needs: ["D10"],
  timeoutMs: 180_000,
  run: async (ctx) => {
    const io: MailCalls = {
      sender: {
        search: (query) => ctx.call("gws-mcp__gmail_search", { query, max_results: 10 }, { as: "sender" }),
        read: (id) => ctx.call("gws-mcp__gmail_read", { message_id: id, text_only: true }, { as: "sender" }),
      },
      reader: {
        search: (query) => ctx.call("gws-mcp__gmail_search", { query, max_results: 10 }, { as: "reader" }),
        read: (id) => ctx.call("gws-mcp__gmail_read", { message_id: id, text_only: true }, { as: "reader" }),
      },
    };
    const from = ctx.from("D10") as { receivedId?: string; sentId?: string; subject?: string; runStamp?: string };
    if (!from.receivedId || !from.sentId || !from.subject || !from.runStamp) throw new Error("D10 shared no delivered message, so there is no thread to join");

    const senderThread = (await readText(io, from.sentId, "sender")).threadId;
    const readerThread = (await readText(io, from.receivedId, "reader")).threadId;
    if (!senderThread || !readerThread) throw new Error("D10's message reports no thread id in one of the mailboxes");

    const token = `gm18-${ctx.stamp}`;
    deferSweep(ctx, io, from.runStamp, token, "sender");
    deferSweep(ctx, io, from.runStamp, token, "reader");
    const sent = resultJson<Sent>(
      "gmail_send",
      await ctx.call(
        "gws-mcp__gmail_send",
        { to: ctx.address("reader"), subject: `Re: ${from.subject}`, body: `Sent into the thread. ${token}`, thread_id: senderThread },
        { as: "sender" }
      )
    );
    ctx.evidence(`the answer: thread named ${sent.thread_id === senderThread}, in it ${sent.threadId === senderThread}, threaded for recipients ${String(sent.threaded_for_recipients)}`);
    if (sent.thread_id !== senderThread || sent.threadId !== senderThread) throw new Error("the sent message is not in the thread it was sent into");
    if (sent.threaded_for_recipients !== true) throw new Error(`the answer says recipients will not see it threaded: ${sent.threading_note ?? "no note"}`);

    const arrived = await deliveredWithToken(ctx, io, "the message to reach the reader", from.runStamp, token, "reader");
    const read = await readText(io, arrived, "reader");
    ctx.evidence(`the reader's copy is in the reader's thread for D10: ${read.threadId === readerThread}`);
    if (read.threadId !== readerThread) throw new Error("the recipient's copy is not in the recipient's conversation");
  },
};
