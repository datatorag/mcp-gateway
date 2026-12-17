import { describe, expect, it } from "vitest";
import { handleGmail } from "./gmail.js";
import { fakeClient, payload } from "./fake-client.test-helper.js";
import type { GwsClient } from "../gws-client.js";

/* gmail_search and gmail_list, the new opt-in behaviour. The paged answer is
 * asked for (`paged: true`, or a `page_token`) and then has one shape with or
 * without matches. `view: "ids"` skips the read per result. Spam and Trash are
 * included on request. Rows carry `cc` after the old keys. The reads per
 * result run at most ten at a time. Fixtures are Gmail API shapes. */

const listed = (ids: string[], extra: Record<string, unknown> = {}) => ({
  data: { messages: ids.map((id) => ({ id, threadId: `t-${id}` })), resultSizeEstimate: ids.length, ...extra },
});

function metadataMessage(id: string, headers: Record<string, string> = {}) {
  return {
    data: {
      id,
      threadId: `t-${id}`,
      labelIds: ["INBOX"],
      snippet: `snippet of ${id}`,
      payload: {
        partId: "",
        mimeType: "text/plain",
        filename: "",
        headers: Object.entries({ From: "sam@example.test", To: "reader@example.test", Subject: "Hi", Date: "Fri, 4 Dec 2026 17:59:46 -0800", ...headers }).map(
          ([name, value]) => ({ name, value })
        ),
        body: { size: 0 },
      },
      sizeEstimate: 1024,
      historyId: "1",
      internalDate: "1765000000000",
    },
  };
}

describe("the paged answer, on request", () => {
  for (const [tool, args] of [
    ["gmail_search", { query: "in:inbox" }],
    ["gmail_list", { label: "INBOX" }],
  ] as const) {
    it(`${tool} paged: true answers count, messages, has_more, next_page_token, result_size_estimate`, async () => {
      const { client } = fakeClient([
        listed(["m1", "m2"], { nextPageToken: "18186386278957050548", resultSizeEstimate: 201 }),
        metadataMessage("m1"),
        metadataMessage("m2"),
      ]);
      const answer = payload(await handleGmail(client, tool, { ...args, max_results: 2, paged: true }));
      expect(Object.keys(answer)).toEqual(["count", "messages", "has_more", "next_page_token", "result_size_estimate"]);
      expect(answer).toMatchObject({ count: 2, has_more: true, next_page_token: "18186386278957050548", result_size_estimate: 201 });
      expect(answer.messages.map((m: { id: string }) => m.id)).toEqual(["m1", "m2"]);
    });

    it(`${tool} paged with nothing matched: the same keys, an empty list, no sentence`, async () => {
      const { client } = fakeClient([{ data: { resultSizeEstimate: 0 } }]);
      const answer = payload(await handleGmail(client, tool, { ...args, paged: true }));
      expect(answer).toEqual({ count: 0, messages: [], has_more: false, next_page_token: null, result_size_estimate: 0 });
    });

    it(`${tool} with a page_token: sends it as pageToken and answers the paged shape`, async () => {
      const { client, calls } = fakeClient([listed(["m3"], { resultSizeEstimate: 201 }), metadataMessage("m3")]);
      const answer = payload(await handleGmail(client, tool, { ...args, page_token: "18186386278957050548" }));
      expect((calls[0].params as Record<string, unknown>).pageToken).toBe("18186386278957050548");
      expect(answer).toMatchObject({ count: 1, has_more: false, next_page_token: null, result_size_estimate: 201 });
    });

    it(`${tool} refuses paged: false with a page_token, naming both`, async () => {
      const { client, calls } = fakeClient([]);
      await expect(handleGmail(client, tool, { ...args, paged: false, page_token: "tok" })).rejects.toThrow(/page_token.*paged/);
      expect(calls).toHaveLength(0);
    });
  }

  it("paged: false is the old answer", async () => {
    const { client } = fakeClient([{ data: { resultSizeEstimate: 0 } }]);
    const res = await handleGmail(client, "gmail_search", { query: "x", paged: false });
    expect(res.content[0].text).toBe('"No messages found."');
  });
});

describe("include_spam_trash", () => {
  it("is sent as includeSpamTrash when true", async () => {
    const { client, calls } = fakeClient([{ data: { resultSizeEstimate: 0 } }]);
    await handleGmail(client, "gmail_search", { query: "from:sam", include_spam_trash: true });
    expect((calls[0].params as Record<string, unknown>).includeSpamTrash).toBe(true);
  });

  it("is not sent when absent or false, which is Gmail's default", async () => {
    for (const args of [{ query: "x" }, { query: "x", include_spam_trash: false }]) {
      const { client, calls } = fakeClient([{ data: { resultSizeEstimate: 0 } }]);
      await handleGmail(client, "gmail_search", args);
      expect(calls[0].params).not.toHaveProperty("includeSpamTrash");
    }
  });

  it("gmail_list takes it too", async () => {
    const { client, calls } = fakeClient([{ data: { resultSizeEstimate: 0 } }]);
    await handleGmail(client, "gmail_list", { include_spam_trash: true });
    expect((calls[0].params as Record<string, unknown>).includeSpamTrash).toBe(true);
  });
});

describe('view: "ids"', () => {
  it("makes one list call and answers id and threadId alone", async () => {
    const { client, calls } = fakeClient([listed(["m1", "m2"])]);
    const rows = payload(await handleGmail(client, "gmail_search", { query: "x", view: "ids" }));
    expect(calls).toHaveLength(1);
    expect(rows).toEqual([
      { id: "m1", threadId: "t-m1" },
      { id: "m2", threadId: "t-m2" },
    ]);
  });

  it("paged, the ids sit under messages", async () => {
    const { client, calls } = fakeClient([listed(["m1"], { nextPageToken: "p2", resultSizeEstimate: 9 })]);
    const answer = payload(await handleGmail(client, "gmail_list", { view: "ids", paged: true, max_results: 1 }));
    expect(calls).toHaveLength(1);
    expect(answer).toEqual({ count: 1, messages: [{ id: "m1", threadId: "t-m1" }], has_more: true, next_page_token: "p2", result_size_estimate: 9 });
  });

  it("with nothing matched and not paged, still the sentence", async () => {
    const { client } = fakeClient([{ data: { resultSizeEstimate: 0 } }]);
    const res = await handleGmail(client, "gmail_search", { query: "x", view: "ids" });
    expect(res.content[0].text).toBe('"No messages found."');
  });
});

describe("rows carry cc", () => {
  it("after the old keys, when the message has a Cc header", async () => {
    const { client } = fakeClient([listed(["m1", "m2"]), metadataMessage("m1", { Cc: "pat@example.test" }), metadataMessage("m2")]);
    const rows = payload(await handleGmail(client, "gmail_search", { query: "x" }));
    expect(Object.keys(rows[0])).toEqual(["id", "threadId", "from", "to", "subject", "date", "snippet", "labelIds", "cc"]);
    expect(rows[0].cc).toBe("pat@example.test");
    expect("cc" in rows[1]).toBe(false);
  });
});

describe("the reads per result run ten at a time", () => {
  it("never has more than ten messages.get in flight, and answers in list order", async () => {
    const ids = Array.from({ length: 35 }, (_, i) => `m${i}`);
    let inFlight = 0;
    let most = 0;
    const client = {
      api: async (_s: string, _r: string, method: string, opts: { params: Record<string, unknown> }) => {
        if (method === "list") return { success: true, data: listed(ids).data };
        inFlight++;
        most = Math.max(most, inFlight);
        // Later ids answer sooner, so order must come from the list, not arrival.
        await new Promise((r) => setTimeout(r, 40 - Number(String(opts.params.id).slice(1))));
        inFlight--;
        return { success: true, data: metadataMessage(String(opts.params.id)).data };
      },
    } as unknown as GwsClient;
    const rows = payload(await handleGmail(client, "gmail_search", { query: "x", max_results: 35 }));
    expect(most).toBe(10);
    expect(rows.map((r: { id: string }) => r.id)).toEqual(ids);
  });
});

describe("a read that fails fails the search, as before", () => {
  it("rejects with the failing read's error", async () => {
    const { client } = fakeClient([listed(["m1", "m2"]), metadataMessage("m1"), { throws: "Gmail said no" }]);
    await expect(handleGmail(client, "gmail_search", { query: "x" })).rejects.toThrow("Gmail said no");
  });
});

/* An empty page_token is no page token: it does not turn on the paged answer,
 * and Gmail is never sent pageToken "". A caller that echoes back an absent
 * next_page_token as "" gets the answer it would get with page_token left
 * out. */
describe("an empty page_token is read as absent", () => {
  for (const [tool, args] of [
    ["gmail_search", { query: "in:inbox" }],
    ["gmail_list", { label: "INBOX" }],
  ] as const) {
    it(`${tool} page_token "": the list answer, and no pageToken sent`, async () => {
      const { client, calls } = fakeClient([listed(["m1"]), metadataMessage("m1")]);
      const answer = payload(await handleGmail(client, tool, { ...args, page_token: "" }));
      expect(Array.isArray(answer)).toBe(true);
      expect("pageToken" in (calls[0].params as object)).toBe(false);
    });

    it(`${tool} page_token "" with nothing matched: the sentence, as with page_token left out`, async () => {
      const { client } = fakeClient([{ data: { resultSizeEstimate: 0 } }]);
      expect(payload(await handleGmail(client, tool, { ...args, page_token: "" }))).toBe("No messages found.");
    });

    it(`${tool} page_token "" with paged: false is not refused`, async () => {
      const { client, calls } = fakeClient([listed(["m1"]), metadataMessage("m1")]);
      const answer = payload(await handleGmail(client, tool, { ...args, page_token: "", paged: false }));
      expect(Array.isArray(answer)).toBe(true);
      expect("pageToken" in (calls[0].params as object)).toBe(false);
    });

    it(`${tool} page_token "" with paged: true: the paged answer, and no pageToken sent`, async () => {
      const { client, calls } = fakeClient([listed(["m1"]), metadataMessage("m1")]);
      const answer = payload(await handleGmail(client, tool, { ...args, page_token: "", paged: true }));
      expect(answer.count).toBe(1);
      expect("pageToken" in (calls[0].params as object)).toBe(false);
    });
  }
});
