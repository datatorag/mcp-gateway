/**
 * hasRealCorrespondence on the answer the gateway really gets.
 *
 * readCorrespondence (suggestions.ts) calls gmail_list the old way, label
 * CATEGORY_PERSONAL and max_results 10, and hands the flattened text of the
 * answer to hasRealCorrespondence. The other tests feed the parser a list
 * written by hand; this one runs that exact call through the gws-mcp plugin's
 * own MCP server (over a fake Google client answering Gmail API shapes), then
 * flattens the result the way executeUserTool does, so a change to what
 * gmail_list answers for the old call shows up here.
 *
 * The addresses are invented.
 */

import path from "node:path";
import { pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { hasRealCorrespondence } from "./suggestion-generator";
import { flattenToolResult } from "../playground/tools";

type Plan = Array<{ data?: unknown }>;
type Calls = Array<Record<string, unknown>>;

let createMcpServer: (client: unknown, context?: Record<string, unknown>) => { connect(t: unknown): Promise<void> };
let fakeClient: (plan: Plan) => { client: unknown; calls: Calls };

beforeAll(async () => {
  const REPO_ROOT = path.resolve(__dirname, "../../../../..");
  // Imported by a computed URL, so the gateway's typecheck does not follow into the plugin.
  const plugin = (file: string) => import(/* @vite-ignore */ pathToFileURL(path.join(REPO_ROOT, "plugins/gws-mcp/src", file)).href);
  createMcpServer = (await plugin("create-server.ts")).createMcpServer;
  fakeClient = (await plugin("tools/fake-client.test-helper.ts")).fakeClient;
});

/** The call readCorrespondence makes, word for word. */
const OLD_CALL = { label: "CATEGORY_PERSONAL", max_results: 10 };

function metadataMessage(id: string, from: string) {
  return {
    data: {
      id,
      threadId: `t-${id}`,
      labelIds: ["CATEGORY_PERSONAL", "INBOX"],
      snippet: `snippet of ${id}`,
      payload: {
        partId: "",
        mimeType: "multipart/alternative",
        filename: "",
        headers: [
          { name: "From", value: from },
          { name: "To", value: "reader@example.test" },
          { name: "Cc", value: "team@example.test" },
          { name: "Subject", value: "Plans" },
          { name: "Date", value: "Fri, 4 Dec 2026 17:59:46 -0800" },
        ],
        body: { size: 0 },
      },
      sizeEstimate: 2048,
      historyId: "1",
      internalDate: "1765000000000",
    },
  };
}

async function gmailListThroughPlugin(plan: Plan, context?: Record<string, unknown>) {
  const { client, calls } = fakeClient(plan);
  const server = createMcpServer(client, context);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(a), mcp.connect(b)]);
  const result = (await mcp.callTool({ name: "gmail_list", arguments: OLD_CALL })) as Parameters<typeof flattenToolResult>[0];
  return { flat: flattenToolResult(result), calls };
}

describe("hasRealCorrespondence on gmail_list's real answer to the old call", () => {
  for (const [label, context] of [
    ["no account header", undefined],
    ["the account header", { account: "reader@example.test", otherAccounts: 1 }],
  ] as const) {
    it(`finds a person among notifications (${label})`, async () => {
      const ids = ["m1", "m2"];
      const { flat, calls } = await gmailListThroughPlugin(
        [
          { data: { messages: ids.map((id) => ({ id, threadId: `t-${id}` })), resultSizeEstimate: 2, nextPageToken: "123" } },
          metadataMessage("m1", "Example <no-reply@accounts.example.test>"),
          metadataMessage("m2", "Sam Lee <sam@example.test>"),
        ],
        context
      );
      expect(calls[0]).toMatchObject({ resource: "users.messages", method: "list", params: { labelIds: "CATEGORY_PERSONAL", maxResults: 10 } });
      expect(flat.isError).toBe(false);
      expect(hasRealCorrespondence(flat.text)).toBe(true);
    });

    it(`reads only notifications as no correspondence (${label})`, async () => {
      const { flat } = await gmailListThroughPlugin(
        [
          { data: { messages: [{ id: "m1", threadId: "t-m1" }], resultSizeEstimate: 1 } },
          metadataMessage("m1", "Example <notifications@example.test>"),
        ],
        context
      );
      expect(hasRealCorrespondence(flat.text)).toBe(false);
    });

    it(`reads an empty label as no correspondence (${label})`, async () => {
      const { flat } = await gmailListThroughPlugin([{ data: { resultSizeEstimate: 0 } }], context);
      expect(flat.text).toBe('"No messages found."');
      expect(hasRealCorrespondence(flat.text)).toBe(false);
    });
  }
});
