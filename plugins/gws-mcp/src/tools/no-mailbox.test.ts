import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../create-server.js";
import { GwsClient } from "../gws-client.js";
import { retryClock } from "../google-api/rate-limit-retry.js";
import { ERROR_META_KEY } from "../error-meta.js";
import type { CallContext } from "../call-context.js";

/* SCRUM-536: a Google account with no Gmail. Gmail answers every request
 * from such an account with a 400 "Mail service not enabled", reason
 * failedPrecondition, and the plugin used to pass that through as is. The
 * answer now says the account has no Gmail, names it, and names the account
 * argument and list_connected_accounts; Google's own error follows. Through
 * the MCP server the way the gateway calls it, against a stubbed fetch that
 * answers with the body in provider-refusals.fixtures.json (whose entry says
 * which parts were recorded from Google and which were written from its
 * documentation). */

const here = path.dirname(fileURLToPath(import.meta.url));
type Fixture = { status: number; body: unknown };
const FIXTURES = JSON.parse(readFileSync(path.join(here, "provider-refusals.fixtures.json"), "utf8")) as Record<string, Fixture>;
const NO_MAIL = FIXTURES.gmail_mail_service_not_enabled;

const TOKEN = "fixture-bearer-not-a-real-token";
const ACCOUNT = "someone@example.com";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/** Every Gmail request answers as a mailbox-less account does; anything
 * else answers with `other` (a 404 unless a test says otherwise). */
function google(other: (path: string) => Response = () => json({ error: { code: 404, message: "Requested entity was not found.", status: "NOT_FOUND" } }, 404)) {
  const sent: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const p = decodeURIComponent(new URL(String(input)).pathname);
    sent.push(p);
    return p.startsWith("/gmail/") ? json(NO_MAIL.body, NO_MAIL.status) : other(p);
  });
  return sent;
}

type Result = { isError?: boolean; content: Array<{ text: string }>; _meta?: Record<string, unknown> };

async function call(name: string, args: Record<string, unknown>, context: CallContext = { account: ACCOUNT }): Promise<Result> {
  const server = createMcpServer(new GwsClient({ accessToken: TOKEN }), context);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(a), mcp.connect(b)]);
  return (await mcp.callTool({ name, arguments: args })) as Result;
}

beforeEach(() => {
  vi.spyOn(retryClock, "sleep").mockResolvedValue();
});
afterEach(() => {
  vi.restoreAllMocks();
});

const GOOGLE_TAIL = '(Google: 400 failedPrecondition, API error: {"error":{"code":400,"message":"Mail service not enabled","reason":"failedPrecondition"}})';

describe("a Google account with no Gmail (SCRUM-536)", () => {
  it.each([
    ["gmail_search", { query: "in:inbox" }],
    ["gmail_list", {}],
    ["gmail_list_drafts", {}],
    ["gmail_read", { message_id: "m-1" }],
  ] as const)("%s says the account has no Gmail, names it, and keeps Google's error", async (tool, args) => {
    google();
    const res = await call(tool, args);
    const text = res.content[0].text;
    expect(res.isError).toBe(true);
    expect(text).toBe(
      `${ACCOUNT} has no Gmail: Google answered that the mail service is not enabled for this account. ` +
        "That is a Google Workspace account whose admin has switched Gmail off, or a Google account made without Gmail. " +
        "The account argument runs the call as another connected Google account, and list_connected_accounts names the connected accounts. " +
        GOOGLE_TAIL
    );
  });

  // Ruled by HQ: the account can never serve the call, so the gateway does
  // not meter it. _meta keeps Google's 400 and its reason, and names the
  // fault, which the gateway reads from its own closed list.
  it("is Google's 400 in _meta with the fault no_mailbox beside Google's reason", async () => {
    google();
    const res = await call("gmail_search", { query: "x" });
    expect(res._meta?.[ERROR_META_KEY]).toEqual({ kind: "http", status: 400, reason: "failedPrecondition", fault: "no_mailbox" });
  });

  it("names the fault on gws_run's Gmail call too, and on no other failedPrecondition", async () => {
    google();
    const run = await call("gws_run", { service: "gmail", resource: "users.labels", method: "list", params: { userId: "me" } });
    expect(run._meta?.[ERROR_META_KEY]).toEqual({ kind: "http", status: 400, reason: "failedPrecondition", fault: "no_mailbox" });
    vi.restoreAllMocks();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      json({ error: { code: 400, message: "Precondition check failed.", errors: [{ message: "Precondition check failed.", domain: "global", reason: "failedPrecondition" }], status: "FAILED_PRECONDITION" } }, 400)
    );
    const other = await call("gmail_list", {});
    expect(other._meta?.[ERROR_META_KEY]).toEqual({ kind: "http", status: 400, reason: "failedPrecondition" });
  });

  it("covers gws_run on Gmail too, because it is keyed on the request's service", async () => {
    google();
    const res = await call("gws_run", { service: "gmail", resource: "users.labels", method: "list", params: { userId: "me" } });
    expect(res.content[0].text.startsWith(`${ACCOUNT} has no Gmail:`)).toBe(true);
  });

  it("says this Google account when the gateway sent no address, and makes no call to learn one", async () => {
    const sent = google();
    const res = await call("gmail_list", {}, {});
    expect(res.content[0].text.startsWith("This Google account has no Gmail:")).toBe(true);
    expect(sent.every((p) => p.startsWith("/gmail/"))).toBe(true);
    expect(sent).toHaveLength(1);
  });

  it("leaves a failedPrecondition with other words as Google's error", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      json({ error: { code: 400, message: "Precondition check failed.", errors: [{ message: "Precondition check failed.", domain: "global", reason: "failedPrecondition" }], status: "FAILED_PRECONDITION" } }, 400)
    );
    const res = await call("gmail_list", {});
    expect(res.content[0].text).toBe(
      'Error: API error: {"error":{"code":400,"message":"Precondition check failed.","reason":"failedPrecondition"}}'
    );
  });

  it("leaves the same words from another service as that service's error", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(json(NO_MAIL.body, NO_MAIL.status));
    const res = await call("drive_get_file", { file_id: "f-1" });
    expect(res.content[0].text.startsWith("Error: API error:")).toBe(true);
  });
});
