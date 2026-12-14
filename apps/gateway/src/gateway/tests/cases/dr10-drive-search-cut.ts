import type { TestCase } from "../types";
import { resultJson } from "../result-json";

type Upload = { file?: { id?: string | null } };
type Search = { files?: Array<{ id?: string }>; truncated?: boolean; more_results?: boolean };

/**
 * DR10 (Drive scenario, GWS visible omissions): drive_search with page_size
 * 1 on a query that matches two files answers one, says truncated, and says
 * there are more.
 *
 * THE TWO FILES ARE MADE BY THE CASE, EACH RUN: two small text files sent as
 * content references into the fixture folder, named with the run stamp, and
 * trashed at the end. The query names both exactly and the folder, so it
 * matches these two and nothing else. Drive's listing can lag a new file, so
 * the search is polled until both are found, then asked for one.
 */
export const dr10DriveSearchCut: TestCase = {
  id: "DR10",
  title: "a search cut by its page size says so",
  covers: ["gws-mcp__drive_upload_file", "gws-mcp__drive_search", "gws-mcp__drive_trash_file"],
  accounts: ["sender"],
  fixtures: ["folder"],
  timeoutMs: 150_000,
  run: async (ctx) => {
    const folder = ctx.fixture("folder");
    const names = [`dr10-${ctx.stamp}-one.txt`, `dr10-${ctx.stamp}-two.txt`];

    for (const name of names) {
      const receipt = resultJson<Upload>(
        "drive_upload_file",
        await ctx.call(
          "gws-mcp__drive_upload_file",
          {
            file: { type: "content", name, mime_type: "text/plain", base64: Buffer.from(`${name}\n`).toString("base64") },
            folder_id: folder,
          },
          { as: "sender" }
        )
      );
      const file_id = receipt.file?.id;
      if (typeof file_id !== "string") throw new Error("drive_upload_file answered no file id for a search file");
      ctx.defer(`trash ${name}`, async () => {
        const res = await ctx.call("gws-mcp__drive_trash_file", { file_id }, { as: "sender" });
        if (res.isError) ctx.evidence("RESIDUE: a search file could not be trashed");
      });
    }

    const query = `'${folder}' in parents and (${names.map((n) => `name = '${n}'`).join(" or ")}) and trashed = false`;
    const both = await ctx.until(
      "Drive to list both new files",
      async () => {
        const all = resultJson<Search>("drive_search", await ctx.call("gws-mcp__drive_search", { query }, { as: "sender" }));
        return (all.files?.length ?? 0) >= 2 ? all : undefined;
      },
      { everyMs: 3_000, forMs: 60_000 }
    );
    ctx.evidence(`with the default page size: ${both.files?.length} files, truncated ${both.truncated}`);
    if (both.truncated !== false) throw new Error("a search that returned every match says it was truncated");

    const cut = resultJson<Search>(
      "drive_search",
      await ctx.call("gws-mcp__drive_search", { query, page_size: 1 }, { as: "sender" })
    );
    ctx.evidence(`with page_size 1: ${cut.files?.length} file, truncated ${cut.truncated}, more_results ${cut.more_results}`);
    if (cut.files?.length !== 1) throw new Error(`page_size 1 answered ${cut.files?.length} files`);
    if (cut.truncated !== true) throw new Error("a search cut by its page size does not say truncated");
    if (cut.more_results !== true) throw new Error("a search cut by its page size does not say there are more results");
  },
};
