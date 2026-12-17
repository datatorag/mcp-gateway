import type { TestCase } from "../types";
import { resultJson } from "../result-json";

type Paged = {
  count?: unknown;
  messages?: Record<string, unknown>[];
  has_more?: unknown;
  next_page_token?: unknown;
  result_size_estimate?: unknown;
};

const PAGED_KEYS = ["count", "messages", "has_more", "next_page_token", "result_size_estimate"];

/**
 * GM13 (Gmail scenario): a search answers a page at a time when asked, and
 * the page's token reads the next one; `view: "ids"` answers ids alone.
 *
 * The paged answer is opt-in, so the same query that matches nothing is asked
 * both ways: paged, it is the one object with an empty list; not paged, it is
 * still the sentence every existing caller reads. A page of one from
 * `in:anywhere`, which matches every message, has more after it in any
 * mailbox holding two, and the reader mailbox holds many.
 *
 * Read only: nothing is sent, moved, or created, so there is nothing to clean
 * up. Evidence names counts and keys, never a message.
 */
export const gm13GmailSearchPaging: TestCase = {
  id: "GM13",
  title: "a paged search continues with its token, and the ids view reads no message",
  covers: ["gws-mcp__gmail_search"],
  accounts: ["reader"],
  run: async (ctx) => {
    const search = async (args: Record<string, unknown>) =>
      resultJson<unknown>("gmail_search", await ctx.call("gws-mcp__gmail_search", args, { as: "reader" }));

    const one = (await search({ query: "in:anywhere", max_results: 1, paged: true })) as Paged;
    ctx.evidence(
      `page one: keys ${JSON.stringify(Object.keys(one))}, count ${String(one.count)}, has_more ${String(one.has_more)}, a token: ${typeof one.next_page_token === "string"}`
    );
    if (JSON.stringify(Object.keys(one)) !== JSON.stringify(PAGED_KEYS)) {
      throw new Error("the paged answer does not carry exactly count, messages, has_more, next_page_token, result_size_estimate");
    }
    const first = one.messages?.[0];
    if (one.count !== 1 || !first || typeof first.id !== "string") throw new Error("a page of one did not answer one message");
    if (one.has_more !== true || typeof one.next_page_token !== "string" || one.next_page_token === "") {
      throw new Error("a page of one from in:anywhere said nothing more matched, so has_more or next_page_token is wrong");
    }
    if (typeof one.result_size_estimate !== "number" || one.result_size_estimate < 1) {
      throw new Error("result_size_estimate is not a positive number");
    }

    const two = (await search({ query: "in:anywhere", max_results: 1, page_token: one.next_page_token })) as Paged;
    const second = two.messages?.[0];
    ctx.evidence(`page two: count ${String(two.count)}, a different message: ${second?.id !== first.id}`);
    if (!second || typeof second.id !== "string") throw new Error("the token's page answered no message");
    if (second.id === first.id) throw new Error("the token's page answered the same message as page one");

    const nothing = `nomatch-${ctx.stamp}`;
    const empty = (await search({ query: `"${nothing}"`, paged: true })) as Paged;
    ctx.evidence(`paged, no match: ${JSON.stringify(empty)}`);
    if (JSON.stringify(empty) !== JSON.stringify({ count: 0, messages: [], has_more: false, next_page_token: null, result_size_estimate: 0 })) {
      throw new Error("a paged search matching nothing did not answer the one shape with an empty list");
    }
    const sentence = await search({ query: `"${nothing}"` });
    ctx.evidence(`not paged, no match: ${JSON.stringify(sentence)}`);
    if (sentence !== "No messages found.") throw new Error('a search matching nothing, not paged, no longer answers "No messages found."');

    const ids = (await search({ query: "in:anywhere", max_results: 3, view: "ids", paged: true })) as Paged;
    const rows = ids.messages ?? [];
    const keys = [...new Set(rows.flatMap((r) => Object.keys(r)))].sort();
    ctx.evidence(`view ids: ${rows.length} row(s), keys ${JSON.stringify(keys)}`);
    if (rows.length === 0) throw new Error("view ids answered no rows for in:anywhere");
    if (rows.some((r) => typeof r.id !== "string" || typeof r.threadId !== "string")) {
      throw new Error("a view ids row lacks its id or threadId");
    }
    const extra = keys.filter((k) => !["id", "threadId"].includes(k));
    if (extra.length > 0) throw new Error(`view ids answered more than ids: ${extra.join(", ")}`);
  },
};
