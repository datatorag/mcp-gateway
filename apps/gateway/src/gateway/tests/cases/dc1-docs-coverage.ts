import type { TestCase } from "../types";
import { resultJson, resultText } from "../result-json";

type Coverage = { complete?: boolean; skipped?: Record<string, number> };

/** The paragraph written first, and the words in it that become the link. */
const LINE = "See the smoke link.\n";
const LINKED = "smoke link";

/**
 * DC1 (Docs scenario, GWS visible omissions): a doc holding one table and
 * one link is read by docs_get in text mode, and the coverage block counts
 * the table and the link it left out, so the read is not complete.
 *
 * THE DOC IS MADE BY THE CASE, EACH RUN, as D4 makes its own: created with
 * the smoke prefix and the run stamp in its title, written with one
 * docs_batch_update (a line, a link on two of its words, and a two by two
 * table appended after it), and deleted at the end. Nothing else is read or
 * written. The link points at a reserved example domain.
 */
export const dc1DocsCoverage: TestCase = {
  id: "DC1",
  title: "a doc's text read counts the table and the link it left out",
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
              textStyle: { link: { url: "https://example.com/" } },
              fields: "link",
            },
          },
          { insertTable: { rows: 2, columns: 2, endOfSegmentLocation: { segmentId: "" } } },
        ],
      },
      { as: "sender" }
    );
    if (written.isError) throw new Error(`docs_batch_update refused the table and the link: ${resultText(written).slice(0, 200)}`);

    const read = resultJson<{ text?: string; coverage?: Coverage }>(
      "docs_get",
      await ctx.call("gws-mcp__docs_get", { document_id: documentId, mode: "text" }, { as: "sender" })
    );
    const coverage = read.coverage;
    if (!coverage) throw new Error("docs_get in text mode answered no coverage block");
    ctx.evidence(
      `coverage: complete ${coverage.complete}, tables ${coverage.skipped?.tables}, links ${coverage.skipped?.links}; ` +
        `the linked words are in the text ${(read.text ?? "").includes(LINKED)}`
    );
    if (coverage.skipped?.tables !== 1) throw new Error(`the doc holds one table and coverage counted ${coverage.skipped?.tables}`);
    if (coverage.skipped?.links !== 1) throw new Error(`the doc holds one link and coverage counted ${coverage.skipped?.links}`);
    if (coverage.complete !== false) throw new Error("the read left a table and a link out and still says complete");
    if (!(read.text ?? "").includes(LINKED)) throw new Error("the link's own words are missing from the text, which returns them");
  },
};
