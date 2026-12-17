import type { TestCase } from "../types";
import { resultJson, resultText } from "../result-json";

type Tabs = { total?: number; returned?: number; not_returned?: string[] };
type Read = { text?: unknown; tabs?: Array<{ title?: string; id?: string; text?: string }>; coverage?: { tabs?: Tabs } };
type Reply = { replies?: Array<{ addDocumentTab?: { tabProperties?: { tabId?: string } } }> };

const FIRST = "DC2-FIRST-TAB\n";
const SECOND = "DC2-SECOND-TAB\n";
const SECOND_TITLE = "DC2 second";

/**
 * DC2 (Docs scenario, GWS return the content): a doc with two tabs.
 * docs_get's default read returns the top tab only and its coverage names
 * the other; `tab` with the second tab's title returns that tab; and
 * `tab: "all"` returns both in `tabs`, each with its title and id.
 *
 * THE DOC IS MADE BY THE CASE, EACH RUN: created with the smoke prefix and
 * the run stamp, given a line and a second tab with one batch update
 * (insertText, then addDocumentTab), and a line in the second tab with a
 * second (insertText at the new tab's id, which only the first update's
 * reply names). Deleted at the end.
 */
export const dc2DocsTabs: TestCase = {
  id: "DC2",
  title: "a doc's default read is its top tab, tab reads the second by title, and all reads both",
  covers: ["gws-mcp__docs_create", "gws-mcp__docs_batch_update", "gws-mcp__docs_get", "gws-mcp__docs_delete"],
  accounts: ["sender"],
  run: async (ctx) => {
    const created = await ctx.call("gws-mcp__docs_create", { title: `[smoke] doc tabs ${ctx.stamp}` }, { as: "sender" });
    const documentId = resultJson<{ documentId?: string }>("docs_create", created).documentId;
    if (!documentId) throw new Error("docs_create returned no document id, so nothing can be cleaned up");
    ctx.defer("delete the tabs doc", async () => {
      const res = await ctx.call("gws-mcp__docs_delete", { document_id: documentId }, { as: "sender" });
      if (res.isError) ctx.evidence("RESIDUE: the tabs doc could not be deleted");
    });

    const added = await ctx.call(
      "gws-mcp__docs_batch_update",
      {
        document_id: documentId,
        requests: [
          { insertText: { location: { index: 1 }, text: FIRST } },
          { addDocumentTab: { tabProperties: { title: SECOND_TITLE } } },
        ],
      },
      { as: "sender" }
    );
    if (added.isError) throw new Error(`docs_batch_update refused the second tab: ${resultText(added).slice(0, 200)}`);
    const tabId = resultJson<Reply>("docs_batch_update", added).replies?.[1]?.addDocumentTab?.tabProperties?.tabId;
    if (!tabId) throw new Error("addDocumentTab answered no tab id for the second tab");
    const wrote = await ctx.call(
      "gws-mcp__docs_batch_update",
      { document_id: documentId, requests: [{ insertText: { location: { tabId, index: 1 }, text: SECOND } }] },
      { as: "sender" }
    );
    if (wrote.isError) throw new Error(`docs_batch_update refused the second tab's text: ${resultText(wrote).slice(0, 200)}`);

    const read = async (args: Record<string, unknown>) =>
      resultJson<Read>("docs_get", await ctx.call("gws-mcp__docs_get", { document_id: documentId, mode: "text", ...args }, { as: "sender" }));

    const plain = await read({});
    const named = await read({ tab: SECOND_TITLE });
    const all = await read({ tab: "all" });
    const plainText = typeof plain.text === "string" ? plain.text : "";
    const namedText = typeof named.text === "string" ? named.text : "";
    ctx.evidence(
      `default: first ${plainText.includes(FIRST)}, second ${plainText.includes(SECOND)}, other tab named ${plain.coverage?.tabs?.not_returned?.includes(SECOND_TITLE)}; ` +
        `by title: second ${namedText.includes(SECOND)}, first ${namedText.includes(FIRST)}; all: ${all.tabs?.length} tabs`
    );

    if (typeof plain.text !== "string") throw new Error("the default read answered no text string");
    if (!plainText.includes(FIRST)) throw new Error("the default read does not return the top tab");
    if (plainText.includes(SECOND)) throw new Error("the default read returned the second tab's text as well");
    if (plain.coverage?.tabs?.total !== 2) throw new Error(`the doc has two tabs and coverage counted ${plain.coverage?.tabs?.total}`);
    if (!plain.coverage?.tabs?.not_returned?.includes(SECOND_TITLE)) throw new Error("the default read's coverage does not name the second tab");

    if (!namedText.includes(SECOND)) throw new Error("tab with the second tab's title did not return that tab");
    if (namedText.includes(FIRST)) throw new Error("tab with the second tab's title returned the top tab's text");

    const tabs = all.tabs ?? [];
    if (tabs.length !== 2) throw new Error(`tab "all" returned ${tabs.length} tabs, not 2`);
    if (!tabs[0].text?.includes(FIRST)) throw new Error('tab "all" does not carry the top tab\'s text first');
    if (!tabs[1].text?.includes(SECOND) || tabs[1].id !== tabId || tabs[1].title !== SECOND_TITLE) {
      throw new Error('tab "all" does not carry the second tab, with its title and id, second');
    }
    if (all.coverage?.tabs?.returned !== 2) throw new Error(`tab "all" says ${all.coverage?.tabs?.returned} tabs returned, not 2`);
  },
};
