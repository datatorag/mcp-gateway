import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../create-server.js";
import { callContextFrom, type CallContext } from "../call-context.js";
import { fakeClient } from "./fake-client.test-helper.js";

/* A draft's gmail_url opens the mailbox of the account the draft was made in.
 * `/u/0/` is the browser's first signed-in Google account, which is the right
 * mailbox only by luck. The gateway tells the plugin which account a call runs
 * as (the X-DataToRAG-Account header, read in call-context.ts), so the link
 * names that account with `authuser`. With no header the link is exactly
 * today's, so a path that sends none gets nothing worse. Through the MCP
 * server, the way the gateway calls it. */

type Result = { isError?: boolean; content: Array<{ text: string }> };

const NO_SIG = { data: { sendAs: [{ isDefault: true, signature: "" }] } };
const created = { data: { id: "d1", message: { id: "m1", threadId: "t1" } } };
const draftArgs = { to: "a@example.test", subject: "Hi", body: "Hello there" };
const TODAY = "https://mail.google.com/mail/u/0/#drafts?compose=m1";

async function call(
  name: string,
  args: Record<string, unknown>,
  plan: Parameters<typeof fakeClient>[0],
  context?: CallContext
) {
  const { client } = fakeClient(plan);
  const server = createMcpServer(client, context);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(a), mcp.connect(b)]);
  const res = (await mcp.callTool({ name, arguments: args })) as Result;
  expect(res.isError).toBeFalsy();
  return JSON.parse(res.content[0].text) as Record<string, unknown>;
}

const createDraft = (context?: CallContext) => call("gmail_create_draft", draftArgs, [NO_SIG, created], context);
const updateDraft = (context?: CallContext) =>
  call("gmail_update_draft", { draft_id: "d1", ...draftArgs }, [NO_SIG, { data: { message: { threadId: "t1" } } }, created], context);

describe("the draft link names the account the draft was made in", () => {
  it("gmail_create_draft: authuser is the header's address", async () => {
    const answer = await createDraft({ account: "agent.two@example.test" });
    expect(answer.gmail_url).toBe("https://mail.google.com/mail/?authuser=agent.two%40example.test#drafts?compose=m1");
  });

  it("gmail_update_draft: the same link", async () => {
    const answer = await updateDraft({ account: "agent.two@example.test" });
    expect(answer.gmail_url).toBe("https://mail.google.com/mail/?authuser=agent.two%40example.test#drafts?compose=m1");
  });

  it("the address is url-encoded, from the header as the gateway sends it", async () => {
    // The gateway percent-encodes the header; call-context decodes it; the
    // link encodes it again for the query string, so a plus stays a plus.
    const context = callContextFrom({ "x-datatorag-account": encodeURIComponent("first+tag@example.test") });
    const answer = await createDraft(context);
    expect(answer.gmail_url).toBe("https://mail.google.com/mail/?authuser=first%2Btag%40example.test#drafts?compose=m1");
  });

  it("with no header the link is exactly today's", async () => {
    expect((await createDraft()).gmail_url).toBe(TODAY);
    expect((await createDraft(callContextFrom({}))).gmail_url).toBe(TODAY);
    expect((await updateDraft()).gmail_url).toBe(TODAY);
  });
});

describe("the old answer shape, for a call made the old way", () => {
  // gmail_create_draft and gmail_update_draft answered these keys, in this
  // order, with these types, before the link changed. They still do, with or
  // without the header; only the link's text differs.
  const shape = (answer: Record<string, unknown>) => Object.entries(answer).map(([k, v]) => [k, typeof v]);
  const OLD_SHAPE = [
    ["id", "string"],
    ["message", "object"],
    ["gmail_url", "string"],
    ["signature", "string"],
  ];

  it("gmail_create_draft with no header: today's keys, types, and values", async () => {
    const answer = await createDraft();
    expect(shape(answer)).toEqual(OLD_SHAPE);
    expect(answer).toEqual({ id: "d1", message: { id: "m1", threadId: "t1" }, gmail_url: TODAY, signature: "none_set" });
  });

  it("gmail_create_draft with the header: the same keys and types", async () => {
    expect(shape(await createDraft({ account: "agent.two@example.test" }))).toEqual(OLD_SHAPE);
  });

  it("gmail_update_draft, with and without the header: the same keys and types", async () => {
    expect(shape(await updateDraft())).toEqual(OLD_SHAPE);
    expect(shape(await updateDraft({ account: "agent.two@example.test", otherAccounts: 2 }))).toEqual(OLD_SHAPE);
  });
});
