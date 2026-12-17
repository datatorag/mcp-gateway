import type { TestCase } from "../types";
import { resultJson } from "../result-json";
import { deferSweep, deliveredWithToken, names, readText, type MailCalls } from "../mail-arrival";

type Forwarded = { to?: string; cc?: string };

/**
 * GM17 (Gmail scenario, Gmail parity): a forward reaches several
 * recipients, one in to and one in cc.
 *
 * The reader forwards D10's delivered message to the sender in `to`, with
 * the reader in `cc`. The runner has two mailboxes, and Gmail drops a Cc
 * that repeats an address already in To from delivered copies, so the cc
 * names an address the to does not. Both mailboxes must receive it (the
 * sender through To, the reader through Cc), the copy in the sender's
 * mailbox must name the sender in To and the reader in Cc, and the answer
 * must report to and cc as sent.
 *
 * Mail goes between the runner's own two mailboxes only; the send guard
 * parses to, cc, and bcc as address lists and holds every address to them.
 * What it sent is trashed in both mailboxes.
 */
export const gm17GmailForwardSeveral: TestCase = {
  id: "GM17",
  title: "a forward reaches several recipients, one in to and one in cc",
  covers: ["gws-mcp__gmail_forward", "gws-mcp__gmail_search", "gws-mcp__gmail_read"],
  accounts: ["sender", "reader"],
  needs: ["D10"],
  timeoutMs: 240_000,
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
    const from = ctx.from("D10") as { receivedId?: string; runStamp?: string };
    if (!from.receivedId || !from.runStamp) throw new Error("D10 shared no delivered message, so there is nothing to forward");
    const reader = ctx.address("reader");
    const sender = ctx.address("sender");

    const token = `gm17-${ctx.stamp}`;
    deferSweep(ctx, io, from.runStamp, token, "sender");
    deferSweep(ctx, io, from.runStamp, token, "reader");
    const forwarded = resultJson<Forwarded>(
      "gmail_forward",
      await ctx.call(
        "gws-mcp__gmail_forward",
        { message_id: from.receivedId, to: sender, cc: reader, body: `Forwarded to two. ${token}` },
        { as: "reader" }
      )
    );
    ctx.evidence(`the answer: to names the sender ${names(forwarded.to, sender)}, cc names the reader ${names(forwarded.cc, reader)}`);
    if (!names(forwarded.to, sender)) throw new Error("the answer does not report the sender in to");
    if (!names(forwarded.cc, reader)) throw new Error("the answer does not report the cc");

    const atSender = await deliveredWithToken(ctx, io, "the forward to reach the sender", from.runStamp, token, "sender");
    await deliveredWithToken(ctx, io, "the forward to reach the reader through Cc", from.runStamp, token, "reader");
    const read = await readText(io, atSender, "sender");
    ctx.evidence(`the sender's copy: To names the sender ${names(read.to, sender)}, Cc names the reader ${names(read.cc, reader)}`);
    if (!names(read.to, sender)) throw new Error("the delivered forward's To does not name the sender");
    if (!names(read.cc, reader)) throw new Error("the delivered forward's Cc does not name the reader");
  },
};
