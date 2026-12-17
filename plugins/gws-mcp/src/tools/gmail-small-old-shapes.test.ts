import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../create-server.js";
import { fakeClient } from "./fake-client.test-helper.js";

/* Never break an existing caller, for the small Gmail items: draft content
 * in the drafts list, spam on a thread, and label color and visibility.
 * gmail_list_drafts, gmail_mark_spam, gmail_unmark_spam, gmail_create_label,
 * and gmail_update_label called the old way (only the arguments they took
 * before view, thread_id, and the color and visibility arguments) send
 * Google the same requests and answer the same text, refusals included.
 * The expected values are main's own output at 5f2fc20b, captured by running
 * that code on these fixtures before any change, and kept in
 * gmail-small-old-shapes.fixtures.json. Fixtures are Gmail API shapes as
 * Gmail sends them (drafts.list, messages.modify, labels.create,
 * labels.list, labels.patch). */

const here = path.dirname(fileURLToPath(import.meta.url));
type Recorded = { isError: boolean; text: string; calls: Array<Record<string, unknown>> };
type Plan = Parameters<typeof fakeClient>[0];

async function call(name: string, args: Record<string, unknown>, plan: Plan): Promise<Recorded> {
  const { client, calls } = fakeClient(plan);
  const server = createMcpServer(client);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(a), mcp.connect(b)]);
  const res = (await mcp.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
  expect(res.content).toHaveLength(1);
  return { isError: res.isError === true, text: res.content[0].text, calls: JSON.parse(JSON.stringify(calls)) };
}

const DRAFTS = {
  data: {
    drafts: [
      { id: "r-7295494201659373405", message: { id: "1a2811d84885d012", threadId: "1a2811d84885d012" } },
      { id: "r-1188020321458831020", message: { id: "1a27f5a0c3e1b9d4", threadId: "1a27f1e2b0c4a8f7" } },
    ],
    resultSizeEstimate: 2,
  },
};
const MODIFIED_SPAM = { data: { id: "1a243edcd30ad6e5", threadId: "1a243edcd30ad6e5", labelIds: ["SPAM", "CATEGORY_PERSONAL"] } };
const MODIFIED_INBOX = { data: { id: "1a243edcd30ad6e5", threadId: "1a243edcd30ad6e5", labelIds: ["CATEGORY_PERSONAL", "INBOX"] } };
const CREATED = {
  data: { id: "Label_7", name: "Clients/Acme", messageListVisibility: "show", labelListVisibility: "labelShow", type: "user" },
};
const LABELS = {
  data: {
    labels: [
      { id: "INBOX", name: "INBOX", messageListVisibility: "hide", labelListVisibility: "labelShow", type: "system" },
      { id: "Label_7", name: "Clients/Acme", type: "user", color: { textColor: "#ffffff", backgroundColor: "#4a86e8" } },
    ],
  },
};
const PATCHED = {
  data: { id: "Label_7", name: "Clients/Acme Corp", messageListVisibility: "hide", labelListVisibility: "labelHide", type: "user" },
};

/** Every old-style call pinned: [key, tool, arguments, Gmail's answers in order]. */
export const OLD_CALLS: Array<[string, string, Record<string, unknown>, () => Plan]> = [
  ["list_drafts_default", "gmail_list_drafts", {}, () => [DRAFTS]],
  ["list_drafts_none", "gmail_list_drafts", {}, () => [{ data: { resultSizeEstimate: 0 } }]],
  [
    "list_drafts_paged",
    "gmail_list_drafts",
    { max_results: 1, query: "subject:invoice", page_token: "09876543210" },
    () => [{ data: { drafts: [DRAFTS.data.drafts[0]], nextPageToken: "11223344556", resultSizeEstimate: 2 } }],
  ],
  ["mark_spam", "gmail_mark_spam", { message_id: "1a243edcd30ad6e5" }, () => [MODIFIED_SPAM]],
  ["unmark_spam", "gmail_unmark_spam", { message_id: "1a243edcd30ad6e5" }, () => [MODIFIED_INBOX]],
  ["mark_spam_bad_id", "gmail_mark_spam", { message_id: "not an id" }, () => []],
  // message_id sent as null, straight to the plugin. The gateway let this
  // through on main (the key is present), so the plugin's words were the answer.
  ["mark_spam_null_id", "gmail_mark_spam", { message_id: null }, () => []],
  ["unmark_spam_null_id", "gmail_unmark_spam", { message_id: null }, () => []],
  ["create_label", "gmail_create_label", { name: "Clients/Acme" }, () => [CREATED]],
  [
    "create_label_exists",
    "gmail_create_label",
    { name: "Clients/Acme" },
    () => [{ throws: "Gmail API error 409: Label name exists or conflicts" }, LABELS],
  ],
  ["create_label_empty_body", "gmail_create_label", { name: "Clients/Acme" }, () => [{ data: {} }, LABELS]],
  ["update_label_rename", "gmail_update_label", { label_id: "Label_7", name: "Clients/Acme Corp" }, () => [PATCHED]],
  [
    "update_label_visibility",
    "gmail_update_label",
    { label_id: "Label_7", label_list_visibility: "labelHide", message_list_visibility: "hide" },
    () => [PATCHED],
  ],
  ["update_label_empty_body", "gmail_update_label", { label_id: "Label_7", name: "Clients/Acme Corp" }, () => [{ data: {} }]],
  ["update_label_nothing", "gmail_update_label", { label_id: "Label_7" }, () => []],
];

export async function record(): Promise<Record<string, Recorded>> {
  const out: Record<string, Recorded> = {};
  for (const [key, tool, args, plan] of OLD_CALLS) out[key] = await call(tool, args, plan());
  return out;
}

const fixtures = path.join(here, "gmail-small-old-shapes.fixtures.json");

describe("the small Gmail items called the old way answer and ask what they did on main", () => {
  // Read when a test runs, so this module's cases can be imported alone.
  const pinned = () => JSON.parse(readFileSync(fixtures, "utf8")) as Record<string, Recorded>;

  it("pins every old call, and no other", () => {
    expect(Object.keys(pinned()).filter((k) => k !== "_note").sort()).toEqual(OLD_CALLS.map(([k]) => k).sort());
  });

  for (const [key, tool, args, plan] of OLD_CALLS) {
    it(`${key}: ${tool} ${JSON.stringify(args)}`, async () => {
      const was = pinned()[key];
      const now = await call(tool, args, plan());
      expect(now.isError).toBe(was.isError);
      expect(now.text).toBe(was.text);
      expect(now.calls).toEqual(was.calls);
    });
  }
});

/* message_id stops being required on the spam tools, because a thread_id may
 * stand in its place. A call with neither was refused by the gateway; the
 * plugin now refuses it in the gateway's old words, captured from main's
 * gateway on main's schemas. Nothing reaches Google. */
describe("a spam call with no message_id, made the old way, is refused in the gateway's old words", () => {
  const refusals = () =>
    JSON.parse(readFileSync(path.join(here, "gmail-spam-refusals.fixtures.json"), "utf8")) as Record<
      string,
      { tool: string; args: Record<string, unknown>; text: string }
    >;

  for (const key of ["mark_spam_missing_id", "unmark_spam_missing_id"]) {
    it(key, async () => {
      const pinned = refusals()[key];
      const now = await call(pinned.tool, pinned.args, []);
      expect(now.isError).toBe(true);
      expect(now.text).toBe(pinned.text);
      expect(now.calls).toHaveLength(0);
    });
  }
});

/* view: "ids" is the default made explicit. A call naming it makes exactly
 * the requests, and gives exactly the answer, main gives the same call with
 * no view, held against main's own capture of that call. */
describe("gmail_list_drafts with view ids answers as main answers the call with no view", () => {
  const pinned = () => JSON.parse(readFileSync(fixtures, "utf8")) as Record<string, Recorded>;
  for (const key of ["list_drafts_default", "list_drafts_none", "list_drafts_paged"]) {
    it(key, async () => {
      const [, tool, args, plan] = OLD_CALLS.find(([k]) => k === key)!;
      const was = pinned()[key];
      const now = await call(tool, { ...args, view: "ids" }, plan());
      expect(now.isError).toBe(was.isError);
      expect(now.text).toBe(was.text);
      expect(now.calls).toEqual(was.calls);
    });
  }
});
