import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "./create-server.js";
import { GwsClient } from "./gws-client.js";
import { ERROR_META_KEY, errorMetaFor } from "./error-meta.js";
import { retryClock } from "./google-api/rate-limit-retry.js";
import { ResponseTooLargeError } from "./google-api/errors.js";
import { MAX_RESPONSE_BYTES } from "./google-api/direct-transport.js";
import { callContextFrom, type CallContext } from "./call-context.js";
import { handleDrive } from "./tools/drive.js";
import { fakeClient, payload } from "./tools/fake-client.test-helper.js";

/* GWS step 1, items 1, 3 and 4: a file drive_read_file cannot read is a tool
 * error, drive_search names the account it searched and says when Drive had
 * more, and a response over the size limit gives advice the tool can follow.
 * Through the MCP server the way the gateway calls it, against a stubbed
 * fetch that answers what Google answers. */

const TOKEN = "fixture-bearer-not-a-real-token";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

type Result = { isError?: boolean; content: Array<{ text: string }>; _meta?: Record<string, unknown> };

async function call(name: string, args: Record<string, unknown>, context?: CallContext) {
  const server = createMcpServer(new GwsClient({ accessToken: TOKEN }), context);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(a), mcp.connect(b)]);
  return (await mcp.callTool({ name, arguments: args })) as Result;
}

/** Google answers every request with `respond`; each URL is recorded. */
function google(respond: (url: URL) => Response) {
  const sent: URL[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = new URL(String(input));
    sent.push(url);
    return respond(url);
  });
  return sent;
}

beforeEach(() => {
  vi.spyOn(retryClock, "sleep").mockResolvedValue();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("drive_read_file on a file it does not read (item 1)", () => {
  it.each([
    ["a PDF", "Report.pdf", "application/pdf"],
    ["markdown", "notes.md", "text/markdown"],
    ["a saved email", "thread.eml", "message/rfc822"],
    ["an image", "photo.png", "image/png"],
  ])("%s is a tool error naming the type and file_download_link, reported as not the caller's fault", async (_, name, mimeType) => {
    google(() => json({ name, mimeType }));
    const res = await call("drive_read_file", { file_id: "file-1" });
    expect(res.isError).toBe(true);
    const text = res.content[0].text;
    // The old words stay in the text, so a caller matching them still matches.
    expect(text).toContain(`Unsupported file type: ${mimeType}`);
    expect(text).toContain(JSON.stringify(name));
    expect(text).toContain('file_download_link with {"type":"drive_file","file_id":"file-1"}');
    // Not metered: the same kind as the Notion meeting-notes refusal.
    expect(res._meta?.[ERROR_META_KEY]).toEqual({ kind: "crash", reason: "unsupported_type" });
  });

  it("a folder names drive_search, since there is no file to download", async () => {
    google(() => json({ name: "Q4", mimeType: "application/vnd.google-apps.folder" }));
    const res = await call("drive_read_file", { file_id: "folder-1" });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("is a folder");
    expect(res.content[0].text).toContain(`drive_search with "'folder-1' in parents"`);
    expect(res.content[0].text).not.toContain("drive_file");
    expect(res._meta?.[ERROR_META_KEY]).toEqual({ kind: "crash", reason: "unsupported_type" });
  });

  it("a Google file with no content to read says Drive stores none, and names no download that would fail", async () => {
    google(() => json({ name: "Survey", mimeType: "application/vnd.google-apps.form" }));
    const res = await call("drive_read_file", { file_id: "form-1" });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("Unsupported file type: application/vnd.google-apps.form");
    expect(res.content[0].text).toContain("drive_get_file");
    expect(res.content[0].text).not.toContain('"type":"drive_file"');
  });

  it("an Office file whose conversion fails is a tool error naming the conversion and the download route", async () => {
    const xlsx = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    const { client } = fakeClient([
      { data: { name: "Budget.xlsx", mimeType: xlsx } },
      { throws: "Google could not convert this file." },
    ]);
    const err = await handleDrive(client, "drive_read_file", { file_id: "office-1" }).then(
      () => null,
      (e: unknown) => e
    );
    expect(err).toBeInstanceOf(Error);
    const text = (err as Error).message;
    expect(text).toContain("could not convert");
    expect(text).toContain("Google Sheets");
    expect(text).toContain("Google could not convert this file.");
    expect(text).toContain('file_download_link with {"type":"drive_file","file_id":"office-1"}');
    expect(errorMetaFor(err)).toEqual({ kind: "crash", reason: "unsupported_type" });
  });

  it("a file it reads is still a success", async () => {
    google((url) => (url.searchParams.get("alt") === "media" ? new Response("a,b\n1,2") : json({ name: "t.csv", mimeType: "text/csv" })));
    const res = await call("drive_read_file", { file_id: "csv-1" });
    expect(res.isError).toBeFalsy();
    expect(JSON.parse(res.content[0].text).content).toBe("a,b\n1,2");
  });

  it.each([
    ["an object", '{"a":1}', '{"a":1}'],
    ["a number", "42", "42"],
    ["a boolean", "true", "true"],
    ["blank space at both ends", "\n  a,b\n1,2\n", "\n  a,b\n1,2\n"],
    ["nothing", "", ""],
    // The mark says how the file is encoded and is not part of its text.
    ["a byte order mark", "\ufeffa,b", "a,b"],
  ])("a text file holding %s comes back as its text", async (_, stored, content) => {
    google((url) => (url.searchParams.get("alt") === "media" ? new Response(stored) : json({ name: "t.txt", mimeType: "text/plain" })));
    const res = await call("drive_read_file", { file_id: "txt-1" });
    expect(JSON.parse(res.content[0].text).content).toBe(content);
  });

  it("a text file over the size limit is still refused as too large", async () => {
    google((url) =>
      url.searchParams.get("alt") === "media" ? new Response("x".repeat(MAX_RESPONSE_BYTES + 1)) : json({ name: "t.txt", mimeType: "text/plain" })
    );
    const res = await call("drive_read_file", { file_id: "txt-1" });
    expect(res._meta?.[ERROR_META_KEY]).toEqual({ kind: "crash", reason: "response_too_large" });
    expect(res.content[0].text).toContain("file_download_link saves the file");
  });
});

describe("drive_search says when Drive had more (item 3)", () => {
  it("asks Drive for nextPageToken and, when it comes back, says the results were cut", async () => {
    const { client, calls } = fakeClient([{ data: { files: [{ id: "a" }, { id: "b" }], nextPageToken: "tok" } }]);
    const out = payload(await handleDrive(client, "drive_search", { query: "name contains 'x'", page_size: 2 }));
    expect(String((calls[0].params as { fields: string }).fields)).toContain("nextPageToken");
    expect(out.files).toEqual([{ id: "a" }, { id: "b" }]);
    expect(out.truncated).toBe(true);
    expect(out.more_results).toBe(true);
    expect(out.results_note).toBe(
      "Drive has more matches than the 2 returned here. Narrow the query, or raise page_size (at most 1000)."
    );
    // The token is not handed on: there is no page_token parameter yet.
    expect(out).not.toHaveProperty("nextPageToken");
    // files stays the first key, which callers that take the first array read.
    expect(Object.keys(out)[0]).toBe("files");
  });

  it("says nothing was cut when Drive sent no token", async () => {
    const { client } = fakeClient([{ data: { files: [{ id: "a" }] } }]);
    const out = payload(await handleDrive(client, "drive_search", { query: "x" }));
    expect(out.truncated).toBe(false);
    expect(out).not.toHaveProperty("more_results");
    expect(out).not.toHaveProperty("results_note");
  });

  it("an empty answer is an empty list, not a missing key", async () => {
    const { client } = fakeClient([{ data: {} }]);
    const out = payload(await handleDrive(client, "drive_search", { query: "x" }));
    expect(out.files).toEqual([]);
    expect(out.truncated).toBe(false);
  });

  it.each([
    [undefined, 20],
    [5, 5],
    [5000, 1000],
    [-3, 1],
    [2.7, 2],
  ])("page_size %s is sent as %s", async (asked, sent) => {
    const { client, calls } = fakeClient([{ data: { files: [] } }]);
    await handleDrive(client, "drive_search", { query: "x", ...(asked === undefined ? {} : { page_size: asked }) });
    expect((calls[0].params as { pageSize: number }).pageSize).toBe(sent);
  });
});

describe("drive_search names the account it searched (item 3)", () => {
  const files = () => google(() => json({ files: [{ id: "a" }] }));

  it("echoes the account the gateway resolved", async () => {
    files();
    const res = await call("drive_search", { query: "x" }, { account: "work@example.com" });
    const out = JSON.parse(res.content[0].text);
    expect(out.account).toBe("work@example.com");
    expect(out).not.toHaveProperty("account_defaulted");
    expect(Object.keys(out)[0]).toBe("files");
  });

  it("when no account was named and others are connected, says it searched the default", async () => {
    files();
    const res = await call("drive_search", { query: "x" }, { account: "work@example.com", otherAccounts: 2 });
    const out = JSON.parse(res.content[0].text);
    expect(out.account).toBe("work@example.com");
    expect(out.account_defaulted).toBe(true);
    expect(out.account_note).toBe(
      "No account was named, so this searched work@example.com, the default; 2 other Google accounts are connected. Pass account to search another."
    );
  });

  it("says one other account in the singular", async () => {
    files();
    const res = await call("drive_search", { query: "x" }, { account: "work@example.com", otherAccounts: 1 });
    expect(JSON.parse(res.content[0].text).account_note).toContain("1 other Google account is connected.");
  });

  it("says nothing about an account when the gateway sent none", async () => {
    files();
    const out = JSON.parse((await call("drive_search", { query: "x" })).content[0].text);
    expect(out).not.toHaveProperty("account");
    expect(out).not.toHaveProperty("account_defaulted");
  });

  it("is on drive_search only in this step", async () => {
    google(() => json({ labels: [] }));
    const res = await call("gmail_list_labels", {}, { account: "work@example.com", otherAccounts: 2 });
    expect(res.content[0].text).not.toContain("work@example.com");
  });

  it("a caller cannot name the echoed account through the arguments", async () => {
    const sent = files();
    const res = await call("drive_search", { query: "x", account: "someone@example.com" }, { account: "work@example.com" });
    // The plugin's schema has no account argument: the call is refused.
    expect(res.isError).toBe(true);
    expect(sent).toHaveLength(0);
    expect(res.content[0].text).not.toContain("work@example.com");
  });
});

describe("callContextFrom: what the gateway's headers say", () => {
  it("reads the account, percent-decoded, and the count of other accounts", () => {
    expect(
      callContextFrom({ "x-datatorag-account": "j%C3%BCrgen%40example.com", "x-datatorag-other-accounts": "3" })
    ).toEqual({ account: "jürgen@example.com", otherAccounts: 3 });
  });

  it("is empty without the headers", () => {
    expect(callContextFrom({})).toEqual({});
  });

  it.each([
    ["a malformed escape", { "x-datatorag-account": "%E0%A4%A" }],
    ["a control character", { "x-datatorag-account": "a%0Ab@example.com" }],
    ["no @", { "x-datatorag-account": "example.com" }],
    ["too long", { "x-datatorag-account": `${"a".repeat(320)}@example.com` }],
    ["a repeated header", { "x-datatorag-account": ["a@example.com", "b@example.com"] }],
  ])("drops an account with %s", (_, headers) => {
    expect(callContextFrom(headers)).toEqual({});
  });

  it("drops a count that is not a small positive number, and a count without an account", () => {
    for (const n of ["0", "-1", "1.5", "abc", "99999"]) {
      expect(callContextFrom({ "x-datatorag-account": "a@example.com", "x-datatorag-other-accounts": n })).toEqual({
        account: "a@example.com",
      });
    }
    expect(callContextFrom({ "x-datatorag-other-accounts": "2" })).toEqual({});
  });
});

describe("a response over the size limit gives advice the tool can follow (item 4)", () => {
  const huge = () =>
    google(() => new Response("{}", { status: 200, headers: { "content-length": String(MAX_RESPONSE_BYTES + 1) } }));

  it("the transport throws a typed error that still states the limit", async () => {
    huge();
    const err = await new GwsClient({ accessToken: TOKEN }).api("tasks", "tasklists", "list").then(
      () => null,
      (e: unknown) => e
    );
    expect(err).toBeInstanceOf(ResponseTooLargeError);
    expect((err as Error).message).toContain(`larger than ${MAX_RESPONSE_BYTES} bytes`);
  });

  it("is the connector's limit, not the caller's mistake: crash, with the reason response_too_large", () => {
    // Ruled 2026-12-14: an answer too large for one call does not count
    // against the plan. The gateway reads this field, never the words.
    expect(errorMetaFor(new ResponseTooLargeError("files.get", MAX_RESPONSE_BYTES))).toEqual({
      kind: "crash",
      reason: "response_too_large",
    });
  });

  it.each([
    ["slides_get", { presentation_id: "p" }, ['{"type":"drive_export","file_id":"<id>","format":"txt"}']],
    ["drive_read_file", { file_id: "f" }, ['"type":"drive_file"', '"type":"drive_export"']],
    ["docs_get", { document_id: "d" }, ["start_index and end_index"]],
    ["gws_run", { service: "tasks", resource: "tasklists", method: "list" }, ["fields", "a narrower range", "fewer results per page"]],
    ["gmail_list_labels", {}, ["file_download_link"]],
  ])("%s", async (name, args, advice) => {
    huge();
    const res = await call(name, args);
    expect(res.isError).toBe(true);
    const text = res.content[0].text;
    expect(text).toContain(`larger than ${MAX_RESPONSE_BYTES} bytes`);
    for (const part of advice) expect(text).toContain(part);
    // The old advice named parameters most tools lack; only gws_run keeps it.
    if (name !== "gws_run") expect(text).not.toContain("fewer results per page");
    // gws_run is listed only for some accounts: no other tool's advice names it.
    if (name !== "gws_run") expect(text).not.toContain("gws_run");
    // Every tool that can hit the limit, gws_run included, reports it unmetered.
    expect(res._meta?.[ERROR_META_KEY]).toEqual({ kind: "crash", reason: "response_too_large" });
  });
});
