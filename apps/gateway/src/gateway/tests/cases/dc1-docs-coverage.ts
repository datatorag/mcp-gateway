import type { TestCase } from "../types";
import { resultJson, resultText } from "../result-json";

type Coverage = { complete?: boolean; skipped?: Record<string, number> };
type StructuralElement = { startIndex?: number; table?: { tableRows?: Array<{ tableCells?: Array<{ content?: Array<{ startIndex?: number }> }> }> } };

/** The paragraph written first, and the words in it that become the link. */
const LINE = "See the smoke link.\n";
const LINKED = "smoke link";
const URL = "https://example.com/";
/** The cells, row by row; one is left empty on purpose. */
const CELLS = [
  ["dc1-a1", "dc1-b1"],
  ["dc1-a2", ""],
];

/**
 * DC1 (Docs scenario, GWS return the content): a doc holding one table and
 * one link is read by docs_get in text mode, and the text carries the table
 * in place as rows (the empty cell kept) and the link's target beside its
 * words, so the coverage block has nothing left to count and says complete.
 *
 * THE DOC IS MADE BY THE CASE, EACH RUN, as D4 makes its own: created with
 * the smoke prefix and the run stamp in its title, written with one
 * docs_batch_update (a line, a link on two of its words, and a two by two
 * table appended after it), its cells found with one mode "full" read and
 * filled with a second batch update, and deleted at the end. Nothing else is
 * read or written. The link points at a reserved example domain.
 */
export const dc1DocsCoverage: TestCase = {
  id: "DC1",
  title: "a doc's text read returns its table as rows and its link's target, and says complete",
  covers: ["gws-mcp__docs_create", "gws-mcp__docs_batch_update", "gws-mcp__docs_get", "gws-mcp__docs_delete"],
  accounts: ["sender"],
  run: async (ctx) => {
    const created = await ctx.call("gws-mcp__docs_create", { title: `[smoke] doc coverage ${ctx.stamp}` }, { as: "sender" });
    const documentId = resultJson<{ documentId?: string }>("docs_create", created).documentId;
    if (!documentId) throw new Error("docs_create returned no document id, so nothing can be cleaned up");
    ctx.defer("delete the coverage doc", async () => {
      const res = await ctx.call("gws-mcp__docs_delete", { document_id: documentId }, { as: "sender" });
      if (res.isError) ctx.evidence("RESIDUE: the coverage doc could not be deleted");
    });

    // A new doc's body starts at index 1, so the linked words start at
    // 1 plus their offset in the line.
    const linkStart = 1 + LINE.indexOf(LINKED);
    const written = await ctx.call(
      "gws-mcp__docs_batch_update",
      {
        document_id: documentId,
        requests: [
          { insertText: { location: { index: 1 }, text: LINE } },
          {
            updateTextStyle: {
              range: { startIndex: linkStart, endIndex: linkStart + LINKED.length },
              textStyle: { link: { url: URL } },
              fields: "link",
            },
          },
          { insertTable: { rows: 2, columns: 2, endOfSegmentLocation: { segmentId: "" } } },
        ],
      },
      { as: "sender" }
    );
    if (written.isError) throw new Error(`docs_batch_update refused the table and the link: ${resultText(written).slice(0, 200)}`);

    /* WHERE EACH CELL STARTS, read from the document rather than computed:
     * a table's index layout is Google's to decide. Filled from the last
     * cell back, so an insert never moves a position still to be used. */
    const full = resultJson<{ body?: { content?: StructuralElement[] } }>(
      "docs_get",
      await ctx.call("gws-mcp__docs_get", { document_id: documentId, mode: "full" }, { as: "sender" })
    );
    const table = (full.body?.content ?? []).find((el) => el.table)?.table;
    const starts = (table?.tableRows ?? []).map((row) => (row.tableCells ?? []).map((cell) => cell.content?.[0]?.startIndex));
    const inserts: Array<{ index: number; text: string }> = [];
    CELLS.forEach((row, r) =>
      row.forEach((text, c) => {
        const index = starts[r]?.[c];
        if (typeof index !== "number") throw new Error(`the table read back has no cell at row ${r + 1}, column ${c + 1}`);
        if (text) inserts.push({ index, text });
      })
    );
    inserts.sort((a, b) => b.index - a.index);
    const filled = await ctx.call(
      "gws-mcp__docs_batch_update",
      { document_id: documentId, requests: inserts.map(({ index, text }) => ({ insertText: { location: { index }, text } })) },
      { as: "sender" }
    );
    if (filled.isError) throw new Error(`docs_batch_update refused the cell text: ${resultText(filled).slice(0, 200)}`);

    const read = resultJson<{ text?: unknown; coverage?: Coverage }>(
      "docs_get",
      await ctx.call("gws-mcp__docs_get", { document_id: documentId, mode: "text" }, { as: "sender" })
    );
    if (typeof read.text !== "string") throw new Error("docs_get in text mode answered no text string");
    const text = read.text;
    const coverage = read.coverage;
    if (!coverage) throw new Error("docs_get in text mode answered no coverage block");
    const rows = CELLS.map((row) => `| ${row.join(" | ")} |\n`);
    const linked = `${LINKED} (${URL})`;
    ctx.evidence(
      `coverage: complete ${coverage.complete}, tables ${coverage.skipped?.tables}, links ${coverage.skipped?.links}; ` +
        `rows in the text ${rows.map((r) => text.includes(r)).join("/")}, the link target beside its words ${text.includes(linked)}`
    );
    rows.forEach((row, i) => {
      if (!text.includes(row)) throw new Error(`row ${i + 1} of the table is not in the text as ${JSON.stringify(row)}`);
    });
    if (!text.includes(linked)) throw new Error("the link's target is not beside its words in the text");
    if (coverage.skipped?.tables !== 0) throw new Error(`the table is returned and coverage still counts ${coverage.skipped?.tables} left out`);
    if (coverage.skipped?.links !== 0) throw new Error(`the link is returned and coverage still counts ${coverage.skipped?.links} left out`);
    if (coverage.complete !== true) throw new Error("the read returned the whole one-tab doc and does not say complete");
  },
};
