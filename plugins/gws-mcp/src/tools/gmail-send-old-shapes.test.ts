import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../create-server.js";
import { fakeClient } from "./fake-client.test-helper.js";

/* Never break an existing caller, for the tools that send and write mail.
 * gmail_send, gmail_reply, gmail_forward, gmail_create_draft, and
 * gmail_update_draft called the old way (only the arguments they took before
 * cc and bcc on reply and forward, recipient overrides, thread_id, reply
 * drafts, and merge) send Google the same requests, carrying the same raw
 * MIME byte for byte (the multipart boundary aside, which is random), and
 * answer the same text. The expected values are main's own output at
 * 0ce75b19, captured by running that code on these fixtures before any
 * change, and kept in gmail-send-old-shapes.fixtures.json. Fixtures are
 * Gmail API shapes as Gmail sends them. */

const here = path.dirname(fileURLToPath(import.meta.url));
type Recorded = { text: string; calls: Array<Record<string, unknown>> };
const PINNED = JSON.parse(readFileSync(path.join(here, "gmail-send-old-shapes.fixtures.json"), "utf8")) as Record<string, Recorded>;

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64url");

async function call(name: string, args: Record<string, unknown>, plan: Parameters<typeof fakeClient>[0]) {
  const { client, calls } = fakeClient(plan);
  const server = createMcpServer(client);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(a), mcp.connect(b)]);
  const res = (await mcp.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
  expect(res.isError, res.content[0]?.text).toBeFalsy();
  return { text: res.content[0].text, calls };
}

/** Each request as the pins hold it: the raw MIME decoded beside the call,
 * with the random boundary written as =_gws_BOUNDARY. */
function shape(calls: Array<Record<string, unknown>>) {
  return calls.map((c) => {
    const { jsonBody, ...rest } = c as { jsonBody?: Record<string, unknown> };
    const out: Record<string, unknown> = { ...rest };
    if (jsonBody) {
      const msg = (jsonBody.message ?? jsonBody) as { raw?: string };
      const other = { ...jsonBody } as Record<string, unknown>;
      if (msg.raw) {
        out.raw = Buffer.from(msg.raw, "base64url").toString("utf-8").replace(/=_gws_[0-9a-f-]{36}/g, "=_gws_BOUNDARY");
        if (jsonBody.message) other.message = { ...(jsonBody.message as object), raw: "<raw>" };
        else other.raw = "<raw>";
      }
      out.jsonBody = other;
    }
    return out;
  });
}

const NO_SIG = { data: { sendAs: [{ sendAsEmail: "me@example.test", isDefault: true, signature: "" }] } };
const SIG = { data: { sendAs: [{ sendAsEmail: "me@example.test", isDefault: true, signature: "<div>Sam Rivers</div>" }] } };
const OWN = { data: { sendAs: [{ sendAsEmail: "me@example.test", isDefault: true }, { sendAsEmail: "alias@example.test" }] } };

const ORIG_PLAIN = "Can we meet Tuesday?\nThanks";
const ORIG_HTML = '<div dir="ltr">Can we meet Tuesday?<br>Thanks</div>';
/** messages.get with format full, as Gmail answers it. */
const ORIGINAL = {
  data: {
    id: "m1",
    threadId: "t1",
    labelIds: ["INBOX", "UNREAD"],
    snippet: "Can we meet Tuesday?",
    payload: {
      partId: "",
      mimeType: "multipart/alternative",
      filename: "",
      headers: [
        { name: "From", value: "Sam Lee <sam@example.test>" },
        { name: "To", value: "me@example.test, Ana <ana@example.test>" },
        { name: "Cc", value: "cc@example.test" },
        { name: "Subject", value: "Plans" },
        { name: "Date", value: "Fri, 4 Dec 2026 17:59:46 -0800" },
        { name: "Message-ID", value: "<orig@example.test>" },
        { name: "References", value: "<root@example.test>" },
      ],
      body: { size: 0 },
      parts: [
        { partId: "0", mimeType: "text/plain", filename: "", headers: [], body: { size: ORIG_PLAIN.length, data: b64(ORIG_PLAIN) } },
        { partId: "1", mimeType: "text/html", filename: "", headers: [], body: { size: ORIG_HTML.length, data: b64(ORIG_HTML) } },
      ],
    },
  },
};

const CASES: Array<[string, string, Record<string, unknown>, Parameters<typeof fakeClient>[0]]> = [
  [
    "send_plain",
    "gmail_send",
    { to: "Dana Wu <dana@example.test>, bo@example.test", subject: "Hi there", body: "Hello", cc: "cc@example.test", bcc: "hidden@example.test" },
    [NO_SIG, { data: { id: "s1", threadId: "s1", labelIds: ["SENT"] } }],
  ],
  ["send_html_signed", "gmail_send", { to: "dana@example.test", subject: "Hi", html_body: "<p>Hello</p>" }, [SIG, { data: { id: "s2", threadId: "s2", labelIds: ["SENT"] } }]],
  ["reply_plain", "gmail_reply", { message_id: "m1", body: "Tuesday works." }, [NO_SIG, ORIGINAL, { data: { id: "r1", threadId: "t1", labelIds: ["SENT"] } }]],
  [
    "reply_all_signed",
    "gmail_reply",
    { message_id: "m1", body: "Tuesday works.", reply_all: true },
    [SIG, ORIGINAL, OWN, { data: { id: "r2", threadId: "t1", labelIds: ["SENT"] } }],
  ],
  [
    "reply_html",
    "gmail_reply",
    { message_id: "m1", html_body: "<p>Tuesday <b>works</b>.</p>", expected_to: "sam@example.test" },
    [NO_SIG, ORIGINAL, { data: { id: "r3", threadId: "t1", labelIds: ["SENT"] } }],
  ],
  ["forward_one", "gmail_forward", { message_id: "m1", to: "x@example.test", body: "FYI" }, [NO_SIG, ORIGINAL, { data: { id: "f1", threadId: "f1", labelIds: ["SENT"] } }]],
  ["forward_two", "gmail_forward", { message_id: "m1", to: "x@example.test, Yu <y@example.test>" }, [SIG, ORIGINAL, { data: { id: "f2", threadId: "f2", labelIds: ["SENT"] } }]],
  [
    "create_draft",
    "gmail_create_draft",
    { to: "dana@example.test", subject: "Draft", body: "Draft body", cc: "cc@example.test" },
    [NO_SIG, { data: { id: "r-1", message: { id: "dm1", threadId: "dm1", labelIds: ["DRAFT"] } } }],
  ],
  [
    "update_draft",
    "gmail_update_draft",
    { draft_id: "r-1", to: "dana@example.test", subject: "Draft v2", body: "New body" },
    [NO_SIG, { data: { id: "r-1", message: { id: "dm1", threadId: "t9" } } }, { data: { id: "r-1", message: { id: "dm2", threadId: "t9", labelIds: ["DRAFT"] } } }],
  ],
];

/** The one addition an old call's answer gets: a forward reports the To it
 * went to (design section 6, "send and forward answers carry the recipients
 * as sent"). Every other old call answers main's text exactly. */
const ADDED: Record<string, Array<[string, unknown]>> = {
  forward_one: [["to", "x@example.test"]],
  forward_two: [["to", "x@example.test, Yu <y@example.test>"]],
};

describe("the send and draft tools, called the old way, against main's literal output", () => {
  it("every pinned case has a fixture, and every fixture a case", () => {
    expect(Object.keys(PINNED).filter((k) => k !== "_note").sort()).toEqual(CASES.map(([k]) => k).sort());
  });

  for (const [key, tool, args, plan] of CASES) {
    it(`${key}: the same requests, raw MIME, and answer as main`, async () => {
      const { text, calls } = await call(tool, args, plan);
      expect(shape(calls)).toEqual(PINNED[key].calls);
      const added = ADDED[key] ?? [];
      if (added.length === 0) {
        expect(text).toBe(PINNED[key].text);
        return;
      }
      // Every old key first, in its old order, with its old value; then
      // exactly the keys this change adds, and nothing else.
      const old = JSON.parse(PINNED[key].text) as Record<string, unknown>;
      const now = JSON.parse(text) as Record<string, unknown>;
      expect(Object.keys(now)).toEqual([...Object.keys(old), ...added.map(([k]) => k)]);
      for (const [k, v] of Object.entries(old)) expect(now[k]).toEqual(v);
      for (const [k, v] of added) expect(now[k]).toEqual(v);
    });
  }
});
