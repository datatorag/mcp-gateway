import { describe, expect, it, vi } from "vitest";
import { CREATE, MUTATE, READ } from "./annotations.js";
import { driveTools, handleDrive } from "./drive.js";
import { fakeClient, payload } from "./fake-client.test-helper.js";
import { validateArgs } from "./validate.js";
import { GwsClient } from "../gws-client.js";
import { GwsApiError, TransientGwsError } from "../google-api/errors.js";
import { errorMetaFor } from "../error-meta.js";

/** SCRUM-170: a file created through this server could not be renamed or
 * copied through it. The gws CLI is not a fallback — it is authed as another
 * identity and 403s on the owner's own files — so these two tools are the
 * only path. The tests below are about the call actually sent to Drive,
 * because that is the part no unit test can re-verify after a shape change
 * upstream and the part a live smoke test is slowest to bisect. */

const tool = (name: string) => driveTools.find((t) => t.name === name);

const renamed = {
  data: { id: "file-1", name: "Built With directory", webViewLink: "https://drive/f1" },
};

describe("drive_rename_file", () => {
  it("renames through files.update, sending the name and nothing else, and reads the stored name back", async () => {
    // files.update is a PATCH: every field present in the body is written.
    // Sending anything beyond `name` here would overwrite state the caller
    // never mentioned — the reason this body is asserted key-for-key.
    const { client, calls } = fakeClient([renamed]);

    const result = await handleDrive(client, "drive_rename_file", {
      file_id: "file-1",
      name: "Built With directory",
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      service: "drive",
      resource: "files",
      method: "update",
      params: { fileId: "file-1", supportsAllDrives: true },
      jsonBody: { name: "Built With directory" },
    });
    expect(Object.keys(calls[0].jsonBody as object)).toEqual(["name"]);
    // Drive normalises names (it strips nothing today, but it has). Echoing
    // the requested name would report success for a write we never read.
    expect(String((calls[0].params as { fields: string }).fields)).toContain("name");
    expect(payload(result).name).toBe("Built With directory");
  });
});

const copied = {
  data: {
    id: "copy-1",
    name: "r/saasbuild harvest",
    parents: ["folder-9"],
    webViewLink: "https://drive/c1",
  },
};

describe("drive_copy_file", () => {
  it("copies through files.copy, naming the copy in one round trip, with no parents key when none was given", async () => {
    // The template path is copy-then-use. A copy that lands as "Copy of X"
    // and needs a second rename call is the gap this ticket exists to close.
    const { client, calls } = fakeClient([copied]);

    await handleDrive(client, "drive_copy_file", {
      file_id: "template-1",
      name: "r/saasbuild harvest",
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      service: "drive",
      resource: "files",
      method: "copy",
      params: { fileId: "template-1", supportsAllDrives: true },
      jsonBody: { name: "r/saasbuild harvest" },
    });
    expect(calls[0].jsonBody).not.toHaveProperty("parents");
  });

  it("puts the copy in parent_id when one is given", async () => {
    const { client, calls } = fakeClient([copied]);

    const result = await handleDrive(client, "drive_copy_file", {
      file_id: "template-1",
      name: "r/saasbuild harvest",
      parent_id: "folder-9",
    });

    expect(calls[0].jsonBody).toMatchObject({ parents: ["folder-9"] });
    // Where it landed is the one thing the caller cannot see afterwards
    // without another call, so the response has to carry it.
    expect(String((calls[0].params as { fields: string }).fields)).toContain("parents");
    expect(payload(result).parents).toEqual(["folder-9"]);
  });
});

/** `parents: []` and `parents: [undefined]` are not the same request as no
 * key at all: Drive reads an explicit empty list as "no folder". Both tools
 * that take an optional parent build the body by hand, so both are pinned. */
describe("optional parent_id", () => {
  it.each([
    ["drive_create_folder", { name: "Q4" }],
    ["drive_copy_file", { file_id: "template-1", name: "Q4" }],
  ])("%s omits parents entirely when no parent_id is given", async (name, args) => {
    const { client, calls } = fakeClient([{ data: {} }]);
    await handleDrive(client, name, args);
    expect(calls[0].jsonBody).not.toHaveProperty("parents");
  });
});

/** Drive accepts "" as a name and stores it, which turns an approved rename
 * into a file the owner can no longer find by name, and a copy into an
 * unnamed duplicate. `minLength: 1` advertises the rule in the schema the
 * model reads before calling; the handler's blank check covers the
 * whitespace-only case the schema cannot express. */
describe("blank names", () => {
  it.each([
    ["drive_rename_file", { file_id: "file-1" }],
    ["drive_copy_file", { file_id: "template-1" }],
  ])("%s advertises a non-empty name and rejects an empty one at the boundary", (name, base) => {
    const t = tool(name);
    expect(t?.inputSchema.properties.name).toMatchObject({ minLength: 1 });
    expect(() => validateArgs(t!, { ...base, name: "" })).toThrow(/"name"/);
  });

  it.each([
    ["drive_rename_file", { file_id: "file-1", name: "   " }],
    ["drive_copy_file", { file_id: "template-1", name: "" }],
  ])("%s refuses a blank name before any call reaches Drive", async (name, args) => {
    // No planned response: the fake throws its own error if the guard ever
    // stops short-circuiting, so "calls is empty" cannot pass by accident.
    const { client, calls } = fakeClient([]);
    await expect(handleDrive(client, name, args)).rejects.toThrow(/blank/i);
    expect(calls).toHaveLength(0);
  });
});

/** drive_read_file's Office conversion is the older caller of files.copy and
 * the one a shared helper endangers: it asks for Drive's default response
 * (no `fields`) and reads `mimeType` out of it. The request it sends is
 * pinned key-for-key so the newer caller's field list cannot leak in. */
describe("drive_read_file Office conversion", () => {
  it("copy-converts to the native type, reads the copy, and deletes it", async () => {
    const xlsx = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    const { client, calls } = fakeClient([
      { data: { name: "Budget.xlsx", mimeType: xlsx } },
      { data: { id: "tmp-1", mimeType: "application/vnd.google-apps.spreadsheet" } },
      { data: { values: [["a", "b"]] } },
      // GWS step 1, item 2: the tab properties of the copy, for coverage.
      { data: { sheets: [{ properties: { title: "Sheet1", gridProperties: { rowCount: 1000, columnCount: 26 } } }] } },
      { data: {} },
    ]);

    const result = await handleDrive(client, "drive_read_file", { file_id: "office-1" });

    expect(calls.map((c) => `${c.resource}.${c.method}`)).toEqual([
      "files.get",
      "files.copy",
      "spreadsheets.values.get",
      "spreadsheets.get",
      "files.delete",
    ]);
    expect(calls[1]).toMatchObject({
      service: "drive",
      params: { fileId: "office-1", supportsAllDrives: true },
      jsonBody: {
        name: "Budget.xlsx [MCP temp]",
        mimeType: "application/vnd.google-apps.spreadsheet",
        // My Drive's root, never beside the original, where others could see it.
        parents: ["root"],
      },
    });
    expect(Object.keys(calls[1].params as object).sort()).toEqual(["fileId", "supportsAllDrives"]);
    expect(Object.keys(calls[1].jsonBody as object).sort()).toEqual(["mimeType", "name", "parents"]);
    expect(calls[2].params).toMatchObject({ spreadsheetId: "tmp-1" });
    expect(calls[3].params).toMatchObject({ spreadsheetId: "tmp-1", fields: "sheets.properties(title,hidden,gridProperties)" });
    expect(calls[4].params).toMatchObject({ fileId: "tmp-1" });
    // The answer waits for the delete, so the wait is bounded.
    expect(calls[4].timeoutMs).toBeLessThanOrEqual(10_000);
    expect(payload(result)).toMatchObject({
      fileId: "office-1",
      name: "Budget.xlsx",
      mimeType: xlsx,
      content: [["a", "b"]],
    });
    expect(payload(result).coverage).not.toHaveProperty("temp_copy_left");
  });

  const xlsxRead = (...rest: Parameters<typeof fakeClient>[0]) =>
    fakeClient([
      { data: { name: "Budget.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" } },
      { data: { id: "tmp-1", mimeType: "application/vnd.google-apps.spreadsheet" } },
      ...rest,
    ]).client;
  const read = [
    { data: { values: [["a", "b"]] } },
    { data: { sheets: [{ properties: { title: "Sheet1", gridProperties: { rowCount: 1000, columnCount: 26 } } }] } },
  ];

  it("a copy that could not be deleted is named, and the read still answers", async () => {
    const out = payload(
      await handleDrive(xlsxRead(...read, { throws: new GwsApiError("no", 403) }), "drive_read_file", { file_id: "office-1" })
    );
    expect(out.content).toEqual([["a", "b"]]);
    expect(out.coverage).toMatchObject({ complete: true, temp_copy_left: { id: "tmp-1" } });
  });

  it("a copy Drive says is already gone is not reported as left", async () => {
    const out = payload(
      await handleDrive(xlsxRead(...read, { throws: new GwsApiError("gone", 404) }), "drive_read_file", { file_id: "office-1" })
    );
    expect(out.coverage).not.toHaveProperty("temp_copy_left");
  });

  /** The tool over the real transport: Google refuses the copy into My Drive
   * with `reason`, in the body Drive sends, and answers everything else. */
  async function readWithRootRefused(reason: string) {
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    const sent: Array<{ method: string; path: string; body?: Record<string, unknown> }> = [];
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const path = decodeURIComponent(new URL(String(input)).pathname);
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
      sent.push({ method, path, body });
      if (path.endsWith("/copy")) {
        if (!body?.parents) return json({ id: "tmp-2", mimeType: "application/vnd.google-apps.spreadsheet" });
        return json({ error: { code: 403, message: "refused", errors: [{ message: "refused", domain: "usageLimits", reason }] } }, 403);
      }
      if (method === "DELETE") return new Response(null, { status: 204 });
      if (path.includes("/values/")) return json({ values: [["a", "b"]] });
      if (path.startsWith("/v4/spreadsheets/")) {
        return json({ sheets: [{ properties: { title: "Sheet1", gridProperties: { rowCount: 1000, columnCount: 26 } } }] });
      }
      return json({ name: "Budget.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
    });
    try {
      const client = new GwsClient({ accessToken: "fixture-bearer-not-a-real-token" });
      const outcome = await handleDrive(client, "drive_read_file", { file_id: "office-1" }).then(
        (result) => ({ out: payload(result), err: undefined }),
        (err: unknown) => ({ out: undefined, err: err as Error })
      );
      return { ...outcome, sent, copies: sent.filter((r) => r.path.endsWith("/copy")) };
    } finally {
      spy.mockRestore();
    }
  }

  it("an account with no storage left has the copy made beside the original, read, and deleted", async () => {
    const { out, copies, sent } = await readWithRootRefused("storageQuotaExceeded");
    expect(out?.content).toEqual([["a", "b"]]);
    expect(out?.coverage).not.toHaveProperty("temp_copy_left");
    const body = { name: "Budget.xlsx [MCP temp]", mimeType: "application/vnd.google-apps.spreadsheet" };
    expect(copies.map((c) => c.body)).toEqual([{ ...body, parents: ["root"] }, body]);
    expect(sent.filter((r) => r.method === "DELETE").map((r) => r.path)).toEqual(["/drive/v3/files/tmp-2"]);
  });

  it("any other refusal of the copy is not tried again in the shared folder", async () => {
    const { err, copies } = await readWithRootRefused("cannotCopyFile");
    expect(err?.message).toContain("could not convert");
    expect(copies).toHaveLength(1);
  });

  it("a failed read whose copy is left too names it, and keeps its class", async () => {
    // Both of the reader's requests go out together, so both fail.
    const down = () => new TransientGwsError("Backend Error", 503);
    const err = await handleDrive(
      xlsxRead({ throws: down() }, { throws: down() }, { throws: new GwsApiError("no", 403) }),
      "drive_read_file",
      { file_id: "office-1" }
    ).then(
      () => null,
      (e: unknown) => e
    );
    expect((err as Error).message).toMatch(/Backend Error/);
    expect((err as Error).message).toContain("temporary copy tmp-1");
    expect(errorMetaFor(err)).toEqual({ kind: "transient", status: 503 });
  });
});

describe("registration and consent", () => {
  // A rename overwrites state the user cannot recover from the tool; a copy
  // adds a file and destroys nothing. Getting these backwards either buries
  // the copy path in prompts or lets a rename through without one. The title
  // is pinned too: it is the string the user reads before approving.
  it.each([
    ["drive_rename_file", MUTATE("Rename Drive file")],
    ["drive_copy_file", CREATE("Copy Drive file")],
  ])("%s is registered and pinned to its exact annotation shape", (name, expected) => {
    // SCRUM-170 names this exact failure mode: the surface is what is
    // registered, not what is implemented.
    expect(tool(name)?.annotations).toEqual(expected);
  });
});

/* SCRUM-419: describing, moving and trashing a file were only reachable
 * through the raw API tool. */
describe("drive_get_file", () => {
  it("reads the facts about a file and none of its content", async () => {
    const meta = { id: "f1", name: "Plan.pdf", mimeType: "application/pdf", size: "2048", parents: ["p1"], trashed: false };
    const { client, calls } = fakeClient([{ data: meta }]);
    const result = await handleDrive(client, "drive_get_file", { file_id: "f1" });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ service: "drive", resource: "files", method: "get", params: { fileId: "f1", supportsAllDrives: true } });
    const params = calls[0].params as Record<string, unknown>;
    // alt=media is what turns files.get into a download.
    expect(params.alt).toBeUndefined();
    for (const field of ["name", "mimeType", "size", "parents", "owners", "modifiedTime", "webViewLink", "trashed"]) {
      expect(String(params.fields)).toContain(field);
    }
    expect(payload(result)).toEqual(meta);
    expect(tool("drive_get_file")?.annotations).toEqual(READ("Get Drive file details"));
  });
});

describe("drive_move_file", () => {
  it("adds the destination and removes every folder the file was in, with an empty body", async () => {
    const { client, calls } = fakeClient([
      { data: { id: "f1", name: "Plan", parents: ["old-1", "old-2"] } },
      { data: { id: "f1", name: "Plan", parents: ["new"], webViewLink: "https://drive/f1" } },
    ]);
    const result = await handleDrive(client, "drive_move_file", { file_id: "f1", folder_id: "new" });
    expect(calls[1]).toMatchObject({
      service: "drive",
      resource: "files",
      method: "update",
      params: { fileId: "f1", addParents: "new", removeParents: "old-1,old-2", supportsAllDrives: true },
    });
    // files.update is a PATCH: a field in the body is a field written.
    expect(calls[1].jsonBody).toEqual({});
    expect(payload(result)).toMatchObject({ id: "f1", parents: ["new"], moved: true });
  });

  it("leaves a file that is already there alone, and says so", async () => {
    const { client, calls } = fakeClient([{ data: { id: "f1", name: "Plan", parents: ["new"] } }]);
    const result = await handleDrive(client, "drive_move_file", { file_id: "f1", folder_id: "new" });
    expect(calls).toHaveLength(1);
    expect(payload(result)).toMatchObject({ moved: false });
  });

  it("a file in the destination and one other folder leaves only the other", async () => {
    const { client, calls } = fakeClient([{ data: { id: "f1", parents: ["new", "old"] } }, { data: { id: "f1", parents: ["new"] } }]);
    await handleDrive(client, "drive_move_file", { file_id: "f1", folder_id: "new" });
    expect(calls[1].params).toMatchObject({ addParents: "new", removeParents: "old" });
  });

  it("a file with no visible folder is added to the destination with nothing to remove", async () => {
    const { client, calls } = fakeClient([{ data: { id: "f1" } }, { data: { id: "f1", parents: ["new"] } }]);
    await handleDrive(client, "drive_move_file", { file_id: "f1", folder_id: "new" });
    expect(calls[1].params).not.toHaveProperty("removeParents");
  });

  it("refuses a blank destination before any request", async () => {
    const { client, calls } = fakeClient([]);
    await expect(handleDrive(client, "drive_move_file", { file_id: "f1", folder_id: "  " })).rejects.toThrow(/folder_id/);
    expect(calls).toHaveLength(0);
  });

  it("is marked as changing existing state", () => {
    expect(tool("drive_move_file")?.annotations).toEqual(MUTATE("Move Drive file to another folder"));
  });
});

describe("drive_trash_file", () => {
  it("writes trashed and nothing else, through update and never delete", async () => {
    const { client, calls } = fakeClient([{ data: { id: "f1", name: "Plan", trashed: true } }]);
    const result = await handleDrive(client, "drive_trash_file", { file_id: "f1" });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ service: "drive", resource: "files", method: "update", params: { fileId: "f1", supportsAllDrives: true } });
    expect(calls[0].jsonBody).toEqual({ trashed: true });
    expect(payload(result)).toEqual({ id: "f1", name: "Plan", trashed: true });
    expect(tool("drive_trash_file")?.annotations).toEqual(MUTATE("Move Drive file to Trash"));
  });
});
