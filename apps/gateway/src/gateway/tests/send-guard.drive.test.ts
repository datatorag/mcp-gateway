/**
 * The send guard's rule for `drive_delete_trashed_file`, Drive's delete for
 * good, which cannot be taken back. A test run may delete for good only a file it
 * made itself, which it knows by the id that file's create answered with,
 * and only under an `expected_name` that carries the smoke prefix and the
 * run's stamp. Every refusal has a control it allows. The ids are invented.
 */

import path from "node:path";
import { pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  DRIVE_DELETE_ARGUMENTS,
  checkSend,
  newDriveCreated,
  recordDriveCreated,
  type DriveCreated,
  type GuardLookups,
} from "./send-guard";
import { makeContextParts } from "./execute";
import { parseFixtureMap } from "./fixtures";

const READER = "reader@example.test";
const SENDER = "sender@example.test";
const STAMP = "a1b2c3d4";
const OWN = "1FakeRunFileIdFakeRunFileIdFake00";
const STANDING = "1StandingFixtureIdStandingFixture0";
const FOLDER = "1FakeRunFolderIdFakeRunFolderId00";
const NAME = `[smoke] DR16 ${STAMP}.txt`;
const TOOL = "gws-mcp__drive_delete_trashed_file";

const lookups = (): GuardLookups => ({
  readDraft: vi.fn().mockResolvedValue(null),
  readMessage: vi.fn().mockResolvedValue(null),
});

function created(...ids: string[]): DriveCreated {
  const set = newDriveCreated();
  for (const id of ids) set.add(id);
  return set;
}

const check = (args: Record<string, unknown>, drive: DriveCreated | null = created(OWN), runStamp: string = STAMP) =>
  checkSend(TOOL, args, {
    readerEmail: READER,
    senderEmail: SENDER,
    lookups: lookups(),
    runStamp,
    drive: drive === null ? undefined : { created: drive },
  });

const reason = async (p: Promise<{ ok: boolean; reason?: string }>) => {
  const verdict = await p;
  return verdict.ok ? "ok" : (verdict as { reason: string }).reason;
};

describe("a delete for good reaches only a file or folder this run created", () => {
  it("allows the run's own file under a name that carries the prefix and the stamp", async () => {
    expect(await reason(check({ file_id: OWN, expected_name: NAME }))).toBe("ok");
    // The account the runner injects is not an unknown argument.
    expect(await reason(check({ file_id: OWN, expected_name: NAME, account: SENDER }))).toBe("ok");
  });

  it("refuses a file the run did not create, whatever it is named", async () => {
    expect(await reason(check({ file_id: STANDING, expected_name: NAME }))).toBe(
      "send refused: drive_delete_trashed_file may delete for good only a file or folder this run created, known by the id its create answered with"
    );
  });

  it("refuses every delete when the run has recorded no file, or the guard was given no record", async () => {
    expect(await reason(check({ file_id: OWN, expected_name: NAME }, created()))).toMatch(/only a file or folder this run created/);
    expect(await reason(check({ file_id: OWN, expected_name: NAME }, null))).toMatch(/only a file or folder this run created/);
  });

  it.each([
    ["no id", undefined],
    ["an empty id", ""],
    ["an id with space around it", ` ${OWN} `],
    ["a link to the file", `https://drive.google.com/file/d/${OWN}/view`],
    ["a list", [OWN]],
    ["a number", 7],
  ])("refuses %s: the id checked is the id sent, character for character", async (_label, file_id) => {
    expect(await reason(check({ file_id, expected_name: NAME }, created(OWN, ` ${OWN} `)))).toBe(
      "send refused: drive_delete_trashed_file must name the file by its bare id"
    );
  });

  it.each([
    ["no name", undefined],
    ["a name without the prefix", `DR16 ${STAMP}.txt`],
    ["a name without the stamp", "[smoke] DR16.txt"],
    ["another run's stamp", "[smoke] DR16 99999999.txt"],
    ["a name that is not text", 7],
  ])("refuses %s: expected_name carries the smoke prefix and this run's stamp", async (_label, expected_name) => {
    expect(await reason(check({ file_id: OWN, expected_name }))).toBe(
      "send refused: drive_delete_trashed_file needs an expected_name that carries [smoke] and this run's stamp"
    );
  });

  it("refuses when the run has no stamp to check the name against", async () => {
    expect(await reason(check({ file_id: OWN, expected_name: "[smoke] DR16 .txt" }, created(OWN), ""))).toBe(
      "send refused: drive_delete_trashed_file needs an expected_name that carries [smoke] and this run's stamp"
    );
    // And when no stamp was given to the guard at all.
    const unstamped = checkSend(TOOL, { file_id: OWN, expected_name: NAME }, {
      readerEmail: READER,
      lookups: lookups(),
      drive: { created: created(OWN) },
    });
    expect(await reason(unstamped)).toMatch(/expected_name/);
  });

  it("refuses an argument it has no rule for, by name", async () => {
    expect(await reason(check({ file_id: OWN, expected_name: NAME, force: true }))).toBe(
      "send refused: drive_delete_trashed_file carries force, which the guard has no rule for"
    );
  });

  it("a wrong name that still carries the run's label passes, so the plugin's own refusal can be reached", async () => {
    expect(await reason(check({ file_id: OWN, expected_name: `[smoke] DR15 ${STAMP} not this name.txt` }))).toBe("ok");
  });

  it("moving a file to the Trash keeps no rule of its own, and is not held to this one", async () => {
    const verdict = await checkSend("gws-mcp__drive_trash_file", { file_id: STANDING }, { readerEmail: READER, lookups: lookups() });
    expect(verdict).toEqual({ ok: true });
  });

  describe("the guard knows every argument the plugin serves, so no valid call is refused for want of a rule", () => {
    let driveTools: Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }>;
    beforeAll(async () => {
      const REPO_ROOT = path.resolve(__dirname, "../../../../..");
      // Imported by a computed URL, so the gateway's typecheck does not follow into the plugin.
      const mod = await import(/* @vite-ignore */ pathToFileURL(path.join(REPO_ROOT, "plugins/gws-mcp/src/tools/drive.ts")).href);
      driveTools = mod.driveTools;
    });

    it("drive_delete_trashed_file", () => {
      const tool = driveTools.find((t) => t.name === "drive_delete_trashed_file")!;
      expect(Object.keys(tool.inputSchema.properties).sort()).toEqual([...DRIVE_DELETE_ARGUMENTS].filter((a) => a !== "account").sort());
    });
  });
});

describe("what the run created is recorded from each create's answer", () => {
  const text = (body: unknown) => JSON.stringify(body);

  it("records the id an upload answered with, the id a copy answered with, and the id a new folder answered with", () => {
    const set = newDriveCreated();
    recordDriveCreated(set, "gws-mcp__drive_upload_file", text({ file: { id: OWN, name: NAME } }));
    recordDriveCreated(set, "gws-mcp__drive_copy_file", text({ id: STANDING, name: "copy" }));
    recordDriveCreated(set, "gws-mcp__drive_create_folder", text({ id: FOLDER, name: "folder" }));
    expect([...set].sort()).toEqual([OWN, STANDING, FOLDER].sort());
  });

  it.each([
    ["a read's answer", "gws-mcp__drive_get_file", { id: OWN }],
    ["a search's answer", "gws-mcp__drive_search", { files: [{ id: OWN }] }],
    ["a trash's answer", "gws-mcp__drive_trash_file", { id: OWN, trashed: true }],
    ["a new folder that answered no id", "gws-mcp__drive_create_folder", { name: "folder" }],
    ["a tool of the same name under another plugin", "other-mcp__drive_upload_file", { file: { id: OWN } }],
    ["a folder made under another plugin's name", "other-mcp__drive_create_folder", { id: OWN }],
    ["an upload that answered no id", "gws-mcp__drive_upload_file", { file: { id: null } }],
    ["an upload whose id is not a bare id", "gws-mcp__drive_upload_file", { file: { id: `https://drive.google.com/file/d/${OWN}` } }],
    ["a copy whose id is not text", "gws-mcp__drive_copy_file", { id: 7 }],
  ])("records nothing from %s", (_label, tool, body) => {
    const set = newDriveCreated();
    recordDriveCreated(set, tool, text(body));
    expect([...set]).toEqual([]);
  });

  it("never throws on an answer that is not JSON", () => {
    const set = newDriveCreated();
    expect(() => recordDriveCreated(set, "gws-mcp__drive_upload_file", "not json")).not.toThrow();
    expect([...set]).toEqual([]);
  });
});

/* The delete's rule reads a folder's id, not what is in the folder, and a
 * deleted folder takes with it what the account owns in it. So nothing that
 * is not the run's own may be moved into a folder the run could delete. */
describe("a move into a folder this run created takes only what the run created", () => {
  const MOVE = "gws-mcp__drive_move_file";
  const FIXTURE_FOLDER = "1FixtureFolderIdFixtureFolderId000";
  const move = (args: Record<string, unknown>, drive: DriveCreated | null = created(OWN, FOLDER)) =>
    checkSend(MOVE, args, {
      readerEmail: READER,
      senderEmail: SENDER,
      lookups: lookups(),
      runStamp: STAMP,
      drive: drive === null ? undefined : { created: drive },
    });
  const REFUSED =
    "send refused: drive_move_file may move into a folder this run created only a file or folder this run created, known by the id its create answered with";

  it("refuses a fixture file moved into a folder the run created", async () => {
    expect(await reason(move({ file_id: STANDING, folder_id: FOLDER }))).toBe(REFUSED);
    // A fixture folder is held to the same rule as a fixture file.
    expect(await reason(move({ file_id: FIXTURE_FOLDER, folder_id: FOLDER }))).toBe(REFUSED);
  });

  it("allows a file the run created to move into a folder the run created", async () => {
    expect(await reason(move({ file_id: OWN, folder_id: FOLDER }))).toBe("ok");
    expect(await reason(move({ file_id: OWN, folder_id: FOLDER, account: SENDER }))).toBe("ok");
  });

  it("leaves a move to a folder the run did not create as it was", async () => {
    expect(await reason(move({ file_id: STANDING, folder_id: FIXTURE_FOLDER }))).toBe("ok");
    expect(await reason(move({ file_id: OWN, folder_id: FIXTURE_FOLDER }))).toBe("ok");
    // With no record of what the run created, no folder is the run's.
    expect(await reason(move({ file_id: STANDING, folder_id: FOLDER }, created()))).toBe("ok");
    expect(await reason(move({ file_id: STANDING, folder_id: FOLDER }, null))).toBe("ok");
  });

  it.each([
    ["no id for the moved item", { folder_id: FOLDER }],
    ["an id with space around it for the moved item", { file_id: ` ${OWN} `, folder_id: FOLDER }],
    ["a moved item that is not text", { file_id: [OWN], folder_id: FOLDER }],
    ["the run's folder named with space around its id", { file_id: OWN, folder_id: ` ${FOLDER} ` }],
    ["the run's folder named with space around its id, and a fixture file", { file_id: STANDING, folder_id: `${FOLDER} ` }],
  ])("refuses %s: the ids checked are the ids sent, character for character", async (_label, args) => {
    expect(await reason(move(args))).toMatch(/^send refused: drive_move_file /);
  });

  /* Drive takes the destination as a comma-separated list of folders, so a
   * destination that is not one bare id could name a folder the run made
   * beside one it did not, and would match neither as one string. */
  it.each([
    ["the run's folder after another folder", `${FIXTURE_FOLDER},${FOLDER}`],
    ["the run's folder before another folder", `${FOLDER},${FIXTURE_FOLDER}`],
    ["the run's folder twice", `${FOLDER},${FOLDER}`],
    ["a list with space in it", `${FIXTURE_FOLDER}, ${FOLDER}`],
    ["two folders the run did not make", `${FIXTURE_FOLDER},${STANDING}`],
    ["a link to the run's folder", `https://drive.google.com/drive/folders/${FOLDER}`],
    ["a list in place of a string", [FOLDER]],
    ["no destination", undefined],
    ["an empty destination", ""],
  ])("refuses a destination that is %s: it takes one bare folder id", async (_label, folder_id) => {
    const BARE = "send refused: drive_move_file must name its destination by one bare folder id";
    expect(await reason(move({ file_id: STANDING, folder_id }))).toBe(BARE);
    // Whatever is moved, and whatever the run has recorded.
    expect(await reason(move({ file_id: OWN, folder_id }))).toBe(BARE);
    expect(await reason(move({ file_id: STANDING, folder_id }, created()))).toBe(BARE);
    expect(await reason(move({ file_id: STANDING, folder_id }, null))).toBe(BARE);
  });

  it("the tools that create inside a folder keep no rule: what they put there is the run's own", async () => {
    const opts = { readerEmail: READER, lookups: lookups(), runStamp: STAMP, drive: { created: created(OWN, FOLDER) } };
    expect(await checkSend("gws-mcp__drive_upload_file", { file: { type: "content", name: NAME, base64: "eA==" }, folder_id: FOLDER }, opts)).toEqual({ ok: true });
    expect(await checkSend("gws-mcp__drive_copy_file", { file_id: STANDING, name: NAME, parent_id: FOLDER }, opts)).toEqual({ ok: true });
    expect(await checkSend("gws-mcp__drive_create_folder", { name: NAME, parent_id: FOLDER }, opts)).toEqual({ ok: true });
  });

  it("a move names its destination as the plugin serves it", async () => {
    const REPO_ROOT = path.resolve(__dirname, "../../../../..");
    const mod = await import(/* @vite-ignore */ pathToFileURL(path.join(REPO_ROOT, "plugins/gws-mcp/src/tools/drive.ts")).href);
    const tool = (mod.driveTools as Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }>).find((t) => t.name === "drive_move_file")!;
    expect(Object.keys(tool.inputSchema.properties).sort()).toEqual(["file_id", "folder_id"]);
  });
});

describe("through the runner's dispatch", () => {
  const fixtures = parseFixtureMap(JSON.stringify({ accounts: { sender: SENDER, reader: READER }, fixtures: { folder: "1FixtureFolderIdFixtureFolderId000" } }));
  const upload = { file: { type: "content", name: NAME, mime_type: "text/plain", base64: "eA==" }, folder_id: "1FixtureFolderIdFixtureFolderId000" };

  function run(answers: Record<string, { body: unknown; isError?: boolean }>) {
    const callTool = vi.fn(async (name: string) => {
      const answer = answers[name] ?? { body: {} };
      return { content: [{ type: "text", text: JSON.stringify(answer.body) }], isError: answer.isError };
    });
    const client = { listTools: vi.fn(), callTool, close: vi.fn() };
    const parts = makeContextParts({ client, fixtures, called: [], runStamp: STAMP, driveCreated: newDriveCreated() });
    return { parts, callTool };
  }

  it("a delete for good reaches only a file an upload in this run answered with", async () => {
    const { parts, callTool } = run({ "gws-mcp__drive_upload_file": { body: { file: { id: OWN, name: NAME } } } });

    await expect(parts.call(TOOL, { file_id: OWN, expected_name: NAME }, { as: "sender" })).rejects.toThrow(/send refused/);
    expect(callTool).not.toHaveBeenCalled();

    await parts.call("gws-mcp__drive_upload_file", upload, { as: "sender" });
    await parts.call(TOOL, { file_id: OWN, expected_name: NAME }, { as: "sender" });
    expect(callTool).toHaveBeenCalledTimes(2);
    expect(callTool.mock.calls[1]).toEqual([TOOL, { file_id: OWN, expected_name: NAME, account: SENDER }]);

    await expect(parts.call(TOOL, { file_id: STANDING, expected_name: NAME }, { as: "sender" })).rejects.toThrow(/send refused/);
    expect(callTool).toHaveBeenCalledTimes(2);
  });

  it("a folder the run created may be deleted for good, and a folder it did not create may not", async () => {
    const folderName = `[smoke] DR17 ${STAMP}`;
    const { parts, callTool } = run({ "gws-mcp__drive_create_folder": { body: { id: FOLDER, name: folderName } } });

    await expect(parts.call(TOOL, { file_id: FOLDER, expected_name: folderName }, { as: "sender" })).rejects.toThrow(/send refused/);
    await parts.call("gws-mcp__drive_create_folder", { name: folderName, parent_id: "1FixtureFolderIdFixtureFolderId000" }, { as: "sender" });
    await parts.call(TOOL, { file_id: FOLDER, expected_name: folderName }, { as: "sender" });
    expect(callTool).toHaveBeenCalledTimes(2);
    // The fixture folder itself was made by no call in this run.
    await expect(
      parts.call(TOOL, { file_id: "1FixtureFolderIdFixtureFolderId000", expected_name: folderName }, { as: "sender" })
    ).rejects.toThrow(/send refused/);
    expect(callTool).toHaveBeenCalledTimes(2);
  });

  it("a fixture file cannot be moved into a folder the run made, and so cannot go with it", async () => {
    const folderName = `[smoke] DR17 ${STAMP}`;
    const { parts, callTool } = run({
      "gws-mcp__drive_create_folder": { body: { id: FOLDER, name: folderName } },
      "gws-mcp__drive_upload_file": { body: { file: { id: OWN, name: NAME } } },
    });
    await parts.call("gws-mcp__drive_create_folder", { name: folderName, parent_id: "1FixtureFolderIdFixtureFolderId000" }, { as: "sender" });
    await expect(parts.call("gws-mcp__drive_move_file", { file_id: STANDING, folder_id: FOLDER }, { as: "sender" })).rejects.toThrow(
      /send refused: drive_move_file may move into a folder this run created only/
    );
    expect(callTool).toHaveBeenCalledTimes(1);
    // What the run uploaded may go in.
    await parts.call("gws-mcp__drive_upload_file", upload, { as: "sender" });
    await parts.call("gws-mcp__drive_move_file", { file_id: OWN, folder_id: FOLDER }, { as: "sender" });
    expect(callTool).toHaveBeenCalledTimes(3);
  });

  it("an upload that failed names nothing the run may delete", async () => {
    const { parts, callTool } = run({ "gws-mcp__drive_upload_file": { body: { file: { id: OWN } }, isError: true } });
    await parts.call("gws-mcp__drive_upload_file", upload, { as: "sender" });
    await expect(parts.call(TOOL, { file_id: OWN, expected_name: NAME }, { as: "sender" })).rejects.toThrow(/send refused/);
    expect(callTool).toHaveBeenCalledTimes(1);
  });
});
