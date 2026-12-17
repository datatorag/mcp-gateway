import type { TestCase } from "../types";
import { resultJson, resultText } from "../result-json";

type Element = { objectId?: string; text?: string; table?: string[][]; group?: Element[] };
type Read = {
  slides?: Array<{
    objectId?: string;
    n?: number;
    elements?: Element[];
    notes?: unknown;
    images?: unknown;
    tables?: Array<{ objectId?: string; table?: string[][] }>;
    groups?: Array<{ objectId?: string; group?: Element[] }>;
  }>;
  coverage?: { complete?: boolean; skipped?: Record<string, number> };
};
type Page = { slideProperties?: { notesPage?: { notesProperties?: { speakerNotesObjectId?: string } } } };

/** The cells, row by row; one is left empty on purpose. */
const CELLS = [
  ["Tier", "Price", "Notes"],
  ["Pro", "s1-price-49", ""],
];
const LEFT = "s1-grouped-left";
const RIGHT = "s1-grouped-right";
/** Object ids the case names. The Slides API takes ids of at least five
 * characters; the deck is new, so fixed ids cannot collide. */
const IDS = { table: "s1_table", left: "s1_left", right: "s1_right", group: "s1_group" };

const box = (objectId: string, pageObjectId: string, translateX: number) => ({
  createShape: {
    objectId,
    shapeType: "TEXT_BOX",
    elementProperties: {
      pageObjectId,
      size: { width: { magnitude: 2_500_000, unit: "EMU" }, height: { magnitude: 400_000, unit: "EMU" } },
      transform: { scaleX: 1, scaleY: 1, translateX, translateY: 3_800_000, unit: "EMU" },
    },
  },
});

/**
 * S1 (Slides scenario, GWS return the content): one slide holding a 2x3
 * table with one empty cell, a group of two text boxes, and speaker notes is
 * read by slides_get, and the answer carries the table's rows in order (the
 * empty cell as "") under tables, both texts inside the group under groups,
 * neither of them in elements, the notes, n 1, and images 0, so the coverage
 * block has nothing left to count and says complete.
 *
 * THE DECK IS MADE BY THE CASE, EACH RUN: created with the smoke prefix and
 * the run stamp, its own first slide given the table, its cells' text, two
 * text boxes, and the group with one batch update. The speaker notes shape
 * exists from the slide's creation and its id is only in the raw page, so
 * one gws_run read of that page (a get, under a fields mask) finds it, and a
 * second batch update writes the notes. Deleted at the end.
 */
export const s1SlidesContent: TestCase = {
  id: "S1",
  title: "a slide's read returns its table rows, the text inside a group, and its speaker notes, and says complete",
  covers: ["gws-mcp__slides_create", "gws-mcp__slides_batch_update", "gws-mcp__slides_get", "gws-mcp__slides_delete", "gws-mcp__gws_run"],
  accounts: ["sender"],
  run: async (ctx) => {
    const notes = `S1 speaker notes ${ctx.stamp}`;
    const created = await ctx.call("gws-mcp__slides_create", { title: `[smoke] deck content ${ctx.stamp}` }, { as: "sender" });
    const deck = resultJson<{ presentationId?: string; slides?: Array<{ objectId?: string }> }>("slides_create", created);
    const presentationId = deck.presentationId;
    if (!presentationId) throw new Error("slides_create returned no presentation id, so nothing can be cleaned up");
    ctx.defer("delete the content deck", async () => {
      const res = await ctx.call("gws-mcp__slides_delete", { presentation_id: presentationId }, { as: "sender" });
      if (res.isError) ctx.evidence("RESIDUE: the content deck could not be deleted");
    });
    const slideId = deck.slides?.[0]?.objectId;
    if (!slideId) throw new Error("the new deck reported no first slide to write on");

    const cellWrites = CELLS.flatMap((row, rowIndex) =>
      row.flatMap((text, columnIndex) =>
        text ? [{ insertText: { objectId: IDS.table, cellLocation: { rowIndex, columnIndex }, text, insertionIndex: 0 } }] : []
      )
    );
    const built = await ctx.call(
      "gws-mcp__slides_batch_update",
      {
        presentation_id: presentationId,
        requests: [
          { createTable: { objectId: IDS.table, elementProperties: { pageObjectId: slideId }, rows: 2, columns: 3 } },
          ...cellWrites,
          box(IDS.left, slideId, 400_000),
          { insertText: { objectId: IDS.left, text: LEFT, insertionIndex: 0 } },
          box(IDS.right, slideId, 3_200_000),
          { insertText: { objectId: IDS.right, text: RIGHT, insertionIndex: 0 } },
          { groupObjects: { groupObjectId: IDS.group, childrenObjectIds: [IDS.left, IDS.right] } },
        ],
      },
      { as: "sender" }
    );
    if (built.isError) throw new Error(`slides_batch_update refused the table and group: ${resultText(built).slice(0, 200)}`);

    const page = resultJson<Page>(
      "the slide's page",
      await ctx.call(
        "gws-mcp__gws_run",
        {
          service: "slides",
          resource: "presentations.pages",
          method: "get",
          params: { presentationId, pageObjectId: slideId, fields: "slideProperties.notesPage.notesProperties.speakerNotesObjectId" },
        },
        { as: "sender" }
      )
    );
    const notesId = page.slideProperties?.notesPage?.notesProperties?.speakerNotesObjectId;
    if (!notesId) throw new Error("the slide's page names no speaker notes shape");
    const noted = await ctx.call(
      "gws-mcp__slides_batch_update",
      { presentation_id: presentationId, requests: [{ insertText: { objectId: notesId, text: notes, insertionIndex: 0 } }] },
      { as: "sender" }
    );
    if (noted.isError) throw new Error(`slides_batch_update refused the speaker notes: ${resultText(noted).slice(0, 200)}`);

    const read = resultJson<Read>("slides_get", await ctx.call("gws-mcp__slides_get", { presentation_id: presentationId }, { as: "sender" }));
    const slide = read.slides?.[0];
    const elements = slide?.elements ?? [];
    const table = slide?.tables?.find((t) => t.objectId === IDS.table)?.table;
    const group = slide?.groups?.find((g) => g.objectId === IDS.group)?.group ?? [];
    const inElements = elements.filter((e) => e.objectId === IDS.table || e.objectId === IDS.group).length;
    const groupTexts = group.map((c) => (c.text ?? "").trim());
    ctx.evidence(
      `slides ${read.slides?.length}, n ${slide?.n}, table ${JSON.stringify(table)}, group texts ${JSON.stringify(groupTexts)}, ` +
        `notes match ${slide?.notes === notes}, images ${String(slide?.images)}, complete ${read.coverage?.complete}, skipped ${JSON.stringify(read.coverage?.skipped)}`
    );

    if (read.slides?.length !== 1) throw new Error(`the deck read back ${read.slides?.length} slides, not 1`);
    if (slide?.n !== 1) throw new Error(`the slide's n is ${String(slide?.n)}, not 1`);
    if (inElements > 0) throw new Error("the table or the group came back in elements, where an insertText walk would reach it");
    if (JSON.stringify(table) !== JSON.stringify(CELLS)) throw new Error("the table did not come back as its rows of cell text, the empty cell kept");
    if (!groupTexts.includes(LEFT) || !groupTexts.includes(RIGHT)) throw new Error("the group did not come back with both of its texts");
    if (slide?.notes !== notes) throw new Error("the speaker notes did not come back as written");
    if (slide?.images !== 0) throw new Error(`images is ${String(slide?.images)} on a slide with no pictures`);
    if (read.coverage?.complete !== true) throw new Error("the read left nothing out and coverage does not say complete");
  },
};
