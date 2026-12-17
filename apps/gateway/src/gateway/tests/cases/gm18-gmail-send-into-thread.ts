import type { TestCase, ToolResult } from "../types";
import { resultJson } from "../result-json";
import { deferSweep, deliveredWithToken, type MailCalls } from "../mail-arrival";

type Sent = {
  id?: string;
  threadId?: string;
  thread_id?: string;
  threaded_for_recipients?: unknown;
  threading_note?: string;
  replied_to?: { message_id?: string; from?: string; date?: string };
};

/** Gmail's message JSON, as `gmail_read` answers it in its default full view. */
type RawMessage = { id?: string; threadId?: string; payload?: { headers?: { name?: string; value?: string }[] } };

/** One header of a raw message, its name compared without case. */
function header(message: RawMessage, name: string): string | undefined {
  return message.payload?.headers?.find((h) => typeof h?.name === "string" && h.name.toLowerCase() === name.toLowerCase())?.value;
}

function raw(result: ToolResult): RawMessage {
  return resultJson<RawMessage>("gmail_read", result);
}

/**
 * GM18 (Gmail scenario, Gmail parity): `gmail_send` with thread_id sends a
 * new message into the sender's thread and replies to a message the
 * recipient received.
 *
 * The case makes its own thread. The sender sends the reader a stamped
 * original; the reader replies to the sender, so the thread is a reply
 * between two people and holds no mail anyone sent to themselves; once that
 * reply is in the sender's mailbox, the sender sends into the sender's thread
 * with thread_id and "Re: <subject>".
 *
 * It asserts only what the tool controls: the answer's threadId is the
 * sender's thread, replied_to names the reader's reply as the sender holds
 * it, threaded_for_recipients is false (how the recipient's mail files the
 * copy is decided on their side, out of the sender's sight), and the sent
 * message, read back in Gmail's own JSON, carries In-Reply-To set to the
 * reply's Message-ID, References ending in it, and the subject.
 *
 * Every send goes to the reader only, and the reply back to the sender is
 * gmail_reply, as the send guard allows. The guard allows thread_id only on a
 * thread whose every message carries this run's stamp, which this thread
 * does. Every message carries one token, swept in both mailboxes.
 */
export const gm18GmailSendIntoThread: TestCase = {
  id: "GM18",
  title: "a new message sent with a thread id goes into the sender's thread and replies to the recipient's reply",
  covers: ["gws-mcp__gmail_send", "gws-mcp__gmail_reply", "gws-mcp__gmail_search", "gws-mcp__gmail_read"],
  accounts: ["sender", "reader"],
  timeoutMs: 300_000,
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
    const runStamp = ctx.runId.slice(0, 8);
    const subject = `[smoke] GM18 ${ctx.stamp}`;
    // Every message of the case carries the token, so one sweep per mailbox
    // reaches them all; the reply also carries its own marker to wait on.
    const token = `gm18-${ctx.stamp}`;
    const replyMarker = `gm18-reply-${ctx.stamp}`;
    deferSweep(ctx, io, runStamp, token, "sender");
    deferSweep(ctx, io, runStamp, token, "reader");

    resultJson(
      "gmail_send",
      await ctx.call(
        "gws-mcp__gmail_send",
        { to: ctx.address("reader"), subject, body: `The original, from the smoke suite. ${token}` },
        { as: "sender" }
      )
    );
    const received = await deliveredWithToken(ctx, io, "the original to reach the reader", runStamp, token, "reader");

    resultJson(
      "gmail_reply",
      await ctx.call("gws-mcp__gmail_reply", { message_id: received, body: `The reader's reply. ${token} ${replyMarker}` }, { as: "reader" })
    );
    const replyId = await deliveredWithToken(ctx, io, "the reader's reply to reach the sender", runStamp, replyMarker, "sender");

    const reply = raw(await ctx.call("gws-mcp__gmail_read", { message_id: replyId }, { as: "sender" }));
    const senderThread = reply.threadId;
    const replyMessageId = header(reply, "Message-ID");
    if (!senderThread) throw new Error("the sender's copy of the reply reports no thread id");
    if (!replyMessageId) throw new Error("the sender's copy of the reply carries no Message-ID");

    const sent = resultJson<Sent>(
      "gmail_send",
      await ctx.call(
        "gws-mcp__gmail_send",
        { to: ctx.address("reader"), subject: `Re: ${subject}`, body: `Sent into the thread. ${token}`, thread_id: senderThread },
        { as: "sender" }
      )
    );
    ctx.evidence(
      `the answer: in the sender's thread ${sent.threadId === senderThread}, replied_to is the reply ${sent.replied_to?.message_id === replyId}, threaded_for_recipients ${String(sent.threaded_for_recipients)}`
    );
    if (sent.threadId !== senderThread) throw new Error("the answer's threadId is not the sender's thread it was sent into");
    if (sent.replied_to?.message_id !== replyId) throw new Error("replied_to does not name the reader's reply as the sender holds it");
    if (sent.threaded_for_recipients !== false) throw new Error(`threaded_for_recipients is ${String(sent.threaded_for_recipients)}, not false`);
    if (!sent.id) throw new Error("gmail_send answered no message id");

    const message = raw(await ctx.call("gws-mcp__gmail_read", { message_id: sent.id }, { as: "sender" }));
    const inReplyTo = header(message, "In-Reply-To")?.trim();
    const references = (header(message, "References") ?? "").trim().split(/\s+/);
    const sentSubject = header(message, "Subject");
    ctx.evidence(
      `the sent message: In-Reply-To is the reply's ${inReplyTo === replyMessageId}, References ends in it ${references[references.length - 1] === replyMessageId}, subject kept ${sentSubject === `Re: ${subject}`}`
    );
    if (inReplyTo !== replyMessageId) throw new Error("the sent message's In-Reply-To is not the reply's Message-ID");
    if (references[references.length - 1] !== replyMessageId) throw new Error("the sent message's References does not end in the reply's Message-ID");
    if (sentSubject !== `Re: ${subject}`) throw new Error("the sent message's Subject is not the one it was sent with");
  },
};
