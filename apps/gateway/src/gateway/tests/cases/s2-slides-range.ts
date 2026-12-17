import type { TestCase } from "../types";
import { resultJson, resultText } from "../result-json";

type Read = {
  slides?: Array<{ objectId?: string; n?: number; elements?: Array<{ text?: string }> }>;
  coverage?: { complete?: boolean; slides?: { total?: number; start_slide?: number; end_slide?: number } };
};

/** Object ids the case names (at least five characters, as the Slides API
 * takes them), and the line each new slide carries. */
const SLIDES = [
  { slide: "s2_slide_two", box: "s2_box_two", text: "S2-SLIDE-TWO" },
  { slide: "s2_slide_three", box: "s2_box_three", text: "S2-SLIDE-THREE" },
];

/**
 * S2 (Slides scenario, GWS return the content): a three-slide deck read
 * with start_slide 2 and end_slide 2 returns slide 2 alone, numbered n 2,
 * and its coverage says which slides of how many it holds.
 *
 * THE DECK IS MADE BY THE CASE, EACH RUN: created with the smoke prefix and
 * the run stamp (one slide), then given two blank slides after it, each with
 * a text box holding its own line, in one batch update. Deleted at the end.
 */
export const s2SlidesRange: TestCase = {
  id: "S2",
  title: "a deck read with start_slide and end_slide returns that slide alone, with its number",
  covers: ["gws-mcp__slides_create", "gws-mcp__slides_batch_update", "gws-mcp__slides_get", "gws-mcp__slides_delete"],
  accounts: ["sender"],
  run: async (ctx) => {
    const created = await ctx.call("gws-mcp__slides_create", { title: `[smoke] deck range ${ctx.stamp}` }, { as: "sender" });
    const presentationId = resultJson<{ presentationId?: string }>("slides_create", created).presentationId;
    if (!presentationId) throw new Error("slides_create returned no presentation id, so nothing can be cleaned up");
    ctx.defer("delete the range deck", async () => {
      const res = await ctx.call("gws-mcp__slides_delete", { presentation_id: presentationId }, { as: "sender" });
      if (res.isError) ctx.evidence("RESIDUE: the range deck could not be deleted");
    });

    const requests = SLIDES.flatMap((s, i) => [
      { createSlide: { objectId: s.slide, insertionIndex: i + 1, slideLayoutReference: { predefinedLayout: "BLANK" } } },
      {
        createShape: {
          objectId: s.box,
          shapeType: "TEXT_BOX",
          elementProperties: {
            pageObjectId: s.slide,
            size: { width: { magnitude: 3_000_000, unit: "EMU" }, height: { magnitude: 500_000, unit: "EMU" } },
            transform: { scaleX: 1, scaleY: 1, translateX: 500_000, translateY: 500_000, unit: "EMU" },
          },
        },
      },
      { insertText: { objectId: s.box, text: s.text, insertionIndex: 0 } },
    ]);
    const built = await ctx.call("gws-mcp__slides_batch_update", { presentation_id: presentationId, requests }, { as: "sender" });
    if (built.isError) throw new Error(`slides_batch_update refused the two slides: ${resultText(built).slice(0, 200)}`);

    const read = resultJson<Read>(
      "slides_get",
      await ctx.call("gws-mcp__slides_get", { presentation_id: presentationId, start_slide: 2, end_slide: 2 }, { as: "sender" })
    );
    const slides = read.slides ?? [];
    const texts = slides.flatMap((s) => (s.elements ?? []).map((e) => e.text ?? ""));
    ctx.evidence(
      `slides ${slides.length}, n ${JSON.stringify(slides.map((s) => s.n))}, ids ${JSON.stringify(slides.map((s) => s.objectId))}, ` +
        `coverage.slides ${JSON.stringify(read.coverage?.slides)}, complete ${read.coverage?.complete}`
    );

    if (slides.length !== 1) throw new Error(`start_slide 2 and end_slide 2 returned ${slides.length} slides, not 1`);
    if (slides[0].n !== 2) throw new Error(`the slide returned has n ${String(slides[0].n)}, not 2`);
    if (slides[0].objectId !== SLIDES[0].slide) throw new Error("the slide returned is not the deck's second slide");
    if (!texts.some((t) => t.includes(SLIDES[0].text))) throw new Error("the second slide's line is not in the answer");
    if (texts.some((t) => t.includes(SLIDES[1].text))) throw new Error("the third slide's line came back from a read of slide 2");
    const cov = read.coverage?.slides;
    if (cov?.total !== 3 || cov.start_slide !== 2 || cov.end_slide !== 2) {
      throw new Error(`coverage.slides is ${JSON.stringify(cov)}, not 2 to 2 of 3`);
    }
    if (read.coverage?.complete !== false) throw new Error("a read of one slide of three says complete");
  },
};
