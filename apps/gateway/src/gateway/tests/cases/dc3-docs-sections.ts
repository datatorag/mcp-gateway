import type { TestCase } from "../types";
import { resultJson, resultText } from "../result-json";

type Read = { text?: unknown; coverage?: { complete?: boolean; skipped?: Record<string, number> } };
type Reply = {
  replies?: Array<{
    createHeader?: { headerId?: string };
    createFooter?: { footerId?: string };
    createFootnote?: { footnoteId?: string };
  }>;
};

const BODY = "DC3 body line.\n";
const HEADER = "DC3-HEADER";
const FOOTER = "DC3-FOOTER";
const FOOTNOTE = "DC3-FOOTNOTE";

/**
 * DC3 (Docs scenario, GWS return the content): a header, a footer, and a
 * footnote appear in docs_get's text, each in its marked section after the
 * body (`=== Header ===`, `=== Footer ===`, `=== Footnotes ===`), the
 * footnote's reference marked `[^1]` in the body, and coverage counts none of
 * them left out.
 *
 * THE DOC IS MADE BY THE CASE, EACH RUN, with the Docs API's createHeader,
 * createFooter, and createFootnote requests: one batch update writes a line
 * and creates the three (the footnote's reference after the line's words),
 * and a second writes text into each at the segment id the first update's
 * replies name (a header and a footer segment start at index 0; a new
 * footnote holds a leading space, so its text goes at index 1). Deleted at
 * the end.
 */
export const dc3DocsSections: TestCase = {
  id: "DC3",
  title: "a doc's header, footer, and footnote appear in their sections of the text",
  covers: ["gws-mcp__docs_create", "gws-mcp__docs_batch_update", "gws-mcp__docs_get", "gws-mcp__docs_delete"],
  accounts: ["sender"],
  run: async (ctx) => {
    const created = await ctx.call("gws-mcp__docs_create", { title: `[smoke] doc sections ${ctx.stamp}` }, { as: "sender" });
    const documentId = resultJson<{ documentId?: string }>("docs_create", created).documentId;
    if (!documentId) throw new Error("docs_create returned no document id, so nothing can be cleaned up");
    ctx.defer("delete the sections doc", async () => {
      const res = await ctx.call("gws-mcp__docs_delete", { document_id: documentId }, { as: "sender" });
      if (res.isError) ctx.evidence("RESIDUE: the sections doc could not be deleted");
    });

    const made = await ctx.call(
      "gws-mcp__docs_batch_update",
      {
        document_id: documentId,
        requests: [
          { insertText: { location: { index: 1 }, text: BODY } },
          { createHeader: { type: "DEFAULT" } },
          { createFooter: { type: "DEFAULT" } },
          { createFootnote: { location: { index: 1 + BODY.indexOf(".") } } },
        ],
      },
      { as: "sender" }
    );
    if (made.isError) throw new Error(`docs_batch_update refused the header, footer, or footnote: ${resultText(made).slice(0, 200)}`);
    const replies = resultJson<Reply>("docs_batch_update", made).replies ?? [];
    const headerId = replies[1]?.createHeader?.headerId;
    const footerId = replies[2]?.createFooter?.footerId;
    const footnoteId = replies[3]?.createFootnote?.footnoteId;
    if (!headerId || !footerId || !footnoteId) throw new Error("the batch update did not answer a header, footer, and footnote id");

    const filled = await ctx.call(
      "gws-mcp__docs_batch_update",
      {
        document_id: documentId,
        requests: [
          { insertText: { location: { segmentId: headerId, index: 0 }, text: HEADER } },
          { insertText: { location: { segmentId: footerId, index: 0 }, text: FOOTER } },
          { insertText: { location: { segmentId: footnoteId, index: 1 }, text: FOOTNOTE } },
        ],
      },
      { as: "sender" }
    );
    if (filled.isError) throw new Error(`docs_batch_update refused the section text: ${resultText(filled).slice(0, 200)}`);

    const read = resultJson<Read>(
      "docs_get",
      await ctx.call("gws-mcp__docs_get", { document_id: documentId, mode: "text" }, { as: "sender" })
    );
    if (typeof read.text !== "string") throw new Error("docs_get in text mode answered no text string");
    const text = read.text;
    const checks: Array<[string, boolean]> = [
      ["header section", text.includes(`=== Header ===\n${HEADER}`)],
      ["footer section", text.includes(`=== Footer ===\n${FOOTER}`)],
      ["footnote section", /=== Footnotes ===\n\[\^1\]: .*DC3-FOOTNOTE/.test(text)],
      ["footnote reference in the body", text.includes("line[^1].")],
    ];
    ctx.evidence(
      `${checks.map(([what, ok]) => `${what} ${ok}`).join(", ")}; coverage complete ${read.coverage?.complete}, ` +
        `headers ${read.coverage?.skipped?.headers}, footers ${read.coverage?.skipped?.footers}, footnotes ${read.coverage?.skipped?.footnotes}`
    );
    for (const [what, ok] of checks) if (!ok) throw new Error(`the ${what} is missing from the text`);
    for (const kind of ["headers", "footers", "footnotes"]) {
      if (read.coverage?.skipped?.[kind] !== 0) throw new Error(`the ${kind} are returned and coverage counts ${read.coverage?.skipped?.[kind]} left out`);
    }
    if (read.coverage?.complete !== true) throw new Error("the read returned everything in the one-tab doc and does not say complete");
  },
};
