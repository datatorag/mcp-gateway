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
type Recorded = { isError?: boolean; text: string; calls: Array<Record<string, unknown>> };
const PINNED = JSON.parse(readFileSync(path.join(here, "gmail-send-old-shapes.fixtures.json"), "utf8")) as Record<string, Recorded>;

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64url");

async function call(name: string, args: Record<string, unknown>, plan: Parameters<typeof fakeClient>[0]) {
  const { client, calls } = fakeClient(plan);
  const server = createMcpServer(client);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(a), mcp.connect(b)]);
  const res = (await mcp.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
  return { isError: res.isError === true, text: res.content[0].text, calls };
}

/** Each request as the pins hold it: the raw MIME decoded beside the call
 * (or an upload's bytes), with each random boundary written as =_gws_BOUNDARY. */
function shape(calls: Array<Record<string, unknown>>) {
  return calls.map((c) => {
    const { jsonBody, bytes, ...rest } = c as { jsonBody?: Record<string, unknown>; bytes?: Buffer };
    const out: Record<string, unknown> = { ...rest };
    // An upload (a message carrying files) is held as the bytes sent.
    if (bytes) out.raw = bytes.toString("utf-8").replace(/=_gws_[0-9a-f-]{36}/g, "=_gws_BOUNDARY");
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
  forward_html_body: [["to", "x@example.test"]],
  forward_no_original_attachments: [["to", "x@example.test"]],
};

/* The widened pin: more old-style calls, the same capture rule. */
const DRIVE_ID = "1AbCdEfGhIjKlMnOpQrStUvWxYz012345";
function originalWith(headers: Array<{ name: string; value: string }>, opts: { labelIds?: string[]; extraParts?: unknown[] } = {}) {
  return {
    data: {
      id: "m1",
      threadId: "t1",
      labelIds: opts.labelIds ?? ["INBOX", "UNREAD"],
      snippet: "Can we meet Tuesday?",
      payload: {
        partId: "",
        mimeType: "multipart/mixed",
        filename: "",
        headers,
        body: { size: 0 },
        parts: [
          {
            partId: "0",
            mimeType: "multipart/alternative",
            filename: "",
            headers: [],
            body: { size: 0 },
            parts: [
              { partId: "0.0", mimeType: "text/plain", filename: "", headers: [], body: { size: ORIG_PLAIN.length, data: b64(ORIG_PLAIN) } },
              { partId: "0.1", mimeType: "text/html", filename: "", headers: [], body: { size: ORIG_HTML.length, data: b64(ORIG_HTML) } },
            ],
          },
          ...(opts.extraParts ?? []),
        ],
      },
    },
  };
}
const BASE_HEADERS = [
  { name: "From", value: "Sam Lee <sam@example.test>" },
  { name: "To", value: "me@example.test, Ana <ana@example.test>" },
  { name: "Subject", value: "Plans" },
  { name: "Date", value: "Fri, 4 Dec 2026 17:59:46 -0800" },
];
const MSGID = [{ name: "Message-ID", value: "<orig@example.test>" }];

const EXTRA_CASES: Array<[string, string, Record<string, unknown>, Parameters<typeof fakeClient>[0]]> = [
  [
    "send_drive_attachment",
    "gmail_send",
    { to: "dana@example.test", subject: "Report", body: "Attached.", attachments: [DRIVE_ID] },
    [
      { data: { id: DRIVE_ID, name: "report.pdf", mimeType: "application/pdf", size: "11", webViewLink: `https://drive.google.com/file/d/${DRIVE_ID}/view` } },
      NO_SIG,
      { text: "PDF-BYTES-1" },
      { data: { id: "s3", threadId: "s3", labelIds: ["SENT"] } },
    ],
  ],
  [
    "reply_reply_to",
    "gmail_reply",
    { message_id: "m1", body: "Sure." },
    [NO_SIG, originalWith([...BASE_HEADERS, { name: "Reply-To", value: "Desk <desk@example.test>" }, ...MSGID]), { data: { id: "r4", threadId: "t1", labelIds: ["SENT"] } }],
  ],
  [
    "reply_self_sent",
    "gmail_reply",
    { message_id: "m1", body: "Following up." },
    [
      NO_SIG,
      originalWith([{ name: "From", value: "Me <me@example.test>" }, { name: "To", value: "Dana <dana@example.test>" }, { name: "Subject", value: "Plans" }, { name: "Date", value: "Fri, 4 Dec 2026 17:59:46 -0800" }, ...MSGID], { labelIds: ["SENT"] }),
      { data: { id: "r5", threadId: "t1", labelIds: ["SENT"] } },
    ],
  ],
  [
    "reply_expected_refused",
    "gmail_reply",
    { message_id: "m1", body: "Sure.", expected_to: "sam@example.test" },
    [NO_SIG, originalWith([...BASE_HEADERS, { name: "Reply-To", value: "desk@example.test" }, ...MSGID])],
  ],
  ["send_signature_false", "gmail_send", { to: "dana@example.test", subject: "Plain", body: "No signature here.", signature: false }, [{ data: { id: "s4", threadId: "s4", labelIds: ["SENT"] } }]],
  [
    "send_body_and_html",
    "gmail_send",
    { to: "dana@example.test", subject: "Both", body: "Plain version.", html_body: "<p>HTML <b>version</b>.</p>" },
    [SIG, { data: { id: "s5", threadId: "s5", labelIds: ["SENT"] } }],
  ],
  [
    "forward_html_body",
    "gmail_forward",
    { message_id: "m1", to: "x@example.test", html_body: "<p>Have a <i>look</i>.</p>" },
    [NO_SIG, originalWith([...BASE_HEADERS, ...MSGID]), { data: { id: "f3", threadId: "f3", labelIds: ["SENT"] } }],
  ],
  [
    "forward_no_original_attachments",
    "gmail_forward",
    { message_id: "m1", to: "x@example.test", body: "Text only.", include_original_attachments: false },
    [
      NO_SIG,
      originalWith([...BASE_HEADERS, ...MSGID], { extraParts: [{ partId: "1", mimeType: "application/pdf", filename: "invoice.pdf", headers: [], body: { size: 7, attachmentId: "ATT-INV" } }] }),
      { data: { id: "f4", threadId: "f4", labelIds: ["SENT"] } },
    ],
  ],
  [
    "update_draft_thread_id",
    "gmail_update_draft",
    { draft_id: "r-2", to: "dana@example.test", subject: "Draft v3", body: "Body", thread_id: "t42" },
    [NO_SIG, { data: { id: "r-2", message: { id: "dm3", threadId: "t42", labelIds: ["DRAFT"] } } }],
  ],
  [
    "create_draft_bcc_html",
    "gmail_create_draft",
    { to: "dana@example.test", subject: "Hidden", html_body: "<p>Hi <b>there</b></p>", bcc: "hidden@example.test, Pat <pat@example.test>" },
    [SIG, { data: { id: "r-3", message: { id: "dm4", threadId: "dm4", labelIds: ["DRAFT"] } } }],
  ],
  [
    "send_non_ascii_subject",
    "gmail_send",
    { to: "José Muñoz <jose@example.test>", subject: "Réunion café ☕ 日本", body: "Bonjour à tous." },
    [NO_SIG, { data: { id: "s6", threadId: "s6", labelIds: ["SENT"] } }],
  ],
  [
    "reply_no_message_id",
    "gmail_reply",
    { message_id: "m1", body: "Noted." },
    [NO_SIG, originalWith([...BASE_HEADERS]), { data: { id: "r6", threadId: "t1", labelIds: ["SENT"] } }],
  ],
];

const ALL_CASES = [...CASES, ...EXTRA_CASES];

describe("the send and draft tools, called the old way, against main's literal output", () => {
  it("every pinned case has a fixture, and every fixture a case", () => {
    expect(Object.keys(PINNED).filter((k) => k !== "_note").sort()).toEqual(ALL_CASES.map(([k]) => k).sort());
  });

  for (const [key, tool, args, plan] of ALL_CASES) {
    it(`${key}: the same requests, raw MIME, and answer as main`, async () => {
      const { isError, text, calls } = await call(tool, args, plan);
      expect(isError).toBe(PINNED[key].isError === true);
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
