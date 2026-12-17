import type { TestCase } from "../types";
import { resultJson } from "../result-json";
import { deferSweep, deliveredWithToken, names, readText, type MailCalls } from "../mail-arrival";

type Replied = { to?: string; cc?: string; overridden?: string[] };

/**
 * GM16 (Gmail scenario, Gmail parity): a reply's To and Cc can be given in
 * place of the ones worked out from the original, and expected_to then holds
 * the reply to everyone it reaches.
 *
 * The reader replies to D10's delivered message, which its sender sent, so
 * the worked-out To would be the sender. The case gives `to` the reader and
 * `cc` the sender instead, with expected_to naming both. The answer must
 * report both and name the two fields overridden; the copy that reaches the
 * sender must carry the reader in To and the sender in Cc, in the sender's
 * conversation for D10.
 *
 * Mail goes between the runner's own two mailboxes only; the send guard
 * holds every address in to, cc, and bcc to them. What it sent is trashed in
 * both mailboxes.
 */
export const gm16GmailReplyOverrides: TestCase = {
  id: "GM16",
  title: "a reply's To and Cc can be given, and the reply reaches exactly them",
  covers: ["gws-mcp__gmail_reply", "gws-mcp__gmail_search", "gws-mcp__gmail_read"],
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
    const from = ctx.from("D10") as { receivedId?: string; sentId?: string; runStamp?: string };
    if (!from.receivedId || !from.sentId || !from.runStamp) throw new Error("D10 shared no delivered message, so there is nothing to reply to");
    const reader = ctx.address("reader");
    const sender = ctx.address("sender");

    const originalThread = (await readText(io, from.sentId, "sender")).threadId;
    if (!originalThread) throw new Error("the sender's copy of D10's message reports no thread id");

    const token = `gm16-${ctx.stamp}`;
    deferSweep(ctx, io, from.runStamp, token, "sender");
    deferSweep(ctx, io, from.runStamp, token, "reader");
    const replied = resultJson<Replied>(
      "gmail_reply",
      await ctx.call(
        "gws-mcp__gmail_reply",
        {
          message_id: from.receivedId,
          body: `Replying with a given To and Cc. ${token}`,
          to: reader,
          cc: sender,
          expected_to: `${reader}, ${sender}`,
        },
        { as: "reader" }
      )
    );
    ctx.evidence(`the answer: to names the reader ${names(replied.to, reader)}, cc names the sender ${names(replied.cc, sender)}, overridden ${JSON.stringify(replied.overridden ?? null)}`);
    if (!names(replied.to, reader) || !names(replied.cc, sender)) throw new Error("the answer does not report the given To and Cc");
    if (JSON.stringify(replied.overridden) !== JSON.stringify(["to", "cc"])) throw new Error("the answer does not name to and cc as overridden");

    const arrived = await deliveredWithToken(ctx, io, "the reply to reach the sender, as its Cc", from.runStamp, token, "sender");
    const read = await readText(io, arrived, "sender");
    ctx.evidence(`the sender's copy: To names the reader ${names(read.to, reader)}, Cc names the sender ${names(read.cc, sender)}, in D10's thread ${read.threadId === originalThread}`);
    if (!names(read.to, reader)) throw new Error("the delivered reply's To is not the given To");
    if (!names(read.cc, sender)) throw new Error("the delivered reply's Cc is not the given Cc");
    if (read.threadId !== originalThread) throw new Error("the reply with given recipients is not in the original's thread");
  },
};
