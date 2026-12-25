import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../create-server.js";
import { GwsClient } from "../gws-client.js";
import { GwsApiError, GwsUnreachableError, TransientGwsError } from "../google-api/errors.js";
import { ERROR_META_KEY, errorMetaFor } from "../error-meta.js";
import { retryClock } from "../google-api/rate-limit-retry.js";
import { MUTATE } from "./annotations.js";
import { handleDrive } from "./drive.js";
import { fakeClient, payload } from "./fake-client.test-helper.js";
import { allTools } from "./index.js";

/* drive_delete_trashed_file deletes one Drive file or folder for good, and
 * only an item that was itself moved to the Trash. The delete cannot be
 * taken back by the account, so it reads the item first and sends no delete
 * unless the item is in the Trash because it was trashed itself, is named
 * what the caller expects, and is one the account may delete. A folder goes
 * with the items in it that the account owns. The ids and names below are
 * made up. */

const TOOL = "drive_delete_trashed_file";
const FOLDER = "application/vnd.google-apps.folder";

/** What the one read asks Drive for. */
const FIELDS = "id,name,mimeType,trashed,explicitlyTrashed,driveId,capabilities(canDelete)";

/** What the answer says went with a folder, and what it did not look at. */
const WENT_WITH_A_FOLDER =
  "Drive deletes with a folder every item in it that this account owns. " +
  "An item in it that someone else owns is not deleted and stays with its owner. The contents were not listed or counted.";
const WENT_WITH_A_SHARED_DRIVE_FOLDER =
  "This folder was in a shared drive. Google's reference says a deleted folder takes with it the items in it that the account owns, " +
  "and does not say what that means for items a shared drive owns. The contents were not listed or counted.";

const trashedFile = {
  id: "fake-file-id",
  name: "Fixture plan",
  mimeType: "text/plain",
  trashed: true,
  explicitlyTrashed: true,
  capabilities: { canDelete: true },
};
const trashedFolder = { ...trashedFile, id: "fake-folder-id", name: "Fixture folder", mimeType: FOLDER };

const args = { file_id: "fake-file-id", expected_name: "Fixture plan" };
const folderArgs = { file_id: "fake-folder-id", expected_name: "Fixture folder" };

describe("drive_delete_trashed_file (fake client)", () => {
  it("reads the file once, then deletes it once, both with supportsAllDrives, and answers id, name, deleted, and kind", async () => {
    const { client, calls } = fakeClient([{ data: trashedFile }, { data: "" }]);
    const result = await handleDrive(client, TOOL, args);

    expect(calls).toEqual([
      { service: "drive", resource: "files", method: "get", params: { fileId: "fake-file-id", fields: FIELDS, supportsAllDrives: true } },
      { service: "drive", resource: "files", method: "delete", params: { fileId: "fake-file-id", supportsAllDrives: true } },
    ]);
    expect(payload(result)).toEqual({ id: "fake-file-id", name: "Fixture plan", deleted: true, kind: "file" });
  });

  it("deletes a trashed file in a shared drive the account manages", async () => {
    const { client, calls } = fakeClient([{ data: { ...trashedFile, driveId: "fake-drive-id" } }, { data: "" }]);
    const result = await handleDrive(client, TOOL, args);
    expect(calls.map((c) => c.method)).toEqual(["get", "delete"]);
    expect(payload(result)).toEqual({ id: "fake-file-id", name: "Fixture plan", deleted: true, kind: "file" });
  });

  it("deletes a folder that was itself trashed with one get and one delete, and says what went with it", async () => {
    const { client, calls } = fakeClient([{ data: trashedFolder }, { data: "" }]);
    const result = await handleDrive(client, TOOL, folderArgs);

    // Nothing lists or counts what is in the folder: two requests, as for a file.
    expect(calls).toEqual([
      { service: "drive", resource: "files", method: "get", params: { fileId: "fake-folder-id", fields: FIELDS, supportsAllDrives: true } },
      { service: "drive", resource: "files", method: "delete", params: { fileId: "fake-folder-id", supportsAllDrives: true } },
    ]);
    expect(payload(result)).toEqual({
      id: "fake-folder-id",
      name: "Fixture folder",
      deleted: true,
      kind: "folder",
      folder_contents: WENT_WITH_A_FOLDER,
    });
  });

  it("says less about what went with a folder in a shared drive, where the reference does not say", async () => {
    const { client, calls } = fakeClient([{ data: { ...trashedFolder, driveId: "fake-drive-id" } }, { data: "" }]);
    const result = await handleDrive(client, TOOL, folderArgs);
    expect(calls.map((c) => c.method)).toEqual(["get", "delete"]);
    expect(payload(result)).toEqual({
      id: "fake-folder-id",
      name: "Fixture folder",
      deleted: true,
      kind: "folder",
      folder_contents: WENT_WITH_A_SHARED_DRIVE_FOLDER,
    });
  });

  it("a file's answer carries no folder key", async () => {
    const { client } = fakeClient([{ data: trashedFile }, { data: "" }]);
    expect(Object.keys(payload(await handleDrive(client, TOOL, args)))).toEqual(["id", "name", "deleted", "kind"]);
  });

  const ONLY_BECAUSE = (name: string) =>
    `drive_delete_trashed_file: ${JSON.stringify(name)} is in the Trash only because a folder it is in was trashed, so nothing was deleted. ` +
    "This tool deletes an item that was itself moved to the Trash: the folder that was trashed, or this item once it is trashed itself.";

  it.each([
    [
      "a file that is not in the Trash",
      { ...trashedFile, trashed: false, explicitlyTrashed: false },
      args,
      'drive_delete_trashed_file: "Fixture plan" is not in the Trash, so nothing was deleted. drive_trash_file moves it to the Trash first.',
    ],
    [
      "a folder that is not in the Trash",
      { ...trashedFolder, trashed: false, explicitlyTrashed: false },
      folderArgs,
      'drive_delete_trashed_file: "Fixture folder" is not in the Trash, so nothing was deleted. drive_trash_file moves it to the Trash first.',
    ],
    [
      "a file Drive reports no trashed state for",
      { id: "fake-file-id", name: "Fixture plan", mimeType: "text/plain" },
      args,
      'drive_delete_trashed_file: "Fixture plan" is not in the Trash, so nothing was deleted. drive_trash_file moves it to the Trash first.',
    ],
    [
      "a file that is in the Trash only because its folder is",
      { ...trashedFile, explicitlyTrashed: false },
      args,
      ONLY_BECAUSE("Fixture plan"),
    ],
    [
      "a folder that is in the Trash only because a folder above it is",
      { ...trashedFolder, explicitlyTrashed: false },
      folderArgs,
      ONLY_BECAUSE("Fixture folder"),
    ],
    [
      "a trashed item Drive does not say was itself trashed",
      { id: "fake-file-id", name: "Fixture plan", mimeType: "text/plain", trashed: true, capabilities: { canDelete: true } },
      args,
      'drive_delete_trashed_file: Drive did not report whether "Fixture plan" was itself moved to the Trash, so nothing was deleted.',
    ],
    [
      "a name that is not the file's",
      { ...trashedFile, name: "Fixture plan (final)" },
      args,
      'drive_delete_trashed_file: expected_name does not match. The file with this id is named "Fixture plan (final)", ' +
        'and expected_name was "Fixture plan". Nothing was deleted.',
    ],
    [
      "a name that is not the folder's",
      { ...trashedFolder, name: "Fixture folder (old)" },
      folderArgs,
      'drive_delete_trashed_file: expected_name does not match. The folder with this id is named "Fixture folder (old)", ' +
        'and expected_name was "Fixture folder". Nothing was deleted.',
    ],
    [
      "a file outside a shared drive that the account does not own",
      { ...trashedFile, capabilities: { canDelete: false } },
      args,
      'drive_delete_trashed_file: Drive reports that this account may not delete "Fixture plan" for good, so nothing was deleted. ' +
        "It is not in a shared drive, where that usually means the account is not its owner.",
    ],
    [
      "a folder in a shared drive the account does not manage",
      { ...trashedFolder, driveId: "fake-drive-id", capabilities: { canDelete: false } },
      folderArgs,
      'drive_delete_trashed_file: Drive reports that this account may not delete "Fixture folder" for good, so nothing was deleted. ' +
        "It is in a shared drive, where that usually means the account is not a manager of the drive.",
    ],
  ])("refuses %s in its own sentence, after the one read and with no delete sent", async (_label, meta, given, sentence) => {
    const { client, calls } = fakeClient([{ data: meta }]);
    const refusal = await handleDrive(client, TOOL, given).catch((err: unknown) => err);

    expect(refusal).toBeInstanceOf(Error);
    expect((refusal as Error).message).toBe(sentence);
    expect(calls.map((c) => c.method)).toEqual(["get"]);
    // The plugin's own refusal of a request it will not send, never a
    // provider failure.
    expect(refusal).not.toBeInstanceOf(GwsApiError);
    expect(errorMetaFor(refusal)).toEqual({ kind: "refused" });
  });

  it.each([
    ["another case", "fixture plan"],
    ["a space after it", "Fixture plan "],
    ["a space before it", " Fixture plan"],
    ["part of it", "Fixture"],
    ["nothing", ""],
  ])("compares the name exactly: %s is not a match", async (_label, expected_name) => {
    const { client, calls } = fakeClient([{ data: trashedFile }]);
    await expect(handleDrive(client, TOOL, { file_id: "fake-file-id", expected_name })).rejects.toThrow(/expected_name does not match/);
    expect(calls.map((c) => c.method)).toEqual(["get"]);
  });

  it("a refusal for what the account may do states what Drive reported and the usual cause, never a certainty", async () => {
    for (const meta of [
      { ...trashedFile, capabilities: { canDelete: false } },
      { ...trashedFile, driveId: "fake-drive-id", capabilities: { canDelete: false } },
    ]) {
      const { client } = fakeClient([{ data: meta }]);
      const said = ((await handleDrive(client, TOOL, args).catch((err: unknown) => err)) as Error).message;
      expect(said).toContain("Drive reports that this account may not delete");
      expect(said).toContain("usually means");
      expect(said).not.toMatch(/\bonly\b/);
    }
  });

  /* Two names can differ and print the same: one form of an accented letter
   * against another, or a full-width letter against a plain one. The compare
   * stays exact, so the delete is refused, and the refusal says why two
   * names that look identical did not match. */
  const LOOK_ALIKE = " The two names differ only in characters that look alike.";
  const WRONG_NAME = (name: string, expected: string) =>
    `drive_delete_trashed_file: expected_name does not match. The file with this id is named ${JSON.stringify(name)}, ` +
    `and expected_name was ${JSON.stringify(expected)}. Nothing was deleted.`;

  it.each([
    ["an accented letter as one character against a letter and a combining accent", "Caf\u00e9 plan", "Cafe\u0301 plan"],
    ["the same the other way round", "Cafe\u0301 plan", "Caf\u00e9 plan"],
    ["a full-width letter against a plain one", "\uff26ixture plan", "Fixture plan"],
    ["the same the other way round", "Fixture plan", "\uff26ixture plan"],
  ])("refuses a name that differs only in Unicode form, and says the two look alike: %s", async (_label, held, expected_name) => {
    expect(held).not.toBe(expected_name);
    const { client, calls } = fakeClient([{ data: { ...trashedFile, name: held } }]);
    const refusal = await handleDrive(client, TOOL, { file_id: "fake-file-id", expected_name }).catch((err: unknown) => err);

    expect((refusal as Error).message).toBe(WRONG_NAME(held, expected_name) + LOOK_ALIKE);
    expect(calls.map((c) => c.method)).toEqual(["get"]);
    expect(errorMetaFor(refusal)).toEqual({ kind: "refused" });
  });

  it.each([
    ["another name", "Fixture plan (final)"],
    ["another case", "fixture plan"],
    ["a space after it", "Fixture plan "],
    // Normalization folds forms of one character, not letters of two scripts.
    ["a Cyrillic letter in place of a Latin one", "Fixture pl\u0430n"],
    ["something that is not text", 7],
  ])("an ordinary mismatch is refused without that sentence: %s", async (_label, expected_name) => {
    const { client, calls } = fakeClient([{ data: trashedFile }]);
    const refusal = await handleDrive(client, TOOL, { file_id: "fake-file-id", expected_name }).catch((err: unknown) => err);

    expect((refusal as Error).message).toBe(WRONG_NAME("Fixture plan", expected_name as string));
    expect((refusal as Error).message).not.toContain("look alike");
    expect(calls.map((c) => c.method)).toEqual(["get"]);
  });

  it("checks in a fixed order: the Trash, then whether the item itself was trashed, then the name, then what the account may do", async () => {
    const all = { id: "fake-file-id", name: "Other", mimeType: FOLDER, trashed: false, explicitlyTrashed: false, capabilities: { canDelete: false } };
    const first = async (meta: Record<string, unknown>) => {
      const { client } = fakeClient([{ data: meta }]);
      return ((await handleDrive(client, TOOL, args).catch((err: unknown) => err)) as Error).message;
    };
    expect(await first(all)).toContain("is not in the Trash");
    expect(await first({ ...all, trashed: true })).toContain("only because a folder it is in was trashed");
    expect(await first({ ...all, trashed: true, explicitlyTrashed: true })).toContain("expected_name does not match");
    expect(await first({ ...all, trashed: true, explicitlyTrashed: true, name: "Fixture plan" })).toContain("may not delete");
  });

  it("refuses an item whose name Drive did not report, since there is nothing to compare", async () => {
    const { client, calls } = fakeClient([{ data: { id: "fake-file-id", mimeType: "text/plain", trashed: true, explicitlyTrashed: true } }]);
    await expect(handleDrive(client, TOOL, args)).rejects.toThrow(
      "drive_delete_trashed_file: Drive reported no name for this item, so expected_name could not be checked. Nothing was deleted."
    );
    expect(calls.map((c) => c.method)).toEqual(["get"]);
  });

  it("refuses a blank file id before anything is read", async () => {
    const { client, calls } = fakeClient([]);
    await expect(handleDrive(client, TOOL, { file_id: "  ", expected_name: "Fixture plan" })).rejects.toThrow(/file_id/);
    expect(calls).toEqual([]);
  });

  it("lets Drive's own refusal of the delete through as the typed provider error", async () => {
    const refused = new GwsApiError("API error: 403 insufficientFilePermissions", 403, "insufficientFilePermissions");
    const { client, calls } = fakeClient([{ data: trashedFile }, { throws: refused }]);
    const err = await handleDrive(client, TOOL, args).catch((e: unknown) => e);
    expect(err).toBe(refused);
    expect(errorMetaFor(err)).toEqual({ kind: "http", status: 403, reason: "insufficientFilePermissions" });
    expect(calls.map((c) => c.method)).toEqual(["get", "delete"]);
  });

  /* A delete that got no answer may have happened: the request can reach
   * Drive and the answer be lost. So that failure does not say the delete
   * failed. It keeps the kind the transport gave it, which is never the
   * caller's, and says the item may or may not be gone. */
  const NO_ANSWER =
    'drive_delete_trashed_file: Drive did not answer the delete, so "Fixture plan" may or may not have been deleted. ' +
    "drive_get_file shows whether it still exists.";
  const timedOut = () => new TransientGwsError("drive files delete timed out (ETIMEDOUT)");
  const rawTimeout = () => new DOMException("The operation was aborted due to timeout", "TimeoutError");

  it.each([
    ["times out", timedOut, { kind: "transient" }],
    ["loses its connection", () => new TransientGwsError("drive files delete could not reach Google: ECONNRESET"), { kind: "transient" }],
    ["cannot reach Google", () => new GwsUnreachableError("drive files delete could not reach Google: UND_ERR_SOCKET"), { kind: "unreachable" }],
    ["times out while its answer is read", rawTimeout, { kind: "unreachable" }],
  ])("a delete that %s says the item may or may not be gone, as a failure that is not the caller's", async (_label, failure, meta) => {
    const thrown = failure();
    const { client, calls } = fakeClient([{ data: trashedFile }, { throws: thrown }]);
    const err = await handleDrive(client, TOOL, args).catch((e: unknown) => e);

    expect((err as Error).message).toBe(NO_ANSWER);
    // The same error, reworded: its class decides whose failure it was.
    expect(err).toBe(thrown);
    expect(errorMetaFor(err)).toEqual(meta);
    expect(calls.map((c) => c.method)).toEqual(["get", "delete"]);
    // It does not say the delete failed, or that a retry usually works.
    expect((err as Error).message).not.toMatch(/failed|retry|transient/i);
  });

  it("a read that times out is as it was: nothing was sent to delete, and the failure keeps its own words", async () => {
    const thrown = new TransientGwsError("drive files get timed out (ETIMEDOUT)");
    const said = thrown.message;
    const { client, calls } = fakeClient([{ throws: thrown }]);
    const err = await handleDrive(client, TOOL, args).catch((e: unknown) => e);

    expect(err).toBe(thrown);
    expect((err as Error).message).toBe(said);
    expect((err as Error).message).not.toContain("may or may not");
    expect(errorMetaFor(err)).toEqual({ kind: "transient" });
    expect(calls.map((c) => c.method)).toEqual(["get"]);
  });

  it.each([
    ["a 503", () => new TransientGwsError('API error: {"error":{"code":503,"message":"Backend Error"}}', 503), { kind: "transient", status: 503 }],
    ["a 404", () => new GwsApiError("API error: 404 notFound", 404, "notFound"), { kind: "http", status: 404, reason: "notFound" }],
  ])("an answer from Drive to the delete, %s, keeps its own words: Drive did answer", async (_label, failure, meta) => {
    const thrown = failure();
    const said = thrown.message;
    const { client } = fakeClient([{ data: trashedFile }, { throws: thrown }]);
    const err = await handleDrive(client, TOOL, args).catch((e: unknown) => e);

    expect(err).toBe(thrown);
    expect((err as Error).message).toBe(said);
    expect(errorMetaFor(err)).toEqual(meta);
  });
});

describe("drive_delete_trashed_file as it is served", () => {
  const served = allTools.find((t) => t.name === TOOL)!;

  it("takes an id and the name the caller expects, both required", () => {
    expect(Object.keys(served.inputSchema.properties)).toEqual(["file_id", "expected_name"]);
    expect(served.inputSchema.required).toEqual(["file_id", "expected_name"]);
    for (const property of Object.values(served.inputSchema.properties)) {
      expect((property as { type?: string }).type).toBe("string");
    }
    const fileId = (served.inputSchema.properties.file_id as { description: string }).description;
    expect(fileId).toContain("file or folder");
  });

  it("is marked as destroying existing state, under a title that says what happens", () => {
    expect(served.annotations).toEqual(MUTATE("Delete file or folder from Trash for good"));
    expect(served.annotations).toEqual({ title: "Delete file or folder from Trash for good", readOnlyHint: false, destructiveHint: true });
  });

  it("describes what it does, what it needs, what goes with a folder, and its limits", () => {
    for (const words of [
      "Deletes one Google Drive file or folder for good",
      "itself moved to the Trash",
      "drive_trash_file",
      "expected_name",
      "exactly",
      "only because a folder it is in was trashed",
      "Outside a shared drive, deleting a folder deletes with it every item in it that the account owns",
      "someone else owns is not deleted",
      "not listed or counted",
      "does not go back to the Trash",
      "an administrator may be able to recover deleted Drive items for up to 25 days",
      "ends access for everyone it was shared with",
      "shared drive",
      "manager",
      "owner",
      "between the check and the delete",
      "folder_contents",
    ]) {
      expect(served.description, words).toContain(words);
    }
    // What is in a folder that others own is not deleted, so the description never says everything is.
    expect(served.description).not.toMatch(/everything in it/i);
    // The reference states the owned-items rule for a user's own items, and the help page speaks of
    // an emptied trash, so neither is claimed for a shared drive's folder or as a certainty.
    expect(served.description).not.toMatch(/an administrator can recover/);
    expect(served.description.match(/deletes with it/g)).toHaveLength(1);
  });

  it("says who refuses a delete the account may not make: the tool when Drive reports it, Drive otherwise", () => {
    expect(served.description).toContain(
      "In a shared drive only a manager of the drive can delete an item for good, and outside a shared drive only its owner can; " +
        "for anyone else the delete is refused, by this tool when Drive reports the account may not delete the item and by Drive otherwise. "
    );
    // The tool refuses only on what Drive reports, so it does not claim every such call.
    expect(served.description).not.toContain("the call is refused");
  });
});

/* Through the MCP server the way the gateway calls it, against a stubbed
 * fetch: the requests that would reach Google, and the answer a caller
 * reads. */

const TOKEN = "fixture-bearer-not-a-real-token";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const googleError = (code: number, message: string, reason: string) =>
  json({ error: { code, message, errors: [{ message, domain: "global", reason }] } }, code);

type Sent = { method: string; path: string; query: string; body: string | null };
type Result = { isError?: boolean; content: Array<{ type: string; text: string }>; _meta?: Record<string, unknown> };

/** Answers each request to Drive's files from `answers`, in order. */
function drive(answers: Array<() => Response>) {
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
    const answer = answers.shift();
    if (!answer) throw new Error("no answer planned for this request");
    return answer();
  });
  return sent;
}

async function call(given: Record<string, unknown>): Promise<Result> {
  const server = createMcpServer(new GwsClient({ accessToken: TOKEN }));
  const [a, b] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(a), mcp.connect(b)]);
  return (await mcp.callTool({ name: TOOL, arguments: given })) as Result;
}

beforeEach(() => {
  vi.spyOn(retryClock, "sleep").mockResolvedValue();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("drive_delete_trashed_file through the server", () => {
  const QUERY = "fields=id%2Cname%2CmimeType%2Ctrashed%2CexplicitlyTrashed%2CdriveId%2Ccapabilities%28canDelete%29&supportsAllDrives=true";
  const GET = { method: "GET", path: "/drive/v3/files/fake-file-id", query: QUERY, body: null };
  const DELETE = { method: "DELETE", path: "/drive/v3/files/fake-file-id", query: "supportsAllDrives=true", body: null };

  it("sends one GET and then one DELETE, and answers id, name, deleted, and kind", async () => {
    const sent = drive([() => json(trashedFile), () => new Response(null, { status: 204 })]);
    const result = await call(args);

    expect(sent).toEqual([GET, DELETE]);
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(result.content[0].text)).toEqual({ id: "fake-file-id", name: "Fixture plan", deleted: true, kind: "file" });
  });

  it("a folder is the same two requests, and the answer says it was a folder and what went with it", async () => {
    const sent = drive([() => json(trashedFolder), () => new Response(null, { status: 204 })]);
    const result = await call(folderArgs);

    expect(sent).toEqual([
      { method: "GET", path: "/drive/v3/files/fake-folder-id", query: QUERY, body: null },
      { method: "DELETE", path: "/drive/v3/files/fake-folder-id", query: "supportsAllDrives=true", body: null },
    ]);
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(result.content[0].text)).toEqual({
      id: "fake-folder-id",
      name: "Fixture folder",
      deleted: true,
      kind: "folder",
      folder_contents: WENT_WITH_A_FOLDER,
    });
  });

  it("a refusal sends the GET and no DELETE, and is marked as the plugin's refusal", async () => {
    const sent = drive([() => json({ ...trashedFile, trashed: false, explicitlyTrashed: false })]);
    const result = await call(args);

    expect(sent).toEqual([GET]);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(
      'Error: drive_delete_trashed_file: "Fixture plan" is not in the Trash, so nothing was deleted. drive_trash_file moves it to the Trash first.'
    );
    expect(result._meta?.[ERROR_META_KEY]).toEqual({ kind: "refused" });
  });

  it("an id Drive cannot find answers in the plugin's not-found words, and nothing is deleted", async () => {
    const sent = drive([() => googleError(404, "File not found: fake-file-id.", "notFound")]);
    const result = await call(args);

    expect(sent).toEqual([GET]);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(
      /^Google Drive has no file or folder with the id fake-file-id in owner@example\.com\. [\s\S]*\(Google: 404 /
    );
    expect(result._meta?.[ERROR_META_KEY]).toMatchObject({ kind: "http", status: 404 });
  });

  it("Drive's refusal of the delete is the provider's, with its status and reason", async () => {
    const sent = drive([
      () => json(trashedFile),
      () => googleError(403, "The user does not have sufficient permissions for this file.", "insufficientFilePermissions"),
    ]);
    const result = await call(args);

    expect(sent).toEqual([GET, DELETE]);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/^Error: API error: \{"error":\{"code":403,/);
    expect(result._meta?.[ERROR_META_KEY]).toEqual({ kind: "http", status: 403, reason: "insufficientFilePermissions" });
  });

  const NO_ANSWER =
    'Error: drive_delete_trashed_file: Drive did not answer the delete, so "Fixture plan" may or may not have been deleted. ' +
    "drive_get_file shows whether it still exists.";
  const failing = (error: Error) => (): Response => {
    throw error;
  };

  it.each([
    ["times out", () => new DOMException("The operation was aborted due to timeout", "TimeoutError"), { kind: "transient" }],
    ["loses its connection", () => Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } }), { kind: "transient" }],
    ["cannot reach Google", () => Object.assign(new TypeError("fetch failed"), { cause: { code: "UND_ERR_SOCKET" } }), { kind: "unreachable" }],
  ])("a DELETE that %s is answered as a delete that may have happened, and is not the caller's failure", async (_label, failure, meta) => {
    const sent = drive([() => json(trashedFile), failing(failure())]);
    const result = await call(args);

    // One DELETE, never sent again.
    expect(sent).toEqual([GET, DELETE]);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(NO_ANSWER);
    expect(result._meta?.[ERROR_META_KEY]).toEqual(meta);
  });

  it("a GET that times out is as it was: no DELETE, and the transport's own words", async () => {
    const sent = drive([failing(new DOMException("The operation was aborted due to timeout", "TimeoutError"))]);
    const result = await call(args);

    expect(sent).toEqual([GET]);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("drive files get timed out (ETIMEDOUT)");
    expect(result.content[0].text).not.toContain("may or may not");
    expect(result._meta?.[ERROR_META_KEY]).toEqual({ kind: "transient" });
  });

  it("a call without expected_name is refused before anything is read", async () => {
    const sent = drive([]);
    const result = await call({ file_id: "fake-file-id" });
    expect(sent).toEqual([]);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("expected_name");
  });
});
