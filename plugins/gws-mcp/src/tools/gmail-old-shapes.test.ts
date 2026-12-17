import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../create-server.js";
import type { CallContext } from "../call-context.js";
import { fakeClient } from "./fake-client.test-helper.js";

/* Never break an existing caller. gmail_search, gmail_list, gmail_read, and
 * gmail_read_thread called the old way (only the arguments they took before
 * paging, links, and body formats) answer what they answered before: the same
 * type, every old key with its old type and in its old order, and the same
 * values. New keys may follow the old ones; nothing old moves, changes type,
 * or goes. Through the MCP server, the way the gateway calls it, with and
 * without the account header. Fixtures are Gmail API shapes as Gmail sends
 * them (messages.list, messages.get format metadata and full, threads.get). */

type Result = { isError?: boolean; content: Array<{ type: string; text: string }> };

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64url");
const WITH_HEADER: CallContext = { account: "agent.two@example.test", otherAccounts: 1 };

async function call(name: string, args: Record<string, unknown>, plan: Parameters<typeof fakeClient>[0], context?: CallContext) {
  const { client, calls } = fakeClient(plan);
  const server = createMcpServer(client, context);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(a), mcp.connect(b)]);
  const res = (await mcp.callTool({ name, arguments: args })) as Result;
  expect(res.isError, res.content[0]?.text).toBeFalsy();
  expect(res.content).toHaveLength(1);
  return { text: res.content[0].text, calls };
}

/** messages.list as Gmail answers it. */
const listed = (ids: string[], extra: Record<string, unknown> = {}) => ({
  data: { messages: ids.map((id) => ({ id, threadId: `t-${id}` })), resultSizeEstimate: ids.length, ...extra },
});

/** messages.get with format metadata, as Gmail answers it. */
function metadataMessage(id: string, headers: Record<string, string>) {
  return {
    data: {
      id,
      threadId: `t-${id}`,
      labelIds: ["UNREAD", "CATEGORY_PERSONAL", "INBOX"],
      snippet: `snippet of ${id}`,
      payload: {
        partId: "",
        mimeType: "multipart/alternative",
        filename: "",
        headers: Object.entries(headers).map(([name, value]) => ({ name, value })),
        body: { size: 0 },
      },
      sizeEstimate: 5120,
      historyId: "99001",
      internalDate: "1765000000000",
    },
  };
}

const HEADERS = { From: "Sam Lee <sam@example.test>", To: "reader@example.test", Subject: "Plans", Date: "Fri, 4 Dec 2026 17:59:46 -0800" };

/** The row keys and types gmail_search and gmail_list answered before. */
const OLD_ROW = [
  ["id", "string"],
  ["threadId", "string"],
  ["from", "string"],
  ["to", "string"],
  ["subject", "string"],
  ["date", "string"],
  ["snippet", "string"],
  ["labelIds", "object"],
];
const shape = (o: Record<string, unknown>) => Object.entries(o).map(([k, v]) => [k, typeof v]);
const OLD_ROW_VALUES = {
  id: "m1",
  threadId: "t-m1",
  from: HEADERS.From,
  to: HEADERS.To,
  subject: HEADERS.Subject,
  date: HEADERS.Date,
  snippet: "snippet of m1",
  labelIds: ["UNREAD", "CATEGORY_PERSONAL", "INBOX"],
};

describe("gmail_search and gmail_list, called the old way", () => {
  for (const [tool, args] of [
    ["gmail_search", { query: "in:inbox", max_results: 2 }],
    ["gmail_list", { label: "INBOX", max_results: 2 }],
  ] as const) {
    for (const [label, context] of [
      ["no header", undefined],
      ["the header", WITH_HEADER],
    ] as const) {
      it(`${tool} (${label}): a bare array of rows, every old key first, in order, with its old type and value`, async () => {
        const { text } = await call(
          tool,
          args,
          [listed(["m1", "m2"], { nextPageToken: "18186386278957050548" }), metadataMessage("m1", HEADERS), metadataMessage("m2", HEADERS)],
          context
        );
        const rows = JSON.parse(text) as Record<string, unknown>[];
        expect(Array.isArray(rows)).toBe(true);
        expect(rows).toHaveLength(2);
        expect(shape(rows[0]).slice(0, OLD_ROW.length)).toEqual(OLD_ROW);
        const old = Object.fromEntries(Object.entries(rows[0]).slice(0, OLD_ROW.length));
        expect(old).toEqual(OLD_ROW_VALUES);
      });

      it(`${tool} (${label}): zero matches answer exactly the sentence "No messages found."`, async () => {
        const { text } = await call(tool, args, [{ data: { resultSizeEstimate: 0 } }], context);
        expect(text).toBe('"No messages found."');
        expect(JSON.parse(text)).toBe("No messages found.");
      });
    }
  }

  it("gmail_search sends Gmail the same list request as before", async () => {
    const { calls } = await call("gmail_search", { query: "from:sam" }, [listed(["m1"]), metadataMessage("m1", HEADERS)]);
    expect(calls[0]).toMatchObject({ resource: "users.messages", method: "list", params: { userId: "me", q: "from:sam", maxResults: 10 } });
    expect(Object.keys(calls[0].params as object).sort()).toEqual(["maxResults", "q", "userId"]);
    expect(calls[1]).toMatchObject({ resource: "users.messages", method: "get", params: { userId: "me", id: "m1", format: "metadata" } });
  });

  it("gmail_list sends Gmail the same list request as before", async () => {
    const { calls } = await call("gmail_list", {}, [listed(["m1"]), metadataMessage("m1", HEADERS)]);
    expect(calls[0]).toMatchObject({ params: { userId: "me", labelIds: "INBOX", maxResults: 10 } });
    expect(Object.keys(calls[0].params as object).sort()).toEqual(["labelIds", "maxResults", "userId"]);
  });
});

/** A message whose only body is HTML with links, as messages.get format full answers it. */
const HTML = '<div dir="ltr"><p>Hi,</p><p>See <a href="https://example.test/a?x=1&amp;y=2">the plan</a> and <a href="https://example.test/b">https://example.test/b</a>.</p><style>p{color:red}</style></div>';
const fullMessage = {
  id: "m1",
  threadId: "t1",
  labelIds: ["INBOX"],
  snippet: "Hi, See the plan",
  internalDate: "1765000000000",
  historyId: "99001",
  sizeEstimate: 2048,
  payload: {
    partId: "",
    mimeType: "multipart/mixed",
    filename: "",
    headers: [
      { name: "From", value: "Sam Lee <sam@example.test>" },
      { name: "To", value: "reader@example.test" },
      { name: "Cc", value: "cc@example.test" },
      { name: "Subject", value: "Plans" },
      { name: "Date", value: "Fri, 4 Dec 2026 17:59:46 -0800" },
    ],
    body: { size: 0 },
    parts: [
      { partId: "0", mimeType: "text/html", filename: "", headers: [], body: { size: HTML.length, data: b64(HTML) } },
      { partId: "1", mimeType: "application/pdf", filename: "plan.pdf", headers: [], body: { attachmentId: "ANGjdJ8", size: 10 } },
    ],
  },
};
/** The text view's body for that message, as it was answered before. */
const OLD_TEXT_BODY = "Hi, See the plan and https://example.test/b .";

describe("gmail_read, called the old way", () => {
  it("with no format and no text_only: Gmail's own JSON, unchanged (no header)", async () => {
    const { text } = await call("gmail_read", { message_id: "m1" }, [{ data: fullMessage }]);
    expect(JSON.parse(text)).toEqual(fullMessage);
  });

  it("with no format and no text_only, with the header: every Gmail key, in order, unchanged", async () => {
    const { text } = await call("gmail_read", { message_id: "m1" }, [{ data: fullMessage }], WITH_HEADER);
    const answer = JSON.parse(text) as Record<string, unknown>;
    expect(Object.keys(answer).slice(0, Object.keys(fullMessage).length)).toEqual(Object.keys(fullMessage));
    for (const [k, v] of Object.entries(fullMessage)) expect(answer[k]).toEqual(v);
  });

  for (const [label, context] of [
    ["no header", undefined],
    ["the header", WITH_HEADER],
  ] as const) {
    it(`text_only (${label}): the old keys in order, the old body byte for byte`, async () => {
      const { text, calls } = await call("gmail_read", { message_id: "m1", text_only: true }, [{ data: fullMessage }], context);
      expect(calls[0]).toMatchObject({ params: { userId: "me", id: "m1", format: "full" } });
      const answer = JSON.parse(text) as Record<string, unknown>;
      const old = ["id", "threadId", "from", "to", "subject", "date", "snippet", "labelIds", "cc", "body", "attachments"];
      expect(Object.keys(answer).slice(0, old.length)).toEqual(old);
      expect(answer.body).toBe(OLD_TEXT_BODY);
      expect(answer.cc).toBe("cc@example.test");
      expect(answer.attachments).toEqual([
        { partId: "1", filename: "plan.pdf", mimeType: "application/pdf", attachmentId: "ANGjdJ8", size: 10 },
      ]);
    });
  }

  it("max_body_chars alone: the text view, cut with the old marker", async () => {
    const { text } = await call("gmail_read", { message_id: "m1", max_body_chars: 3 }, [{ data: fullMessage }]);
    expect(JSON.parse(text).body).toBe(`Hi,\n…[truncated ${OLD_TEXT_BODY.length - 3} of ${OLD_TEXT_BODY.length} chars]`);
  });
});

describe("gmail_read_thread, called the old way", () => {
  const thread = { data: { id: "t1", historyId: "99001", messages: [fullMessage] } };
  const OLD_MESSAGE = ["id", "threadId", "from", "to", "subject", "date", "snippet", "labelIds", "cc", "is_draft", "in_trash", "body", "attachments"];

  for (const [label, context] of [
    ["no header", undefined],
    ["the header", WITH_HEADER],
  ] as const) {
    it(`depth full (${label}): the old top-level keys, the old message keys in order, the old body`, async () => {
      const { text } = await call("gmail_read_thread", { thread_id: "t1" }, [thread], context);
      const answer = JSON.parse(text) as Record<string, unknown> & { messages: Record<string, unknown>[] };
      expect(Object.keys(answer).slice(0, 4)).toEqual(["thread_id", "depth", "message_count", "messages"]);
      expect(answer).toMatchObject({ thread_id: "t1", depth: "full", message_count: 1 });
      expect(Object.keys(answer.messages[0]).slice(0, OLD_MESSAGE.length)).toEqual(OLD_MESSAGE);
      expect(answer.messages[0].body).toBe(OLD_TEXT_BODY);
    });

    it(`depth headers (${label}): the old keys, no body`, async () => {
      const { text } = await call("gmail_read_thread", { thread_id: "t1", depth: "headers" }, [thread], context);
      const answer = JSON.parse(text) as Record<string, unknown> & { messages: Record<string, unknown>[] };
      expect(Object.keys(answer).slice(0, 4)).toEqual(["thread_id", "depth", "message_count", "messages"]);
      expect(Object.keys(answer.messages[0]).slice(0, 11)).toEqual(OLD_MESSAGE.slice(0, 11));
      expect("body" in answer.messages[0]).toBe(false);
    });
  }
});
