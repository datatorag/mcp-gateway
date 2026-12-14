import type { TestCase } from "../types";
import { resultJson } from "../result-json";
import { coverageWorkbook, XLSX_MIME } from "../office-file";

type Upload = { file?: { id?: string | null } };
type Coverage = {
  complete?: boolean;
  tabs?: { total?: number; returned?: number; not_returned?: string[] };
  grid?: { columns?: number; rows?: number; returned?: string };
};

/**
 * DR8 (Drive scenario, GWS visible omissions): an Excel file with three tabs,
 * the third hidden, and 30 columns on the first is read by drive_read_file,
 * and the answer's coverage block says what the read left out: two tabs not
 * returned, the hidden one marked, and a grid 30 columns wide against the
 * A1:Z1000 the read returns, so the read is not complete.
 *
 * THE FILE IS MADE BY THE CASE, EACH RUN. Its bytes are built by
 * `office-file.ts` (`coverageWorkbook`), sent as a content reference into the
 * fixture folder under a name carrying the run stamp, and trashed at the end.
 * drive_read_file converts it to a temporary Google Sheet to read it and
 * deletes that copy itself.
 */
export const dr8XlsxCoverage: TestCase = {
  id: "DR8",
  title: "an Excel file's read says which tabs and columns it left out",
  covers: ["gws-mcp__drive_upload_file", "gws-mcp__drive_read_file", "gws-mcp__drive_trash_file"],
  accounts: ["sender"],
  fixtures: ["folder"],
  timeoutMs: 120_000,
  run: async (ctx) => {
    const receipt = resultJson<Upload>(
      "drive_upload_file",
      await ctx.call(
        "gws-mcp__drive_upload_file",
        {
          file: { type: "content", name: `dr8-coverage-${ctx.stamp}.xlsx`, mime_type: XLSX_MIME, base64: coverageWorkbook().base64 },
          folder_id: ctx.fixture("folder"),
        },
        { as: "sender" }
      )
    );
    const file_id = receipt.file?.id;
    if (typeof file_id !== "string") throw new Error("drive_upload_file answered no file id for the coverage workbook");
    ctx.defer("trash the coverage workbook", async () => {
      const res = await ctx.call("gws-mcp__drive_trash_file", { file_id }, { as: "sender" });
      if (res.isError) ctx.evidence("RESIDUE: the coverage workbook could not be trashed");
    });

    const read = resultJson<{ coverage?: Coverage }>(
      "drive_read_file",
      await ctx.call("gws-mcp__drive_read_file", { file_id }, { as: "sender" })
    );
    const coverage = read.coverage;
    if (!coverage) throw new Error("drive_read_file answered no coverage block for an Excel file");
    const notReturned = coverage.tabs?.not_returned ?? [];
    const hiddenMarked = notReturned.some((tab) => tab.endsWith(" (hidden)"));
    ctx.evidence(
      `coverage: complete ${coverage.complete}, tabs ${coverage.tabs?.returned} of ${coverage.tabs?.total}, ` +
        `${notReturned.length} not returned, hidden one marked ${hiddenMarked}, grid ${coverage.grid?.columns} columns against ${coverage.grid?.returned}`
    );

    if (coverage.complete !== false) throw new Error("the read left two tabs and four columns out and still says complete");
    if (coverage.tabs?.total !== 3) throw new Error(`the workbook has three tabs and coverage counted ${coverage.tabs?.total}`);
    if (coverage.tabs?.returned !== 1) throw new Error(`the read returns one tab and coverage says ${coverage.tabs?.returned}`);
    if (notReturned.length !== 2) throw new Error(`two tabs were not returned and coverage names ${notReturned.length}`);
    if (!hiddenMarked) throw new Error("the hidden tab is not marked hidden among the tabs not returned");
    if (coverage.grid?.columns !== 30) throw new Error(`the first tab is 30 columns wide and coverage says ${coverage.grid?.columns}`);
  },
};
