import type { TestCase } from "../types";
import { expectOk, resultJson } from "../result-json";
import { cleanupOk } from "../cleanup";

type TabEntry = { title?: string; hidden?: boolean; rows?: number; columns?: number; used?: string | null };
type Read = {
  content?: string[][];
  coverage?: { complete?: boolean; tabs?: { returned?: number; not_returned?: string[] }; tab_list?: TabEntry[] };
};
type MetaTab = { title?: string; rows?: number; used?: string | null };

const HIDDEN = "DR13 hidden";
const BLOCK = [
  ["dr13 a1", "dr13 b1", "dr13 c1"],
  ["dr13 a2", "", "dr13 c2"],
  ["dr13 a3", "dr13 b3", "dr13 c3"],
];

/**
 * DR13 (Drive scenario, GWS return the content): where a tab's data ends,
 * every tab named, and a hidden tab read by name.
 *
 * A spreadsheet whose first tab holds a 3 by 3 block in a grid of 1,000 rows,
 * and a second tab, hidden, holding one cell. drive_read_file read the old
 * way returns the block; its coverage lists both tabs, the hidden one marked,
 * with `used` ending at C3 for the first, though its grid runs to row 1,000,
 * and no `used` for the second, whose cells were not read. `tab` names the
 * hidden tab, reads its cell, and gives its `used` (A1). sheets_get_metadata
 * gives no `used` and reads no cell unless include_used asks; with it, the
 * same used ranges, and no cell.
 *
 * THE SPREADSHEET IS MADE BY THE CASE, EACH RUN, named with the smoke prefix
 * and the run stamp, and deleted at the end.
 */
export const dr13WorkbookTabs: TestCase = {
  id: "DR13",
  title: "a workbook read names every tab and where its data ends, and reads a hidden tab by name",
  covers: [
    "gws-mcp__sheets_create",
    "gws-mcp__sheets_add_tab",
    "gws-mcp__sheets_batch_update",
    "gws-mcp__sheets_update",
    "gws-mcp__drive_read_file",
    "gws-mcp__sheets_get_metadata",
    "gws-mcp__sheets_delete",
  ],
  accounts: ["sender"],
  timeoutMs: 120_000,
  run: async (ctx) => {
    const created = await ctx.call("gws-mcp__sheets_create", { title: `[smoke] workbook tabs ${ctx.stamp}` }, { as: "sender" });
    const spreadsheet_id = resultJson<{ spreadsheetId?: string }>("sheets_create", created).spreadsheetId;
    if (!spreadsheet_id) throw new Error("sheets_create returned no spreadsheet id, so nothing can be cleaned up");
    ctx.defer("delete the tabs workbook", async () => {
      cleanupOk(ctx, "gws-mcp__sheets_delete", await ctx.call("gws-mcp__sheets_delete", { spreadsheet_id }, { as: "sender" }));
    });

    const before = resultJson<{ tabs?: MetaTab[] }>(
      "sheets_get_metadata",
      await ctx.call("gws-mcp__sheets_get_metadata", { spreadsheet_id }, { as: "sender" })
    );
    const first = before.tabs?.[0]?.title;
    if (!first) throw new Error("sheets_get_metadata named no first tab");
    const quoted = (t: string) => `'${t.replace(/'/g, "''")}'`;

    const added = resultJson<{ sheetId?: number }>(
      "sheets_add_tab",
      await ctx.call("gws-mcp__sheets_add_tab", { spreadsheet_id, title: HIDDEN }, { as: "sender" })
    );
    if (typeof added.sheetId !== "number") throw new Error("sheets_add_tab answered no sheetId");
    expectOk(
      "sheets_batch_update",
      await ctx.call(
        "gws-mcp__sheets_batch_update",
        { spreadsheet_id, requests: [{ updateSheetProperties: { properties: { sheetId: added.sheetId, hidden: true }, fields: "hidden" } }] },
        { as: "sender" }
      )
    );
    const hiddenValue = `dr13 hidden ${ctx.stamp}`;
    expectOk("sheets_update", await ctx.call("gws-mcp__sheets_update", { spreadsheet_id, range: `${quoted(first)}!A1:C3`, values: BLOCK }, { as: "sender" }));
    expectOk("sheets_update", await ctx.call("gws-mcp__sheets_update", { spreadsheet_id, range: `${quoted(HIDDEN)}!A1`, values: [[hiddenValue]] }, { as: "sender" }));

    const read = async (args: Record<string, unknown>) =>
      resultJson<Read>("drive_read_file", await ctx.call("gws-mcp__drive_read_file", { file_id: spreadsheet_id, ...args }, { as: "sender" }));
    const old = await read({});
    const byName = await read({ tab: HIDDEN });
    const plain = resultJson<{ tabs?: MetaTab[] }>(
      "sheets_get_metadata",
      await ctx.call("gws-mcp__sheets_get_metadata", { spreadsheet_id }, { as: "sender" })
    );
    const meta = resultJson<{ tabs?: MetaTab[] }>(
      "sheets_get_metadata",
      await ctx.call("gws-mcp__sheets_get_metadata", { spreadsheet_id, include_used: true }, { as: "sender" })
    );
    const list = old.coverage?.tab_list ?? [];
    const hiddenUsed = byName.coverage?.tab_list?.[1]?.used;
    ctx.evidence(
      `old read ${old.content?.length ?? 0} rows, complete ${old.coverage?.complete}; tab_list ${JSON.stringify(list.map((t) => [t.hidden, t.rows, t.used]))}; ` +
        `hidden by name ${JSON.stringify(byName.content?.map((r) => r.length))}, returned ${byName.coverage?.tabs?.returned}; ` +
        `hidden used by name ${String(hiddenUsed)}; metadata used without include_used ${JSON.stringify(plain.tabs?.map((t) => "used" in t))}, with ${JSON.stringify(meta.tabs?.map((t) => t.used))}`
    );

    if (JSON.stringify(old.content) !== JSON.stringify(BLOCK)) throw new Error("the old-way read did not return the block written");
    if (old.coverage?.complete !== false) throw new Error("a read that leaves the hidden tab out says complete");
    if (list.length !== 2) throw new Error(`coverage.tab_list names ${list.length} tabs, not 2`);
    const [one, two] = list;
    if (one.title !== first || one.hidden !== false || two.title !== HIDDEN || two.hidden !== true) {
      throw new Error("coverage.tab_list does not name the two tabs in order with the second marked hidden");
    }
    if (!one.used?.endsWith("!A1:C3")) throw new Error(`the first tab's used is ${String(one.used)}, not ending at C3`);
    if (!(Number(one.rows) > 3)) throw new Error("the first tab's grid does not run past the data, so used proves nothing");
    if ("used" in two) throw new Error("the default read gave the hidden tab a used range, so it read a tab it does not return");

    if (JSON.stringify(byName.content) !== JSON.stringify([[hiddenValue]])) throw new Error("tab did not read the hidden tab's cell");
    if (byName.coverage?.tabs?.returned !== 1 || !byName.coverage.tabs.not_returned?.includes(first)) {
      throw new Error("the read of the hidden tab does not name the first tab as not returned");
    }
    if (!hiddenUsed?.endsWith("!A1:A1")) throw new Error(`the hidden tab read by name has used ${String(hiddenUsed)}, not A1`);

    if (plain.tabs?.some((t) => "used" in t)) throw new Error("sheets_get_metadata without include_used gave a used range");

    const metaUsed = meta.tabs?.map((t) => t.used);
    if (JSON.stringify(metaUsed) !== JSON.stringify([one.used, hiddenUsed])) {
      throw new Error("sheets_get_metadata's used ranges differ from drive_read_file's");
    }
    if ([plain, meta].some((m) => JSON.stringify(m).includes("dr13 a1") || JSON.stringify(m).includes(hiddenValue))) {
      throw new Error("a cell value came back in the metadata");
    }
  },
};
