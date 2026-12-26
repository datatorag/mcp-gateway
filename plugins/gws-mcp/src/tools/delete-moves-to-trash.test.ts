import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../create-server.js";
import { GwsClient } from "../gws-client.js";
import { retryClock } from "../google-api/rate-limit-retry.js";
import { MUTATE } from "./annotations.js";
import { handleDocs } from "./docs.js";
import { handleDrive } from "./drive.js";
import { handleSheets } from "./sheets.js";
import { handleSlides } from "./slides.js";
import { fakeClient } from "./fake-client.test-helper.js";
import { allTools } from "./index.js";

/* docs_delete, sheets_delete, and slides_delete move the file to the Trash,
 * the way drive_trash_file does, so a wrong id is a file to restore and not
 * a file that is gone. Drive's files.delete skips the Trash and, on a
 * folder, deletes what is in it; none of the three sends it. */

const TOOLS = [
  { tool: "docs_delete", arg: "document_id", handler: handleDocs, answer: "Document moved to the Trash.", title: "Move document to Trash" },
  { tool: "sheets_delete", arg: "spreadsheet_id", handler: handleSheets, answer: "Spreadsheet moved to the Trash.", title: "Move spreadsheet to Trash" },
  { tool: "slides_delete", arg: "presentation_id", handler: handleSlides, answer: "Presentation moved to the Trash.", title: "Move presentation to Trash" },
] as const;

describe.each(TOOLS)("$tool moves the file to the Trash (fake client)", ({ tool, arg, handler, answer, title }) => {
  it("sends one files.update with trashed true, the request drive_trash_file sends for the same id, and no files.delete", async () => {
    const mine = fakeClient([{ data: { id: "fake-file-id", name: "Fixture file", trashed: true } }]);
    await handler(mine.client, tool, { [arg]: "fake-file-id" });

    const reference = fakeClient([{ data: { id: "fake-file-id", name: "Fixture file", trashed: true } }]);
    await handleDrive(reference.client, "drive_trash_file", { file_id: "fake-file-id" });

    expect(mine.calls).toEqual([
      {
        service: "drive",
        resource: "files",
        method: "update",
        params: { fileId: "fake-file-id", supportsAllDrives: true, fields: "id,name,trashed" },
        jsonBody: { trashed: true },
      },
    ]);
    expect(mine.calls).toEqual(reference.calls);
    expect(mine.calls.filter((c) => c.method === "delete")).toEqual([]);
  });

  it("answers one line of text, as it always has, that says where the file went", async () => {
    const { client } = fakeClient([{ data: { id: "fake-file-id", name: "Fixture file", trashed: true } }]);
    const result = await handler(client, tool, { [arg]: "fake-file-id" });
    expect(result).toEqual({ content: [{ type: "text", text: answer }] });
  });

  it("reads nothing about the id, so a folder's id is moved to the Trash like any other", async () => {
    const { client, calls } = fakeClient([{ data: { id: "fake-folder-id", name: "Fixture folder", trashed: true } }]);
    const result = await handler(client, tool, { [arg]: "fake-folder-id" });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: "update", params: { fileId: "fake-folder-id" }, jsonBody: { trashed: true } });
    expect(result.content[0].text).toBe(answer);
  });

  it("keeps its name, its one argument, and its hints, and describes a move to the Trash", () => {
    const served = allTools.find((t) => t.name === tool)!;
    expect(Object.keys(served.inputSchema.properties)).toEqual([arg]);
    expect(served.inputSchema.required).toEqual([arg]);
    expect(served.annotations).toEqual(MUTATE(title));
    const trash = allTools.find((t) => t.name === "drive_trash_file")!;
    expect(served.annotations.destructiveHint).toBe(trash.annotations.destructiveHint);
    expect(served.annotations.readOnlyHint).toBe(trash.annotations.readOnlyHint);
    for (const word of ["to the Trash", "restore", "30 days", "is shared with can still open it", "folder"]) {
      expect(served.description, word).toContain(word);
    }
    expect(served.description).not.toMatch(/permanent/i);
  });
});

describe("drive_trash_file describes the same move, for a file or folder", () => {
  const trash = allTools.find((t) => t.name === "drive_trash_file")!;

  it("says where the item goes, how long it can be restored, and that it stays shared, in the three delete tools' words", () => {
    for (const word of ["to the Trash", "restore", "30 days", "is shared with can still open it", "folder"]) {
      expect(trash.description, word).toContain(word);
    }
    for (const words of [
      "where it can be restored for 30 days before Drive deletes it for good",
      "People the file or folder is shared with can still open it until it is deleted for good",
      "trashing a folder trashes what is inside it",
    ]) {
      expect(trash.description, words).toContain(words);
    }
    expect(trash.description).not.toContain("owner can restore");
    expect(trash.description).not.toMatch(/permanent/i);
  });

  it("names the tool that deletes a trashed file or folder for good, which every account that is served this description is served", () => {
    expect(allTools.some((t) => t.name === "drive_delete_trashed_file")).toBe(true);
    expect(trash.description).toContain(
      "can still open it until it is deleted for good. drive_delete_trashed_file deletes a trashed file or folder for good. "
    );
    // The whole description, so the sentence is held word for word.
    expect(trash.description).toBe(
      "Moves a file or folder in Google Drive to the Trash. Takes the file ID. The file or folder stays in the Trash, where it can be restored for 30 days before Drive deletes it for good; trashing a folder trashes what is inside it. " +
        "People the file or folder is shared with can still open it until it is deleted for good. drive_delete_trashed_file deletes a trashed file or folder for good. " +
        "Returns the item's ID, name, and its trashed state as Drive reports it afterwards. Works on any Drive item the account is allowed to trash, including Docs, Sheets, and Slides."
    );
  });

  it("keeps its name, its one argument, and its hints", () => {
    expect(Object.keys(trash.inputSchema.properties)).toEqual(["file_id"]);
    expect(trash.inputSchema.required).toEqual(["file_id"]);
    expect(trash.annotations).toEqual(MUTATE("Move Drive file to Trash"));
  });
});

/* Through the MCP server the way the gateway calls it, against a stubbed
 * fetch: the request that would reach Google, and the answer a caller reads
 * when Drive refuses, each held equal to drive_trash_file's. */

const TOKEN = "fixture-bearer-not-a-real-token";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const googleError = (code: number, message: string, reason: string) =>
  json({ error: { code, message, errors: [{ message, domain: "global", reason }] } }, code);

type Sent = { method: string; path: string; query: string; body: string | null };

function drive(answer: () => Response) {
  const sent: Sent[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/drive/v3/about") return json({ user: { emailAddress: "owner@example.com" } });
    sent.push({
      method: init?.method ?? "GET",
      path: decodeURIComponent(url.pathname),
      query: url.searchParams.toString(),
      body: typeof init?.body === "string" ? init.body : null,
    });
    return answer();
  });
  return sent;
}

type Result = { isError?: boolean; content: Array<{ type: string; text: string }>; _meta?: Record<string, unknown> };

async function call(name: string, args: Record<string, unknown>): Promise<Result> {
  const server = createMcpServer(new GwsClient({ accessToken: TOKEN }));
  const [a, b] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(a), mcp.connect(b)]);
  return (await mcp.callTool({ name, arguments: args })) as Result;
}

/** One call against one stubbed answer: what was sent, and what came back. */
async function against(answer: () => Response, name: string, args: Record<string, unknown>) {
  const sent = drive(answer);
  const result = await call(name, args);
  vi.restoreAllMocks();
  vi.spyOn(retryClock, "sleep").mockResolvedValue();
  return { sent, result };
}

beforeEach(() => {
  vi.spyOn(retryClock, "sleep").mockResolvedValue();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe.each(TOOLS)("$tool through the server", ({ tool, arg, answer }) => {
  it("sends the one request drive_trash_file sends, a PATCH and never a DELETE", async () => {
    const trashed = () => json({ id: "fake-file-id", name: "Fixture file", trashed: true });
    const mine = await against(trashed, tool, { [arg]: "fake-file-id" });
    const reference = await against(trashed, "drive_trash_file", { file_id: "fake-file-id" });

    expect(mine.sent).toEqual([
      { method: "PATCH", path: "/drive/v3/files/fake-file-id", query: "fields=id%2Cname%2Ctrashed&supportsAllDrives=true", body: '{"trashed":true}' },
    ]);
    expect(mine.sent).toEqual(reference.sent);
    expect(mine.result.isError).toBeFalsy();
    expect(mine.result.content).toEqual([{ type: "text", text: answer }]);
  });

  it("an id Drive cannot find answers as drive_trash_file answers it", async () => {
    const missing = () => googleError(404, "File not found: fake-gone-id.", "notFound");
    const mine = await against(missing, tool, { [arg]: "fake-gone-id" });
    const reference = await against(missing, "drive_trash_file", { file_id: "fake-gone-id" });

    expect(mine.result.isError).toBe(true);
    expect(mine.result.content[0].text).toMatch(
      /^Google Drive has no file or folder with the id fake-gone-id in owner@example\.com\. [\s\S]*\(Google: 404 /
    );
    expect(mine.result).toEqual(reference.result);
    expect(mine.sent.filter((s) => s.method === "DELETE")).toEqual([]);
  });

  it("a file the account may not change is Drive's refusal, marked as drive_trash_file's is", async () => {
    const refused = () => googleError(403, "The user does not have sufficient permissions for this file.", "insufficientFilePermissions");
    const mine = await against(refused, tool, { [arg]: "fake-locked-id" });
    const reference = await against(refused, "drive_trash_file", { file_id: "fake-locked-id" });

    expect(mine.result.isError).toBe(true);
    expect(mine.result.content[0].text).toMatch(/^Error: API error: \{"error":\{"code":403,/);
    expect(mine.result).toEqual(reference.result);
  });
});
