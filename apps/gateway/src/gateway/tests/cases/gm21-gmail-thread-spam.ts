import type { TestCase } from "../types";
import { resultJson } from "../result-json";
import { cleanupAll, cleanupOk } from "../cleanup";
import { arrivalQuery, deliveredFromSearch } from "../mail-parts";

type ThreadMessages = { messages?: { id?: string; labelIds?: string[] }[] };
type ThreadSpam = { thread_id?: string; message_count?: number; messages?: { message_id?: string; in_spam?: boolean }[] };

/**
 * GM21 (Gmail scenario, Gmail parity): `gmail_mark_spam` and
 * `gmail_unmark_spam` with a thread_id move a whole conversation into spam
 * and back, by Gmail's own account of each message's labels.
 *
 * IT SENDS ITS OWN MESSAGE. The sender mails the reader one stamped `[smoke]`
 * message, so the thread it acts on is one this case made and holds nothing
 * else. The runner's guard allows a thread spam only when every message in
 * the thread carries this run's stamp, read at the moment of the call. The
 * step ends with the thread out of spam and the message trashed on both
 * sides, which is also the deferred cleanup.
 */
export const gm21GmailThreadSpam: TestCase = {
  id: "GM21",
  title: "spam on a thread reaches every message in it, and not spam brings them back",
  covers: ["gws-mcp__gmail_mark_spam", "gws-mcp__gmail_unmark_spam", "gws-mcp__gmail_send", "gws-mcp__gmail_search", "gws-mcp__gws_run"],
  accounts: ["sender", "reader"],
  timeoutMs: 180_000,
  run: async (ctx) => {
    const subject = `[smoke] GM21 ${ctx.stamp}`;
    const sentId = resultJson<{ id?: string }>(
      "gmail_send",
      await ctx.call(
        "gws-mcp__gmail_send",
        { to: ctx.address("reader"), subject, body: `Sent by the smoke suite to report as spam and back. ${ctx.stamp}`, signature: false },
        { as: "sender" }
      )
    ).id;
    ctx.evidence(`send reported an id: ${sentId ? "yes" : "no"}`);

    const received = await ctx.until(
      "the message to arrive in the reader mailbox",
      async () => {
        const found = await ctx.call("gws-mcp__gmail_search", { query: arrivalQuery(`subject:"${ctx.stamp}"`), max_results: 5 }, { as: "reader" });
        return deliveredFromSearch(found)[0];
      },
      { everyMs: 5_000, forMs: 120_000 }
    );
    const thread_id = resultJson<{ threadId?: string }>(
      "gws_run",
      await ctx.call(
        "gws-mcp__gws_run",
        { service: "gmail", resource: "users.messages", method: "get", params: { userId: "me", id: received, format: "minimal" } },
        { as: "reader" }
      )
    ).threadId;
    if (!thread_id) throw new Error("the delivered message carries no thread id");

    const labels = async () =>
      (
        resultJson<ThreadMessages>(
          "gws_run",
          await ctx.call(
            "gws-mcp__gws_run",
            { service: "gmail", resource: "users.threads", method: "get", params: { userId: "me", id: thread_id, format: "minimal" } },
            { as: "reader" }
          )
        ).messages ?? []
      ).map((m) => (m.labelIds ?? []).map(String));
    const every = (rows: string[][], label: string) => rows.length > 0 && rows.every((l) => l.includes(label));
    const none = (rows: string[][], label: string) => rows.every((l) => !l.includes(label));

    ctx.defer("take the thread out of spam and trash the message on both sides", async () => {
      await cleanupAll(
        [
          async () => {
            if (!none(await labels(), "SPAM")) {
              cleanupOk(ctx, "gws-mcp__gmail_unmark_spam", await ctx.call("gws-mcp__gmail_unmark_spam", { thread_id }, { as: "reader" }));
            }
          },
          async () => {
            await ctx.trashOwnMessage(received, { as: "reader" });
          },
          async () => {
            // One mailbox: the sent copy IS the received message, trashed above.
            if (sentId && sentId !== received) await ctx.trashOwnMessage(sentId, { as: "sender" });
          },
        ],
        (step) => step()
      );
    });

    const start = await labels();
    ctx.evidence(`the thread holds ${start.length} message(s); in spam at the start: ${!none(start, "SPAM")}`);
    if (!none(start, "SPAM")) throw new Error("the new thread is in spam before the step reported it, so the move would prove nothing");

    const marked = resultJson<ThreadSpam>("gmail_mark_spam", await ctx.call("gws-mcp__gmail_mark_spam", { thread_id }, { as: "reader" }));
    const afterSpam = await labels();
    ctx.evidence(
      `after mark_spam: ${marked.message_count} message(s) answered, every one in spam: ${every(afterSpam, "SPAM")}, none in the inbox: ${none(afterSpam, "INBOX")}`
    );
    if (marked.thread_id !== thread_id) throw new Error("the mark_spam answer names a different thread");
    if (!every(afterSpam, "SPAM") || !none(afterSpam, "INBOX")) throw new Error("after mark_spam a message of the thread is not in spam, or still in the inbox");
    if ((marked.messages ?? []).length === 0 || (marked.messages ?? []).some((m) => m.in_spam !== true)) {
      throw new Error("the mark_spam answer does not say every message is in spam");
    }

    const unmarked = resultJson<ThreadSpam>("gmail_unmark_spam", await ctx.call("gws-mcp__gmail_unmark_spam", { thread_id }, { as: "reader" }));
    const afterNotSpam = await labels();
    ctx.evidence(`after unmark_spam: none in spam: ${none(afterNotSpam, "SPAM")}, every one in the inbox: ${every(afterNotSpam, "INBOX")}`);
    if (!none(afterNotSpam, "SPAM") || !every(afterNotSpam, "INBOX")) throw new Error("after unmark_spam a message of the thread is still in spam, or not back in the inbox");
    if ((unmarked.messages ?? []).some((m) => m.in_spam !== false)) throw new Error("the unmark_spam answer does not say every message left spam");
  },
};
