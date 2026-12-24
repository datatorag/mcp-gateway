import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../create-server.js";
import { GwsClient } from "../gws-client.js";
import { ERROR_META_KEY } from "../error-meta.js";
import { MAX_RESPONSE_BYTES } from "../google-api/direct-transport.js";
import { retryClock } from "../google-api/rate-limit-retry.js";

/* A failure while an attachment is looked up or read keeps its class, so a
 * Google outage is not reported as the caller's bad argument, and keeps the
 * words that name the file. Through the MCP server, the way the gateway
 * calls it, against a stubbed fetch that answers what Google answers. */

const FILE = "1AbCdEfGhIjKlMnOpQrStUvWxYz012345";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const refusal = (status: number, message: string) => json({ error: { code: status, message } }, status);

const PDF = { id: FILE, name: "report.pdf", mimeType: "application/pdf", size: "11" };
const SHEET = { id: FILE, name: "Budget", mimeType: "application/vnd.google-apps.spreadsheet" };

interface Google {
  meta?: () => Response;
  tabs?: () => Response;
  bytes?: () => Response;
}

/** Send one mail with one attachment. Anything not named answers normally. */
async function send(google: Google, attachment: unknown = FILE) {
  const uploads: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = new URL(String(input));
    if (url.pathname.includes("/settings/sendAs")) return json({ sendAs: [{ isDefault: true, signature: "" }] });
    if (url.pathname.includes("/drive/v3/about")) return json({ user: { emailAddress: "ada@example.com" } });
    if (url.pathname.includes("/values/")) return (google.bytes ?? (() => json({ values: [["a"]] })))();
    if (url.pathname.startsWith("/v4/spreadsheets/")) {
      return (google.tabs ?? (() => json({ sheets: [{ properties: { title: "Sheet1" } }] })))();
    }
    if (url.searchParams.get("alt") === "media") return (google.bytes ?? (() => new Response("%PDF-1.7 ok")))();
    if (url.pathname.startsWith("/drive/v3/files/")) return (google.meta ?? (() => json(PDF)))();
    uploads.push(url.pathname);
    return json({ id: "sent1", threadId: "t1" });
  });
  const server = createMcpServer(new GwsClient({ accessToken: "fixture-bearer-not-a-real-token" }));
  const [a, b] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(a), mcp.connect(b)]);
  const res = (await mcp.callTool({
    name: "gmail_send",
    arguments: { to: "ada@example.com", subject: "s", body: "x", attachments: [attachment] },
  })) as { isError?: boolean; content: Array<{ text: string }>; _meta?: Record<string, unknown> };
  return { failed: res.isError === true, text: res.content[0].text, meta: res._meta?.[ERROR_META_KEY], uploads };
}

/** A body that yields some bytes and then fails, as a dropped download does. */
const breaksWith = (error: unknown) => () =>
  new Response(
    new ReadableStream<Uint8Array>({
      start: (c) => c.enqueue(new TextEncoder().encode("%PDF")),
      pull: (c) => c.error(error),
    })
  );

beforeEach(() => {
  vi.spyOn(retryClock, "sleep").mockResolvedValue();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("a failure while an attachment is read keeps its class and its words", () => {
  const dropped = Object.assign(new Error("connect"), { code: "ECONNREFUSED" });
  const rejects = () => {
    throw new TypeError("fetch failed", { cause: dropped });
  };
  const csv = { file_id: FILE, as: "csv" };

  it.each<[string, Google, unknown, unknown, RegExp]>([
    [
      "Drive is down when the file is looked up",
      { meta: () => refusal(503, "Backend Error") },
      FILE,
      { kind: "transient", status: 503 },
      new RegExp(`Drive file ${FILE} could not be read .*Backend Error`, "s"),
    ],
    ["Drive cannot be reached", { meta: rejects }, FILE, { kind: "unreachable" }, /could not be read .*could not reach Google/s],
    [
      "Sheets is down when the tabs are listed",
      { meta: () => json(SHEET), tabs: () => refusal(503, "Backend Error") },
      csv,
      { kind: "transient", status: 503 },
      /The tabs of "Budget" could not be read: .*Backend Error/s,
    ],
    [
      "Drive is down when the bytes are asked for",
      { bytes: () => refusal(503, "Backend Error") },
      FILE,
      { kind: "transient", status: 503 },
      /Could not read attachment "report\.pdf": .*Backend Error/s,
    ],
    [
      "Google refuses the bytes",
      { bytes: () => refusal(403, "The user cannot download this file.") },
      FILE,
      { kind: "http", status: 403 },
      /Could not read attachment "report\.pdf": .*cannot download/s,
    ],
    [
      "the connection drops halfway through the file",
      { bytes: breaksWith(new TypeError("terminated", { cause: dropped })) },
      FILE,
      { kind: "unreachable" },
      /Could not read attachment "report\.pdf": terminated/,
    ],
    [
      "the download times out halfway through the file",
      { bytes: breaksWith(new DOMException("The operation was aborted due to timeout", "TimeoutError")) },
      FILE,
      { kind: "unreachable" },
      /Could not read attachment "report\.pdf": The operation was aborted due to timeout/,
    ],
    [
      "an exported tab is over the size limit",
      { meta: () => json(SHEET), bytes: () => new Response("x".repeat(MAX_RESPONSE_BYTES + 1)) },
      csv,
      { kind: "crash", reason: "response_too_large" },
      /Could not read attachment "Budget - Sheet1\.csv": .*larger than/,
    ],
  ])("%s", async (_, google, attachment, meta, words) => {
    const res = await send(google, attachment);
    expect(res.failed).toBe(true);
    expect(res.meta).toEqual(meta);
    expect(res.text).toMatch(words);
    expect(res.text).toContain("Nothing was sent.");
    expect(res.uploads).toEqual([]);
  });

  it("a Drive id Google does not have gets the not-found answer, which still says nothing was sent", async () => {
    const res = await send({ meta: () => refusal(404, `File not found: ${FILE}.`) });
    expect(res.meta).toEqual({ kind: "http", status: 404 });
    expect(res.text).toContain(`Google Drive has no file or folder with the id ${FILE} in ada@example.com.`);
    expect(res.text).toContain("Nothing was sent.");
    expect(res.uploads).toEqual([]);
  });

  it("the caller's own mistake is still a refusal", async () => {
    const res = await send({ meta: () => json({ ...PDF, name: "Q4", mimeType: "application/vnd.google-apps.folder" }) });
    expect(res.meta).toEqual({ kind: "refused" });
    expect(res.text).toContain("is a folder; only files can be attached. Nothing was sent.");
  });

  it("a file that reads is sent", async () => {
    const res = await send({});
    expect(res.failed).toBe(false);
    expect(res.uploads).toHaveLength(1);
  });
});
