import type { TestCase } from "../types";
import { expectOk, resultJson } from "../result-json";
import { cleanupOk } from "../cleanup";

type Next = { tab?: string; start_row?: number; max_rows?: number };
type Read = {
  content?: string[][];
  coverage?: {
    complete?: boolean;
    truncated?: boolean;
    next?: Next;
    rows?: { start_row?: number; end_row?: number };
  };
};

/** The answer budget a read with tab is held to, in characters. */
const BUDGET = 100_000;
const ROWS = 1_000;
const COLUMNS = 10;

/**
 * DR12 (Drive scenario, GWS return the content): a workbook tab past the
 * answer budget.
 *
 * A spreadsheet whose first tab holds 1,000 rows of ten cells, about 150,000
 * characters, all inside A1:Z1000. Read the old way (no tab), drive_read_file
 * returns every row, as it did before step 2: the budget never cuts what an
 * old read returned. Read with `tab`, the read is held to the budget: it
 * stops at a whole row, `coverage.next` names the tab and a start_row, and
 * the calls that follow next continue where each stopped. The rows joined
 * are the rows written, with no row twice and none missing.
 *
 * THE SPREADSHEET IS MADE BY THE CASE, EACH RUN, named with the smoke prefix
 * and the run stamp, written in one update, and deleted at the end.
 */
export const dr12WorkbookBudget: TestCase = {
  id: "DR12",
  title: "a workbook tab read past the budget continues where it said, with no row twice",
  covers: ["gws-mcp__sheets_create", "gws-mcp__sheets_get_metadata", "gws-mcp__sheets_update", "gws-mcp__drive_read_file", "gws-mcp__sheets_delete"],
  accounts: ["sender"],
  timeoutMs: 120_000,
  run: async (ctx) => {
    const created = await ctx.call("gws-mcp__sheets_create", { title: `[smoke] workbook budget ${ctx.stamp}` }, { as: "sender" });
    const spreadsheet_id = resultJson<{ spreadsheetId?: string }>("sheets_create", created).spreadsheetId;
    if (!spreadsheet_id) throw new Error("sheets_create returned no spreadsheet id, so nothing can be cleaned up");
    ctx.defer("delete the budget workbook", async () => {
      cleanupOk(ctx, "gws-mcp__sheets_delete", await ctx.call("gws-mcp__sheets_delete", { spreadsheet_id }, { as: "sender" }));
    });

    // The first tab's title comes from the spreadsheet: it follows the
    // account's locale.
    const meta = resultJson<{ tabs?: Array<{ title?: string }> }>(
      "sheets_get_metadata",
      await ctx.call("gws-mcp__sheets_get_metadata", { spreadsheet_id }, { as: "sender" })
    );
    const tab = meta.tabs?.[0]?.title;
    if (!tab) throw new Error("sheets_get_metadata named no first tab");

    const written = Array.from({ length: ROWS }, (_, r) =>
      Array.from({ length: COLUMNS }, (_, c) => `dr12 r${String(r + 1).padStart(4, "0")} c${String(c + 1).padStart(2, "0")}`)
    );
    expectOk(
      "sheets_update",
      await ctx.call(
        "gws-mcp__sheets_update",
        { spreadsheet_id, range: `'${tab.replace(/'/g, "''")}'!A1:J${ROWS}`, values: written },
        { as: "sender" }
      )
    );

    const read = async (args: Record<string, unknown>) =>
      resultJson<Read>("drive_read_file", await ctx.call("gws-mcp__drive_read_file", { file_id: spreadsheet_id, ...args }, { as: "sender" }));

    const old = await read({});
    const pages: Read[] = [];
    let args: Record<string, unknown> = { tab };
    for (let i = 0; i < 10; i++) {
      const page = await read(args);
      pages.push(page);
      const next = page.coverage?.next;
      if (!next) break;
      if (JSON.stringify(next) === JSON.stringify(args)) throw new Error("coverage.next is the call it answers");
      args = next as Record<string, unknown>;
    }
    const joined = pages.flatMap((p) => p.content ?? []);
    const sizes = pages.map((p) => JSON.stringify(p.content ?? []).length);
    ctx.evidence(
      `old read ${old.content?.length ?? 0} rows, next ${old.coverage?.next ? "given" : "absent"}; ` +
        `with tab: ${pages.length} pages of ${JSON.stringify(sizes)} characters, rows ${JSON.stringify(pages.map((p) => p.coverage?.rows))}, ` +
        `joined ${joined.length} rows, equal ${JSON.stringify(joined) === JSON.stringify(written)}`
    );

    if (JSON.stringify(old.content) !== JSON.stringify(written)) throw new Error("the old-way read did not return every row written, as it did before");
    if (old.coverage?.next) throw new Error("the old-way read of a tab inside A1:Z1000 was stopped by the budget");
    if (pages.length < 2) throw new Error("the read with tab was not stopped by the budget");
    const first = pages[0].coverage;
    if (first?.complete !== false || first.truncated !== false) throw new Error("a page held back by the budget is not complete false and truncated false");
    if (first.next?.tab !== tab || typeof first.next.start_row !== "number") throw new Error("coverage.next does not name the tab and a start_row");
    if (sizes.some((n) => n > BUDGET)) throw new Error(`a page passed the budget: ${JSON.stringify(sizes)}`);
    if (JSON.stringify(joined) !== JSON.stringify(written)) {
      const gap = written.length - joined.length;
      throw new Error(`the pages joined are not the rows written (${gap > 0 ? `${gap} rows missing` : `${-gap} rows repeated`} or out of order)`);
    }
  },
};
