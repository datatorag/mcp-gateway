import type { TestCase } from "../types";
import { resultJson, resultText } from "../result-json";

type Coverage = { complete?: boolean; tabs?: { not_returned?: string[] }; next?: Record<string, unknown> };
type Read = { text?: unknown; tabs?: Array<{ id?: string; text?: string }>; coverage?: Coverage };
type Reply = { replies?: Array<{ addDocumentTab?: { tabProperties?: { tabId?: string } } }> };

/** The answer budget `tab: "all"` is held to, in characters. */
const BUDGET = 100_000;
/** 1,100 numbered lines of 100 characters: 110,000, past the budget. */
const LONG = Array.from({ length: 1_100 }, (_, n) => `dc4 line ${String(n).padStart(5, "0")} `.padEnd(99, "x") + "\n").join("");
const SECOND_TITLE = "DC4 second";

/**
 * DC4 (Docs scenario, GWS return the content): the answer budget.
 *
 * A doc whose top tab holds more than 100,000 characters, and a short second
 * tab. The default read returns the whole top tab, as it always has (the
 * budget does not cut a read of one tab). `tab: "all"` is held to the budget:
 * it stops at a paragraph inside the top tab, `coverage.next` names the tab
 * and a start_index, and the second tab is named as not returned. A second
 * call with exactly those arguments continues where the first stopped: the
 * two texts joined are the top tab's text, with no overlap and no gap.
 *
 * THE DOC IS MADE BY THE CASE, EACH RUN, in two batch updates, the fewest the
 * API allows: the first writes all 110,000 characters in one insertText and
 * adds the second tab; the second writes into that tab at the id the first
 * update's reply names. Deleted at the end.
 */
export const dc4DocsBudget: TestCase = {
  id: "DC4",
  title: "a doc read of every tab stops at a paragraph and continues where it said, with no gap",
  covers: ["gws-mcp__docs_create", "gws-mcp__docs_batch_update", "gws-mcp__docs_get", "gws-mcp__docs_delete"],
  accounts: ["sender"],
  timeoutMs: 120_000,
  run: async (ctx) => {
    const created = await ctx.call("gws-mcp__docs_create", { title: `[smoke] doc budget ${ctx.stamp}` }, { as: "sender" });
    const documentId = resultJson<{ documentId?: string }>("docs_create", created).documentId;
    if (!documentId) throw new Error("docs_create returned no document id, so nothing can be cleaned up");
    ctx.defer("delete the budget doc", async () => {
      const res = await ctx.call("gws-mcp__docs_delete", { document_id: documentId }, { as: "sender" });
      if (res.isError) ctx.evidence("RESIDUE: the budget doc could not be deleted");
    });

    const written = await ctx.call(
      "gws-mcp__docs_batch_update",
      {
        document_id: documentId,
        requests: [
          { insertText: { location: { index: 1 }, text: LONG } },
          { addDocumentTab: { tabProperties: { title: SECOND_TITLE } } },
        ],
      },
      { as: "sender" }
    );
    if (written.isError) throw new Error(`docs_batch_update refused the long text or the tab: ${resultText(written).slice(0, 200)}`);
    const secondId = resultJson<Reply>("docs_batch_update", written).replies?.[1]?.addDocumentTab?.tabProperties?.tabId;
    if (!secondId) throw new Error("addDocumentTab answered no tab id for the second tab");
    const short = await ctx.call(
      "gws-mcp__docs_batch_update",
      { document_id: documentId, requests: [{ insertText: { location: { tabId: secondId, index: 1 }, text: "DC4-SECOND\n" } }] },
      { as: "sender" }
    );
    if (short.isError) throw new Error(`docs_batch_update refused the second tab's text: ${resultText(short).slice(0, 200)}`);

    // A new doc ends in one empty paragraph, so the tab's text is the
    // inserted text and that newline.
    const expected = `${LONG}\n`;
    const read = async (args: Record<string, unknown>) =>
      resultJson<Read>("docs_get", await ctx.call("gws-mcp__docs_get", { document_id: documentId, mode: "text", ...args }, { as: "sender" }));

    const whole = await read({});
    const all = await read({ tab: "all" });
    const firstPart = all.tabs?.[0]?.text ?? "";
    const next = all.coverage?.next;
    const rest = next ? await read(next) : undefined;
    const restText = typeof rest?.text === "string" ? rest.text : "";
    ctx.evidence(
      `default read ${typeof whole.text === "string" ? whole.text.length : "no text"} of ${expected.length} characters, next ${whole.coverage?.next ? "given" : "absent"}; ` +
        `all: ${all.tabs?.length} tab parts, first ${firstPart.length} characters, next ${JSON.stringify(next ? Object.keys(next) : null)}; ` +
        `continuation ${restText.length} characters, joined equal ${firstPart + restText === expected}`
    );

    if (whole.text !== expected) throw new Error("the default read of a tab past the budget did not return the whole tab");
    if (whole.coverage?.next) throw new Error("the default read of one tab was stopped by the budget");

    if (!next) throw new Error('tab "all" over the budget gave no coverage.next');
    if (all.coverage?.complete !== false) throw new Error('tab "all" stopped by the budget still says complete');
    if (firstPart.length > BUDGET) throw new Error(`tab "all" returned ${firstPart.length} characters, past the budget`);
    if (!firstPart.endsWith("\n")) throw new Error('tab "all" did not stop at a paragraph');
    if (typeof next.start_index !== "number" || typeof next.tab !== "string") throw new Error("coverage.next does not name a tab and a start_index");
    if (!all.coverage?.tabs?.not_returned?.includes(SECOND_TITLE)) throw new Error("the second tab is not named as not returned");

    if (!rest || typeof rest.text !== "string") throw new Error("the call with coverage.next answered no text");
    if (firstPart + restText !== expected) {
      const overlap = expected.length - (firstPart.length + restText.length);
      throw new Error(`the two parts joined are not the tab's text (${overlap > 0 ? `${overlap} characters missing` : `${-overlap} characters repeated`} or out of order)`);
    }
  },
};
