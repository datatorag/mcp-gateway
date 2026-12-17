import type { TestCase } from "../types";
import { resultJson } from "../result-json";
import { deferSweep, deliveredWithToken, names, readText, type MailCalls } from "../mail-arrival";

type Forwarded = { to?: string; cc?: string };

/**
 * GM17 (Gmail scenario, Gmail parity): a forward goes to several addresses
 * in to, and carries a Cc.
 *
 * The reader forwards D10's delivered message to both of the runner's
 * mailboxes in one `to`, with the reader again in `cc`. Both mailboxes must
 * receive it, the copy in the sender's mailbox must name both in To and the
 * reader in Cc, and the answer must report to and cc as sent.
 *
 * Mail goes between the runner's own two mailboxes only; the send guard
 * parses to, cc, and bcc as address lists and holds every address to them.
 * What it sent is trashed in both mailboxes.
 */
export const gm17GmailForwardSeveral: TestCase = {
  id: "GM17",
  title: "a forward reaches several recipients and carries a Cc",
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
        { message_id: from.receivedId, to: `${reader}, ${sender}`, cc: reader, body: `Forwarded to two. ${token}` },
        { as: "reader" }
      )
    );
    ctx.evidence(`the answer: to names both ${names(forwarded.to, reader) && names(forwarded.to, sender)}, cc names the reader ${names(forwarded.cc, reader)}`);
    if (!names(forwarded.to, reader) || !names(forwarded.to, sender)) throw new Error("the answer does not report both addresses in to");
    if (!names(forwarded.cc, reader)) throw new Error("the answer does not report the cc");

    const atSender = await deliveredWithToken(ctx, io, "the forward to reach the sender", from.runStamp, token, "sender");
    await deliveredWithToken(ctx, io, "the forward to reach the reader", from.runStamp, token, "reader");
    const read = await readText(io, atSender, "sender");
    ctx.evidence(`the sender's copy: To names both ${names(read.to, reader) && names(read.to, sender)}, Cc names the reader ${names(read.cc, reader)}`);
    if (!names(read.to, reader) || !names(read.to, sender)) throw new Error("the delivered forward's To does not name both recipients");
    if (!names(read.cc, reader)) throw new Error("the delivered forward carries no Cc");
  },
};
