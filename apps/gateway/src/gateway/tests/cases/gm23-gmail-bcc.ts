import type { TestCase } from "../types";
import { resultJson } from "../result-json";
import { deferSweep, deliveredWithToken, names, readText, type MailCalls } from "../mail-arrival";

type Answer = { to?: string; bcc?: string };

/**
 * GM23 (Gmail scenario, Gmail parity): bcc on `gmail_reply` and
 * `gmail_forward` reaches its address without naming it.
 *
 * The reader replies to D10's delivered message with `to` the reader and
 * `bcc` the sender, then forwards it the same way. The sender is in neither
 * To nor Cc, so its mailbox can receive each only through the Bcc. Both must
 * arrive there, neither copy may name the sender in To or Cc, and each answer
 * must report the bcc.
 *
 * Needs two different accounts: with one behind both roles the sender is the
 * To. Mail goes between the runner's own two mailboxes only; the send guard
 * holds every address in to, cc, and bcc to them. What it sent is trashed in
 * both mailboxes.
 */
export const gm23GmailBcc: TestCase = {
  id: "GM23",
  title: "a reply and a forward reach a blind copy without naming it",
  covers: ["gws-mcp__gmail_reply", "gws-mcp__gmail_forward", "gws-mcp__gmail_search", "gws-mcp__gmail_read"],
  accounts: ["sender", "reader"],
  distinctAccounts: true,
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
    if (!from.receivedId || !from.runStamp) throw new Error("D10 shared no delivered message, so there is nothing to answer");
    const reader = ctx.address("reader");
    const sender = ctx.address("sender");

    const replyToken = `gm23r-${ctx.stamp}`;
    const forwardToken = `gm23f-${ctx.stamp}`;
    for (const token of [replyToken, forwardToken]) {
      deferSweep(ctx, io, from.runStamp, token, "sender");
      deferSweep(ctx, io, from.runStamp, token, "reader");
    }
    const replied = resultJson<Answer>(
      "gmail_reply",
      await ctx.call(
        "gws-mcp__gmail_reply",
        { message_id: from.receivedId, body: `A reply with a blind copy. ${replyToken}`, to: reader, bcc: sender },
        { as: "reader" }
      )
    );
    const forwarded = resultJson<Answer>(
      "gmail_forward",
      await ctx.call(
        "gws-mcp__gmail_forward",
        { message_id: from.receivedId, to: reader, bcc: sender, body: `A forward with a blind copy. ${forwardToken}` },
        { as: "reader" }
      )
    );
    ctx.evidence(`the answers report the bcc: reply ${names(replied.bcc, sender)}, forward ${names(forwarded.bcc, sender)}`);
    if (!names(replied.bcc, sender) || !names(forwarded.bcc, sender)) throw new Error("an answer does not report its bcc");

    for (const [what, token] of [["reply", replyToken], ["forward", forwardToken]] as const) {
      const arrived = await deliveredWithToken(ctx, io, `the ${what} to reach the blind copy`, from.runStamp, token, "sender");
      const read = await readText(io, arrived, "sender");
      const named = names(read.to, sender) || names(read.cc, sender);
      ctx.evidence(`the ${what} reached the sender, which its To or Cc names: ${named}`);
      if (named) throw new Error(`the ${what} names the blind copy in To or Cc`);
    }
  },
};
