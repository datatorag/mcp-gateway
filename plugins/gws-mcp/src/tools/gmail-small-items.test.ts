import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../create-server.js";
import { allTools } from "./index.js";
import { fakeClient } from "./fake-client.test-helper.js";
import { LABEL_COLORS } from "./label-colors.js";
import { namedToolLine } from "./named-tool-hints.js";

/* Gmail parity, the small items: reading one draft by its id, draft content
 * in the drafts list on request, spam on a whole thread, and label color and
 * visibility. Through the MCP server, the way the gateway calls it, so the
 * schema checks run too. Fixtures are Gmail API shapes as Gmail sends them
 * (drafts.get format full and metadata, drafts.list, threads.modify,
 * labels.create, labels.patch). */

type Plan = Parameters<typeof fakeClient>[0];

async function call(name: string, args: Record<string, unknown>, plan: Plan) {
  const { client, calls } = fakeClient(plan);
  const server = createMcpServer(client);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(a), mcp.connect(b)]);
  const res = (await mcp.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
  const text = res.content[0].text;
  return { isError: res.isError === true, text, json: () => JSON.parse(text) as Record<string, unknown>, calls };
}

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64url");
const PLAIN = "Hi Dana,\nThe numbers are attached.\n";
const HTML = '<div dir="ltr">Hi Dana,<br>The numbers are <a href="https://example.com/q4">here</a>.</div>';

/** users.drafts.get with format full, as Gmail answers it for a draft with
 * a text and HTML body and one attached file. */
const DRAFT_FULL = {
  data: {
    id: "r-7295494201659373405",
    message: {
      id: "1a2811d84885d012",
      threadId: "1a2811d84885d012",
      labelIds: ["DRAFT"],
      snippet: "Hi Dana, The numbers are here.",
      payload: {
        partId: "",
        mimeType: "multipart/mixed",
        filename: "",
        headers: [
          { name: "MIME-Version", value: "1.0" },
          { name: "Date", value: "Wed, 16 Dec 2026 18:02:11 -0800" },
          { name: "Message-ID", value: "<CAF=draft@mail.gmail.com>" },
          { name: "Subject", value: "Q4 numbers" },
          { name: "From", value: "Sam Rivers <sam@example.test>" },
          { name: "To", value: "Dana Wu <dana@example.test>, bo@example.test" },
          { name: "Cc", value: "cc@example.test" },
          { name: "Bcc", value: "hidden@example.test" },
          { name: "Content-Type", value: 'multipart/mixed; boundary="000000000000a1b2c3"' },
        ],
        body: { size: 0 },
        parts: [
          {
            partId: "0",
            mimeType: "multipart/alternative",
            filename: "",
            headers: [],
            body: { size: 0 },
            parts: [
              { partId: "0.0", mimeType: "text/plain", filename: "", headers: [], body: { size: PLAIN.length, data: b64(PLAIN) } },
              { partId: "0.1", mimeType: "text/html", filename: "", headers: [], body: { size: HTML.length, data: b64(HTML) } },
            ],
          },
          {
            partId: "1",
            mimeType: "text/csv",
            filename: "q4.csv",
            headers: [],
            body: { attachmentId: "ANGjdJ8kq4", size: 2048 },
          },
        ],
      },
      sizeEstimate: 4096,
      historyId: "99001",
      internalDate: "1765936931000",
    },
  },
};

describe("gmail_get_draft", () => {
  it("is served read-only, with the format choices and draft_id required", () => {
    const tool = allTools.find((t) => t.name === "gmail_get_draft");
    expect(tool).toBeDefined();
    expect(tool!.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    const schema = tool!.inputSchema as { required: string[]; properties: Record<string, { enum?: string[] }> };
    expect(schema.required).toEqual(["draft_id"]);
    expect(schema.properties.format.enum).toEqual(["text", "text_with_links", "html", "metadata"]);
  });

  it("reads the draft once, in full, and answers its fields and text body by default", async () => {
    const r = await call("gmail_get_draft", { draft_id: "r-7295494201659373405" }, [DRAFT_FULL]);
    expect(r.isError, r.text).toBe(false);
    expect(r.calls).toEqual([
      { service: "gmail", resource: "users.drafts", method: "get", params: { userId: "me", id: "r-7295494201659373405", format: "full" } },
    ]);
    const got = r.json();
    expect(Object.keys(got)).toEqual(["draft_id", "message_id", "thread_id", "to", "cc", "bcc", "subject", "body", "attachments"]);
    expect(got).toEqual({
      draft_id: "r-7295494201659373405",
      message_id: "1a2811d84885d012",
      thread_id: "1a2811d84885d012",
      to: "Dana Wu <dana@example.test>, bo@example.test",
      cc: "cc@example.test",
      bcc: "hidden@example.test",
      subject: "Q4 numbers",
      body: PLAIN,
      attachments: [{ partId: "1", filename: "q4.csv", mimeType: "text/csv", attachmentId: "ANGjdJ8kq4", size: 2048 }],
    });
  });

  it("text_with_links keeps each link's target, from the HTML part", async () => {
    const got = (await call("gmail_get_draft", { draft_id: "r-1", format: "text_with_links" }, [DRAFT_FULL])).json();
    expect(got.body).toContain("here (https://example.com/q4)");
    expect(got).not.toHaveProperty("html_body");
  });

  it("html adds the decoded HTML part and a note saying whose it is", async () => {
    const got = (await call("gmail_get_draft", { draft_id: "r-1", format: "html" }, [DRAFT_FULL])).json();
    expect(got.body).toBe(PLAIN);
    expect(got.html_body).toBe(HTML);
    expect(typeof got.html_origin).toBe("string");
    expect(Object.keys(got).slice(-2)).toEqual(["html_body", "html_origin"]);
  });

  it("metadata answers the snippet in place of the body", async () => {
    const got = (await call("gmail_get_draft", { draft_id: "r-1", format: "metadata" }, [DRAFT_FULL])).json();
    expect(Object.keys(got)).toEqual(["draft_id", "message_id", "thread_id", "to", "cc", "bcc", "subject", "snippet", "attachments"]);
    expect(got.snippet).toBe("Hi Dana, The numbers are here.");
  });

  it("answers null for a header the draft does not have", async () => {
    const bare = structuredClone(DRAFT_FULL);
    bare.data.message.payload.headers = bare.data.message.payload.headers.filter((h) => !["Cc", "Bcc", "Subject", "To"].includes(h.name));
    const got = (await call("gmail_get_draft", { draft_id: "r-1" }, [bare])).json();
    expect(got).toMatchObject({ to: null, cc: null, bcc: null, subject: null });
  });

  it("leaves a raw draft read through gws_run as it was: no line naming this tool", () => {
    for (const format of ["full", "metadata", "minimal", undefined]) {
      expect(namedToolLine("gmail", "users.drafts", "get", { userId: "me", id: "r-1", ...(format ? { format } : {}) }, undefined)).toBeUndefined();
    }
  });

  it("refuses an id that is not a Gmail id, and an unknown format, before any request", async () => {
    const bad = await call("gmail_get_draft", { draft_id: "r-1/../x" }, []);
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain("draft_id");
    expect(bad.calls).toHaveLength(0);
    const fmt = await call("gmail_get_draft", { draft_id: "r-1", format: "raw" }, []);
    expect(fmt.isError).toBe(true);
    expect(fmt.calls).toHaveLength(0);
  });
});

/** users.drafts.get with format metadata, as Gmail answers it. */
function draftMeta(id: string, messageId: string, headers: Record<string, string>, snippet: string) {
  return {
    data: {
      id,
      message: {
        id: messageId,
        threadId: messageId,
        labelIds: ["DRAFT"],
        snippet,
        payload: { partId: "", mimeType: "multipart/alternative", filename: "", headers: Object.entries(headers).map(([name, value]) => ({ name, value })) },
        sizeEstimate: 1024,
        historyId: "99001",
        internalDate: "1765936931000",
      },
    },
  };
}
const LISTED = {
  data: {
    drafts: [
      { id: "r-1", message: { id: "m1", threadId: "m1" } },
      { id: "r-2", message: { id: "m2", threadId: "t2" } },
    ],
    resultSizeEstimate: 2,
    nextPageToken: "11223344556",
  },
};

describe("gmail_list_drafts view", () => {
  it("full reads each draft's headers and adds its to, subject, and snippet", async () => {
    const r = await call("gmail_list_drafts", { view: "full", query: "subject:invoice" }, [
      LISTED,
      draftMeta("r-1", "m1", { To: "dana@example.test", Subject: "Invoice 12", From: "me@example.test" }, "Please find"),
      draftMeta("r-2", "m2", { Subject: "Invoice 13" }, ""),
    ]);
    expect(r.isError, r.text).toBe(false);
    expect(r.calls.slice(1)).toEqual([
      { service: "gmail", resource: "users.drafts", method: "get", params: { userId: "me", id: "r-1", format: "metadata" } },
      { service: "gmail", resource: "users.drafts", method: "get", params: { userId: "me", id: "r-2", format: "metadata" } },
    ]);
    expect(r.json()).toEqual({
      count: 2,
      drafts: [
        { draft_id: "r-1", message_id: "m1", thread_id: "m1", to: "dana@example.test", subject: "Invoice 12", snippet: "Please find" },
        { draft_id: "r-2", message_id: "m2", thread_id: "t2", to: null, subject: "Invoice 13", snippet: "" },
      ],
      nextPageToken: "11223344556",
    });
  });

  it("ids answers the list alone, as a call without view does", async () => {
    const withIds = await call("gmail_list_drafts", { view: "ids" }, [LISTED]);
    const without = await call("gmail_list_drafts", {}, [LISTED]);
    expect(withIds.text).toBe(without.text);
    expect(withIds.calls).toEqual(without.calls);
  });

  it("a draft that cannot be read keeps its ids and is named in not_read; the rest still answer", async () => {
    const r = await call("gmail_list_drafts", { view: "full" }, [
      LISTED,
      { throws: "Gmail API error 404: Requested entity was not found." },
      draftMeta("r-2", "m2", { To: "bo@example.test", Subject: "Hello" }, "Hi"),
    ]);
    expect(r.isError, r.text).toBe(false);
    const got = r.json() as { drafts: Record<string, unknown>[]; not_read?: string[] };
    expect(got.drafts[0]).toEqual({ draft_id: "r-1", message_id: "m1", thread_id: "m1" });
    expect(got.drafts[1]).toMatchObject({ draft_id: "r-2", to: "bo@example.test", subject: "Hello" });
    expect(got.not_read).toEqual(["r-1"]);
  });

  it("full on an empty mailbox reads nothing more", async () => {
    const r = await call("gmail_list_drafts", { view: "full" }, [{ data: { resultSizeEstimate: 0 } }]);
    expect(r.json()).toEqual({ count: 0, drafts: [] });
    expect(r.calls).toHaveLength(1);
  });
});

/** users.threads.modify as Gmail answers it: the thread and each message's labels. */
const thread = (labels: string[][]) => ({
  data: { id: "t-77", historyId: "99001", messages: labels.map((labelIds, i) => ({ id: `m-${i}`, threadId: "t-77", labelIds })) },
});

describe("spam on a whole thread", () => {
  it("mark_spam with thread_id modifies the thread as Report spam does, and answers each message", async () => {
    const r = await call("gmail_mark_spam", { thread_id: "t-77" }, [thread([["SPAM", "CATEGORY_PERSONAL"], ["SPAM", "SENT"]])]);
    expect(r.isError, r.text).toBe(false);
    expect(r.calls).toEqual([
      {
        service: "gmail",
        resource: "users.threads",
        method: "modify",
        params: { userId: "me", id: "t-77" },
        jsonBody: { addLabelIds: ["SPAM"], removeLabelIds: ["INBOX"] },
      },
    ]);
    expect(r.json()).toEqual({
      thread_id: "t-77",
      message_count: 2,
      messages: [
        { message_id: "m-0", in_spam: true },
        { message_id: "m-1", in_spam: true },
      ],
    });
  });

  it("unmark_spam with thread_id does the reverse, and reads in_spam from what Gmail answered", async () => {
    const r = await call("gmail_unmark_spam", { thread_id: "t-77" }, [thread([["INBOX"], ["SPAM"]])]);
    expect(r.calls[0]).toMatchObject({ resource: "users.threads", method: "modify", jsonBody: { addLabelIds: ["INBOX"], removeLabelIds: ["SPAM"] } });
    expect((r.json().messages as unknown[])).toEqual([
      { message_id: "m-0", in_spam: false },
      { message_id: "m-1", in_spam: true },
    ]);
  });

  it("refuses both ids together, and a thread id that is not a Gmail id, before any request", async () => {
    for (const tool of ["gmail_mark_spam", "gmail_unmark_spam"]) {
      const both = await call(tool, { message_id: "m-0", thread_id: "t-77" }, []);
      expect(both.isError).toBe(true);
      expect(both.text).toContain("not both");
      expect(both.calls).toHaveLength(0);
      const bad = await call(tool, { thread_id: "t 77" }, []);
      expect(bad.isError).toBe(true);
      expect(bad.calls).toHaveLength(0);
    }
  });

  it("no longer requires message_id in the schema, and offers thread_id", () => {
    for (const name of ["gmail_mark_spam", "gmail_unmark_spam"]) {
      const schema = allTools.find((t) => t.name === name)!.inputSchema as { required: string[]; properties: Record<string, unknown> };
      expect(schema.required).toEqual([]);
      expect(Object.keys(schema.properties)).toEqual(["message_id", "thread_id"]);
    }
  });
});

const CREATED = { data: { id: "Label_9", name: "Clients", type: "user", messageListVisibility: "hide", labelListVisibility: "labelShowIfUnread", color: { textColor: "#ffffff", backgroundColor: "#4a86e8" } } };

describe("label color and visibility", () => {
  it("the palette is Gmail's, lower case, with no repeats", () => {
    expect(LABEL_COLORS.length).toBe(new Set(LABEL_COLORS).size);
    expect(LABEL_COLORS.every((c) => /^#[0-9a-f]{6}$/.test(c))).toBe(true);
    for (const c of ["#000000", "#4a86e8", "#ffffff", "#fb4c2f", "#083018"]) expect(LABEL_COLORS).toContain(c);
  });

  it("create_label sends the color and visibility with the name, and says they were applied", async () => {
    const r = await call(
      "gmail_create_label",
      { name: "Clients", background_color: "#4A86E8", text_color: "#ffffff", label_list_visibility: "labelShowIfUnread", message_list_visibility: "hide" },
      [CREATED]
    );
    expect(r.isError, r.text).toBe(false);
    expect(r.calls).toEqual([
      {
        service: "gmail",
        resource: "users.labels",
        method: "create",
        params: { userId: "me" },
        jsonBody: {
          name: "Clients",
          labelListVisibility: "labelShowIfUnread",
          messageListVisibility: "hide",
          color: { backgroundColor: "#4a86e8", textColor: "#ffffff" },
        },
      },
    ]);
    expect(r.json()).toEqual({ ...CREATED.data, settings_applied: true });
  });

  it("an existing name is answered unchanged, with nothing applied, and says so", async () => {
    const existing = { id: "Label_9", name: "Clients", type: "user", color: { textColor: "#000000", backgroundColor: "#16a766" } };
    const r = await call("gmail_create_label", { name: "Clients", background_color: "#4a86e8", text_color: "#ffffff" }, [
      { throws: "Gmail API error 409: Label name exists or conflicts" },
      { data: { labels: [existing] } },
    ]);
    expect(r.isError, r.text).toBe(false);
    expect(r.json()).toEqual({ ...existing, existed: true, settings_applied: false });
    // Created, refused, listed: no patch of the existing label.
    expect(r.calls.map((c) => c.method)).toEqual(["create", "list"]);
  });

  it("a label created with settings whose answer came back empty is found by name and says they were applied", async () => {
    const r = await call("gmail_create_label", { name: "Clients", label_list_visibility: "labelHide" }, [
      { data: {} },
      { data: { labels: [CREATED.data] } },
    ]);
    expect(r.json()).toEqual({ ...CREATED.data, settings_applied: true });
  });

  it("refuses a color off Gmail's palette, listing the palette, and one color without the other, before any request", async () => {
    for (const tool of ["gmail_create_label", "gmail_update_label"]) {
      const base = tool === "gmail_create_label" ? { name: "Clients" } : { label_id: "Label_9" };
      const off = await call(tool, { ...base, background_color: "#123456", text_color: "#ffffff" }, []);
      expect(off.isError).toBe(true);
      expect(off.text).toContain("#123456");
      expect(off.text).toContain("#4a86e8");
      expect(off.calls).toHaveLength(0);
      const notHex = await call(tool, { ...base, background_color: "blue", text_color: "#ffffff" }, []);
      expect(notHex.isError).toBe(true);
      expect(notHex.calls).toHaveLength(0);
      const half = await call(tool, { ...base, text_color: "#ffffff" }, []);
      expect(half.isError).toBe(true);
      expect(half.text).toContain("background_color");
      expect(half.calls).toHaveLength(0);
    }
  });

  it("refuses a visibility Gmail does not have on create, before any request", async () => {
    const r = await call("gmail_create_label", { name: "Clients", message_list_visibility: "maybe" }, []);
    expect(r.isError).toBe(true);
    expect(r.calls).toHaveLength(0);
  });

  it("update_label sends a color alone as a patch of the label's color", async () => {
    const patched = { id: "Label_9", name: "Clients", type: "user", color: { textColor: "#000000", backgroundColor: "#fad165" } };
    const r = await call("gmail_update_label", { label_id: "Label_9", background_color: "#fad165", text_color: "#000000" }, [{ data: patched }]);
    expect(r.isError, r.text).toBe(false);
    expect(r.calls).toEqual([
      {
        service: "gmail",
        resource: "users.labels",
        method: "patch",
        params: { userId: "me", id: "Label_9" },
        jsonBody: { color: { backgroundColor: "#fad165", textColor: "#000000" } },
      },
    ]);
    expect(r.json()).toEqual(patched);
  });

  it("update_label with a rename and a color sends both", async () => {
    const r = await call("gmail_update_label", { label_id: "Label_9", name: "Clients 2", background_color: "#fad165", text_color: "#000000" }, [
      { data: { id: "Label_9" } },
    ]);
    expect(r.calls[0].jsonBody).toEqual({ name: "Clients 2", color: { backgroundColor: "#fad165", textColor: "#000000" } });
  });
});
