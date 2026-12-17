import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../create-server.js";
import { GwsClient } from "../gws-client.js";
import { retryClock } from "../google-api/rate-limit-retry.js";
import { MAX_RESPONSE_SIZE } from "../tools/response.js";

/* GWS step 2, PR 2: the deck reader returns what a slide read used to leave
 * out (tables as rows of cell text, the elements inside groups, speaker
 * notes, a 1-based slide number, and a count of pictures), reads a range of
 * slides, and stops a deck past the 900 KB cap after a whole slide with the
 * exact arguments of the next call.
 *
 * Driven through the MCP server the way the gateway calls it, against a
 * stubbed fetch answering with the shapes the Slides API reference documents:
 * Page (`pageElements`, `slideProperties.notesPage`), Table
 * (`table.tableRows[].tableCells[].text.textElements`), Group
 * (`elementGroup.children`), NotesProperties (`speakerNotesObjectId`), Image,
 * Video, and SheetsChart. */

const TOKEN = "fixture-bearer-not-a-real-token";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const GOOGLE_DOC = "application/vnd.google-apps.document";
const GOOGLE_SLIDES = "application/vnd.google-apps.presentation";
const PPTX = "application/vnd.openxmlformats-officedocument.presentationml.presentation";

type Result = { isError?: boolean; content: Array<{ text: string }> };
type Sent = { method: string; url: URL; body?: string };

async function call(name: string, args: Record<string, unknown>) {
  const server = createMcpServer(new GwsClient({ accessToken: TOKEN }));
  const [a, b] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(a), mcp.connect(b)]);
  return (await mcp.callTool({ name, arguments: args })) as Result;
}

function google(respond: (req: Sent) => Response) {
  const sent: Sent[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const req = {
      method: (init?.method ?? "GET").toUpperCase(),
      url: new URL(String(input)),
      body: typeof init?.body === "string" ? init.body : undefined,
    };
    sent.push(req);
    return respond(req);
  });
  return sent;
}

/** A Slides deck served by presentations.get, and Drive's metadata naming it
 * a Google Slides file, so drive_read_file can read the same deck. */
function serveDeck(deck: unknown, mimeType = GOOGLE_SLIDES) {
  return google(({ url }) =>
    url.hostname === "slides.googleapis.com" ? json(deck) : json({ name: "Deck", mimeType })
  );
}

const body = (res: Result) => JSON.parse(res.content[0].text) as Record<string, any>;

beforeEach(() => {
  vi.spyOn(retryClock, "sleep").mockResolvedValue();
});
afterEach(() => {
  vi.restoreAllMocks();
});

/* ---------- fixtures, in the API's own shapes ---------- */

const runs = (text: string) => ({
  textElements: text
    .split(/(?<=\n)/)
    .flatMap((p) => [{ paragraphMarker: { style: {} } }, { textRun: { content: p, style: {} } }]),
});
const textBox = (objectId: string, text?: string, placeholder?: string) => ({
  objectId,
  shape: {
    shapeType: "TEXT_BOX",
    ...(placeholder ? { placeholder: { type: placeholder } } : {}),
    ...(text !== undefined ? { text: runs(text) } : {}),
  },
});
/** A table as the API returns it: every cell position present, a filled cell
 * with its text ending in a paragraph's newline, an empty cell (null here)
 * with no text at all. */
const table = (objectId: string, cells: Array<Array<string | null>>) => ({
  objectId,
  table: {
    rows: cells.length,
    columns: cells[0].length,
    tableRows: cells.map((row, r) => ({
      rowHeight: { magnitude: 3000, unit: "EMU" },
      tableCells: row.map((c, col) => ({
        location: { rowIndex: r, columnIndex: col },
        rowSpan: 1,
        columnSpan: 1,
        ...(c === null ? {} : { text: runs(`${c}\n`) }),
      })),
    })),
    tableColumns: cells[0].map(() => ({ columnWidth: { magnitude: 3000, unit: "EMU" } })),
  },
});
const group = (objectId: string, children: unknown[]) => ({ objectId, elementGroup: { children } });
const image = (objectId: string) => ({ objectId, image: { contentUrl: "https://example.com/img", imageProperties: {} } });
const video = (objectId: string) => ({ objectId, video: { source: "YOUTUBE", id: "abc", videoProperties: {} } });
const chart = (objectId: string) => ({ objectId, sheetsChart: { spreadsheetId: "sp-1", chartId: 7, contentUrl: "https://example.com/c" } });
const notesPage = (slideId: string, text?: string) => ({
  objectId: `${slideId}_notes`,
  pageType: "NOTES",
  notesProperties: { speakerNotesObjectId: `${slideId}_speaker` },
  pageElements: [
    { objectId: `${slideId}_thumb`, image: { contentUrl: "https://example.com/thumb" } },
    textBox(`${slideId}_speaker`, text, "BODY"),
  ],
});
const slide = (objectId: string, pageElements: unknown[], notes?: string) => ({
  objectId,
  pageType: "SLIDE",
  pageElements,
  slideProperties: { layoutObjectId: "l1", masterObjectId: "m1", notesPage: notesPage(objectId, notes) },
});
const deckOf = (slides: unknown[]) => ({
  presentationId: "deck-1",
  title: "Deck",
  slides,
  layouts: [{ objectId: "l1", pageType: "LAYOUT", pageElements: [textBox("l1_t", undefined, "TITLE")] }],
  masters: [{ objectId: "m1", pageType: "MASTER", pageElements: [] }],
});

/** The S1 slide: a title, a 2x3 table with one empty cell, a group of two
 * text boxes, and speaker notes. */
const s1Slide = slide(
  "slide_one",
  [
    textBox("slide_one_title", "Pricing\n", "TITLE"),
    table("slide_one_table", [
      ["Tier", "Price", "Notes"],
      ["Pro", "price-49", null],
    ]),
    group("slide_one_group", [textBox("grouped_left", "grouped-left\n"), textBox("grouped_right", "grouped-right\n")]),
  ],
  "Say the price twice.\n"
);

/* ---------- the old answer, as origin/main wrote it ---------- */

/** What origin/main's slides_get and drive_read_file answered for the
 * text-only fixture, captured by running origin/main's code on it (both
 * answers, verbatim). A deck of text placeholders gains only the new keys
 * named below; every old key keeps its value and its place. */
const TEXT_ONLY = JSON.parse(readFileSync(new URL("./deck.text-only.fixture.json", import.meta.url), "utf8"));
const OLD_SLIDES_GET =
  "{\n  \"presentationId\": \"deck-text-only\",\n  \"title\": \"Quarterly plan été\",\n  \"slides\": [\n    {\n      \"objectId\": \"p1\",\n      \"placeholder_map\": {\n        \"CENTERED_TITLE\": \"p1_title\",\n        \"SUBTITLE\": \"p1_subtitle\"\n      },\n      \"elements\": [\n        {\n          \"objectId\": \"p1_title\",\n          \"placeholderType\": \"CENTERED_TITLE\",\n          \"text\": \"Plan for 2027\\n\"\n        },\n        {\n          \"objectId\": \"p1_subtitle\",\n          \"placeholderType\": \"SUBTITLE\"\n        },\n        {\n          \"objectId\": \"p1_box\",\n          \"text\": \"First line, \\\"quoted\\\"\\nSecond line → café\\n\"\n        }\n      ]\n    },\n    {\n      \"objectId\": \"p2\",\n      \"placeholder_map\": {\n        \"TITLE\": \"p2_title\",\n        \"BODY\": \"p2_body\"\n      },\n      \"elements\": [\n        {\n          \"objectId\": \"p2_title\",\n          \"placeholderType\": \"TITLE\",\n          \"text\": \"Budget\\n\"\n        },\n        {\n          \"objectId\": \"p2_body\",\n          \"placeholderType\": \"BODY\",\n          \"text\": \"Hiring\\nTools\\n\"\n        }\n      ]\n    }\n  ],\n  \"coverage\": {\n    \"complete\": true,\n    \"skipped\": {\n      \"tables\": 0,\n      \"groups\": 0,\n      \"images\": 0,\n      \"charts\": 0,\n      \"notes\": 0\n    },\n    \"truncated\": false\n  }\n}";
const OLD_DRIVE_READ_FILE =
  "{\n  \"fileId\": \"deck-text-only\",\n  \"name\": \"Deck\",\n  \"mimeType\": \"application/vnd.google-apps.presentation\",\n  \"content\": [\n    {\n      \"objectId\": \"p1\",\n      \"placeholder_map\": {\n        \"CENTERED_TITLE\": \"p1_title\",\n        \"SUBTITLE\": \"p1_subtitle\"\n      },\n      \"elements\": [\n        {\n          \"objectId\": \"p1_title\",\n          \"placeholderType\": \"CENTERED_TITLE\",\n          \"text\": \"Plan for 2027\\n\"\n        },\n        {\n          \"objectId\": \"p1_subtitle\",\n          \"placeholderType\": \"SUBTITLE\"\n        },\n        {\n          \"objectId\": \"p1_box\",\n          \"text\": \"First line, \\\"quoted\\\"\\nSecond line → café\\n\"\n        }\n      ]\n    },\n    {\n      \"objectId\": \"p2\",\n      \"placeholder_map\": {\n        \"TITLE\": \"p2_title\",\n        \"BODY\": \"p2_body\"\n      },\n      \"elements\": [\n        {\n          \"objectId\": \"p2_title\",\n          \"placeholderType\": \"TITLE\",\n          \"text\": \"Budget\\n\"\n        },\n        {\n          \"objectId\": \"p2_body\",\n          \"placeholderType\": \"BODY\",\n          \"text\": \"Hiring\\nTools\\n\"\n        }\n      ]\n    }\n  ],\n  \"coverage\": {\n    \"complete\": true,\n    \"skipped\": {\n      \"tables\": 0,\n      \"groups\": 0,\n      \"images\": 0,\n      \"charts\": 0,\n      \"notes\": 0\n    },\n    \"truncated\": false\n  }\n}";

/** What origin/main's slides_get and drive_read_file answered for a deck
 * WITH a table, a group (holding text, a picture, and a chart), a picture,
 * a chart, and speaker notes, captured by running origin/main's code on
 * deck.tables-groups.fixture.json (both answers, verbatim; drive_read_file was
 * already compact there). */
const RICH = JSON.parse(readFileSync(new URL("./deck.tables-groups.fixture.json", import.meta.url), "utf8"));
const MAIN_RICH_SLIDES_GET = "{\n  \"presentationId\": \"deck-rich\",\n  \"title\": \"Pricing review\",\n  \"slides\": [\n    {\n      \"objectId\": \"rich_1\",\n      \"placeholder_map\": {\n        \"TITLE\": \"rich_1_title\"\n      },\n      \"elements\": [\n        {\n          \"objectId\": \"rich_1_title\",\n          \"placeholderType\": \"TITLE\",\n          \"text\": \"Pricing\\n\"\n        },\n        {\n          \"objectId\": \"rich_1_box\",\n          \"text\": \"Below the table\\n\"\n        }\n      ]\n    },\n    {\n      \"objectId\": \"rich_2\",\n      \"placeholder_map\": {\n        \"TITLE\": \"rich_2_title\"\n      },\n      \"elements\": [\n        {\n          \"objectId\": \"rich_2_title\",\n          \"placeholderType\": \"TITLE\",\n          \"text\": \"Next steps\\n\"\n        }\n      ]\n    }\n  ],\n  \"coverage\": {\n    \"complete\": false,\n    \"skipped\": {\n      \"tables\": 1,\n      \"groups\": 1,\n      \"images\": 1,\n      \"charts\": 1,\n      \"notes\": 1\n    },\n    \"truncated\": false\n  }\n}";
const MAIN_RICH_DRIVE_READ_FILE = "{\"fileId\":\"deck-rich\",\"name\":\"Deck\",\"mimeType\":\"application/vnd.google-apps.presentation\",\"content\":[{\"objectId\":\"rich_1\",\"placeholder_map\":{\"TITLE\":\"rich_1_title\"},\"elements\":[{\"objectId\":\"rich_1_title\",\"placeholderType\":\"TITLE\",\"text\":\"Pricing\\n\"},{\"objectId\":\"rich_1_box\",\"text\":\"Below the table\\n\"}]},{\"objectId\":\"rich_2\",\"placeholder_map\":{\"TITLE\":\"rich_2_title\"},\"elements\":[{\"objectId\":\"rich_2_title\",\"placeholderType\":\"TITLE\",\"text\":\"Next steps\\n\"}]}],\"coverage\":{\"complete\":false,\"skipped\":{\"tables\":1,\"groups\":1,\"images\":1,\"charts\":1,\"notes\":1},\"truncated\":false}}";

/** The keys this change adds to an answer made the old way, and only these,
 * as paths (`[]` is every item of a list; `slides` is drive_read_file's
 * `content`). Removing them from today's answer must leave origin/main's
 * answer, byte for byte once both are compact, and today's answer may hold
 * no key outside origin/main's keys and this list, so a key added later
 * cannot hide a change. */
const ADDED_KEYS = [
  "slides[].n",
  "slides[].notes",
  "slides[].images",
  "slides[].tables",
  "slides[].tables[].objectId",
  "slides[].tables[].position",
  "slides[].tables[].table",
  "slides[].groups",
  "slides[].groups[].objectId",
  "slides[].groups[].position",
  "slides[].groups[].group",
  "coverage.skipped.videos",
  "coverage.skipped.images_in_groups",
  "coverage.skipped.charts_in_groups",
  "coverage.skipped.videos_in_groups",
] as const;
/** Added keys whose values are content written as slide elements are (a
 * group's children): their insides are not key paths of the answer's own. */
const ADDED_CONTENT = ["slides[].groups[].group"] as const;

/** Every key path in a JSON value, `[]` standing for any list item, not
 * descending into the paths named in `opaque`. */
function keyPaths(value: unknown, opaque: Set<string>, prefix = "", into = new Set<string>()): Set<string> {
  if (opaque.has(prefix)) return into;
  if (Array.isArray(value)) {
    for (const item of value) keyPaths(item, opaque, `${prefix}[]`, into);
  } else if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      const path = prefix ? `${prefix}.${key}` : key;
      into.add(path);
      keyPaths(child, opaque, path, into);
    }
  }
  return into;
}

/** The added keys, for an answer whose slides are under `slidesKey`. */
const forKey = (keys: readonly string[], slidesKey: "slides" | "content") => keys.map((k) => k.replace(/^slides\b/, slidesKey));
const addedFor = (slidesKey: "slides" | "content") => forKey(ADDED_KEYS, slidesKey);

/** The answer with the added keys removed, walking each path. */
function withoutAddedKeys(answer: Record<string, any>, slidesKey: "slides" | "content") {
  const copy = structuredClone(answer);
  const drop = (node: any, parts: string[]) => {
    if (node === null || typeof node !== "object") return;
    const [head, ...rest] = parts;
    const list = head.endsWith("[]");
    const key = list ? head.slice(0, -2) : head;
    if (rest.length === 0 && !list) {
      delete node[key];
      return;
    }
    const next = node[key];
    if (list) for (const item of next ?? []) drop(item, rest);
    else drop(next, rest);
  };
  for (const path of addedFor(slidesKey)) drop(copy, path.split("."));
  return copy;
}

/** No key outside origin/main's keys and the added ones. */
function expectNoOtherKeys(now: Record<string, any>, before: Record<string, any>, slidesKey: "slides" | "content") {
  const opaque = new Set(forKey(ADDED_CONTENT, slidesKey));
  const allowed = new Set([...keyPaths(before, opaque), ...addedFor(slidesKey)]);
  expect([...keyPaths(now, opaque)].filter((path) => !allowed.has(path))).toEqual([]);
}

/** Today's answer against origin/main's: equal once the added keys are
 * removed, and no key outside the old keys and the added ones. */
function expectOldAnswerKept(now: Record<string, any>, old: string, slidesKey: "slides" | "content") {
  const before = JSON.parse(old);
  expect(JSON.stringify(withoutAddedKeys(now, slidesKey))).toBe(JSON.stringify(before));
  expectNoOtherKeys(now, before, slidesKey);
}

describe("a slides_get call made the old way keeps the old answer", () => {
  it("a deck of text placeholders answers origin/main's answer plus only the new keys", async () => {
    serveDeck(TEXT_ONLY);
    const res = await call("slides_get", { presentation_id: "deck-text-only" });
    expect(res.isError).toBeFalsy();
    expect(res.content).toHaveLength(1);
    const now = body(res);
    expectOldAnswerKept(now, OLD_SLIDES_GET, "slides");
    // The key check is not vacuous. Removing the added keys catches any new
    // key beside the old ones; this check catches what that removal hides, a
    // key inside an added one.
    const hidden = structuredClone(now);
    hidden.slides[0].notes = { text: "" };
    expect(JSON.stringify(withoutAddedKeys(hidden, "slides"))).toBe(JSON.stringify(JSON.parse(OLD_SLIDES_GET)));
    expect(() => expectOldAnswerKept(hidden, OLD_SLIDES_GET, "slides")).toThrow(/slides\[\]\.notes\.text/);
    expect(now.slides.map((s: any) => [s.n, s.notes, s.images])).toEqual([
      [1, "", 0],
      [2, "", 0],
    ]);
    expect(now.coverage.skipped.videos).toBe(0);
  });

  it("drive_read_file on the same deck answers its origin/main answer plus only the new keys", async () => {
    serveDeck(TEXT_ONLY);
    const now = body(await call("drive_read_file", { file_id: "deck-text-only" }));
    expectOldAnswerKept(now, OLD_DRIVE_READ_FILE, "content");
  });

  it.each([
    ["slides_get", { presentation_id: "deck-rich" }, MAIN_RICH_SLIDES_GET, "slides"],
    ["drive_read_file", { file_id: "deck-rich" }, MAIN_RICH_DRIVE_READ_FILE, "content"],
  ] as const)("%s on a deck with tables and groups: elements are origin/main's, byte for byte, and the data is origin/main's plus only the new keys", async (tool, args, main, key) => {
    serveDeck(RICH);
    const now = body(await call(tool, args));
    const before = JSON.parse(main);
    // elements, slide by slide, exactly as origin/main wrote them: no table
    // or group id among them for an insertText walk to hit.
    expect(now[key].map((s: any) => JSON.stringify(s.elements))).toEqual(before[key].map((s: any) => JSON.stringify(s.elements)));
    // The data apart from coverage, once the added keys are removed.
    const { coverage: nowCoverage, ...nowData } = withoutAddedKeys(now, key);
    const { coverage: mainCoverage, ...mainData } = before;
    expect(JSON.stringify(nowData)).toBe(JSON.stringify(mainData));
    // Coverage keeps every key origin/main had, with its type; its counts
    // change because the table, the group, and the notes are returned now.
    for (const [k, v] of Object.entries(mainCoverage)) expect(typeof nowCoverage[k], k).toBe(typeof v);
    for (const k of Object.keys(mainCoverage.skipped)) expect(typeof nowCoverage.skipped[k], k).toBe("number");
    expectNoOtherKeys(now, before, key);

    const [one, two] = now[key];
    expect(one.tables).toEqual([{ objectId: "rich_1_table", position: 2, table: [["Tier", "Price", "Notes"], ["Pro", "price-49", ""]] }]);
    expect(one.groups).toEqual([
      { objectId: "rich_1_group", position: 4, group: [{ objectId: "rich_1_left", text: "grouped-left\n" }, { objectId: "rich_1_right", text: "grouped-right\n" }] },
    ]);
    expect([one.n, one.notes, one.images, two.n, two.tables, two.groups]).toEqual([1, "Say the price twice.", 2, 2, [], []]);
    // origin/main's meaning for images and charts: top-level elements, a
    // group counted once with what is inside it. What is inside a group
    // that is now returned is counted under keys of its own.
    expect(now.coverage.skipped).toEqual({
      tables: 0,
      groups: 0,
      images: 1,
      charts: 1,
      notes: 0,
      videos: 0,
      images_in_groups: 1,
      charts_in_groups: 1,
      videos_in_groups: 0,
    });
  });

  it("every old key is where it was: presentationId, title, slides[].objectId, placeholder_map, elements[].objectId, placeholderType, text", async () => {
    serveDeck(deckOf([s1Slide]));
    const out = body(await call("slides_get", { presentation_id: "deck-1" }));
    expect(Object.keys(out)).toEqual(["presentationId", "title", "slides", "coverage"]);
    expect(out.presentationId).toBe("deck-1");
    expect(out.title).toBe("Deck");
    const [s] = out.slides;
    expect(Object.keys(s).slice(0, 3)).toEqual(["objectId", "placeholder_map", "elements"]);
    expect(s.objectId).toBe("slide_one");
    expect(s.placeholder_map).toEqual({ TITLE: "slide_one_title" });
    // The text elements, exactly as before, and nothing else.
    expect(s.elements).toEqual([{ objectId: "slide_one_title", placeholderType: "TITLE", text: "Pricing\n" }]);
  });

  it("answers in compact JSON", async () => {
    serveDeck(deckOf([s1Slide]));
    const res = await call("slides_get", { presentation_id: "deck-1" });
    expect(res.content[0].text).not.toContain("\n  ");
  });
});

describe("a slide returns its tables, groups, notes, number, and picture count", () => {
  it("the S1 slide: table rows with the empty cell kept, both group texts, the notes, n 1, images 0, complete", async () => {
    serveDeck(deckOf([s1Slide]));
    const out = body(await call("slides_get", { presentation_id: "deck-1" }));
    const [s] = out.slides;
    expect(s.n).toBe(1);
    expect(s.elements).toEqual([{ objectId: "slide_one_title", placeholderType: "TITLE", text: "Pricing\n" }]);
    expect(s.tables).toEqual([
      {
        objectId: "slide_one_table",
        position: 2,
        table: [
          ["Tier", "Price", "Notes"],
          ["Pro", "price-49", ""],
        ],
      },
    ]);
    expect(s.groups).toEqual([
      {
        objectId: "slide_one_group",
        position: 3,
        group: [
          { objectId: "grouped_left", text: "grouped-left\n" },
          { objectId: "grouped_right", text: "grouped-right\n" },
        ],
      },
    ]);
    expect(s.notes).toBe("Say the price twice.");
    expect(s.images).toBe(0);
    expect(out.coverage).toEqual({
      complete: true,
      skipped: { tables: 0, groups: 0, images: 0, charts: 0, notes: 0, videos: 0, images_in_groups: 0, charts_in_groups: 0, videos_in_groups: 0 },
      truncated: false,
    });
  });

  it("an empty cell whose text is only its paragraph's newline reads as an empty string", async () => {
    const t = table("t_empty", [["a", "b"]]);
    (t.table.tableRows[0].tableCells[1] as Record<string, unknown>).text = runs("\n");
    serveDeck(deckOf([slide("s_one", [t])]));
    const out = body(await call("slides_get", { presentation_id: "deck-1" }));
    expect(out.slides[0].elements).toEqual([]);
    expect(out.slides[0].tables).toEqual([{ objectId: "t_empty", position: 1, table: [["a", ""]] }]);
  });

  it("a group inside a group, and a table inside a group, come back in place", async () => {
    serveDeck(
      deckOf([
        slide("s_one", [
          group("outer", [
            textBox("in_outer", "outer text\n"),
            group("inner", [textBox("in_inner", "inner text\n"), table("in_table", [["x"]])]),
          ]),
        ]),
      ])
    );
    const out = body(await call("slides_get", { presentation_id: "deck-1" }));
    expect(out.slides[0].elements).toEqual([]);
    expect(out.slides[0].groups).toEqual([
      {
        objectId: "outer",
        position: 1,
        group: [
          { objectId: "in_outer", text: "outer text\n" },
          { objectId: "inner", group: [{ objectId: "in_inner", text: "inner text\n" }, { objectId: "in_table", table: [["x"]] }] },
        ],
      },
    ]);
  });

  it("pictures are counted per slide, inside groups too; pictures, charts, and videos left out are counted where origin/main counted them, and inside groups under keys of their own", async () => {
    serveDeck(
      deckOf([
        slide("s_one", [image("img_a"), group("grp_a", [image("img_b"), textBox("txt_a", "kept\n"), chart("chr_a")]), video("vid_a")]),
        slide("s_two", [chart("chr_b")]),
      ])
    );
    const out = body(await call("slides_get", { presentation_id: "deck-1" }));
    expect(out.slides.map((s: any) => s.images)).toEqual([2, 0]);
    expect(out.slides[0].elements).toEqual([]);
    expect(out.slides[0].groups).toEqual([{ objectId: "grp_a", position: 2, group: [{ objectId: "txt_a", text: "kept\n" }] }]);
    expect(out.coverage).toEqual({
      complete: false,
      skipped: { tables: 0, groups: 0, images: 1, charts: 1, notes: 0, videos: 1, images_in_groups: 1, charts_in_groups: 1, videos_in_groups: 0 },
      truncated: false,
    });
  });

  it("notes are the speaker notes shape's text, and empty when the shape has none or is missing", async () => {
    const noShape = slide("s_three", []);
    noShape.slideProperties.notesPage.pageElements = noShape.slideProperties.notesPage.pageElements.slice(0, 1);
    serveDeck(deckOf([slide("s_one", [], "Line one\nLine two\n"), slide("s_two", []), noShape]));
    const out = body(await call("slides_get", { presentation_id: "deck-1" }));
    expect(out.slides.map((s: any) => s.notes)).toEqual(["Line one\nLine two", "", ""]);
  });

  it("drive_read_file on a Slides file returns the same slides as slides_get", async () => {
    const deck = deckOf([s1Slide, slide("s_two", [image("img_x")], "two")]);
    serveDeck(deck);
    const viaSlides = body(await call("slides_get", { presentation_id: "deck-1" }));
    const viaDrive = body(await call("drive_read_file", { file_id: "deck-1" }));
    expect(viaDrive.content).toEqual(viaSlides.slides);
    expect(viaDrive.coverage).toEqual(viaSlides.coverage);
  });
});

describe("start_slide and end_slide read a range of slides", () => {
  const three = deckOf([
    slide("s_one", [textBox("t_one", "one\n")]),
    slide("s_two", [textBox("t_two", "two\n"), image("img_two")]),
    slide("s_three", [textBox("t_three", "three\n"), table("tbl_three", [["c"]])]),
  ]);

  it("start_slide 2, end_slide 2 returns only slide 2, with n 2, and says the deck has more", async () => {
    serveDeck(three);
    const out = body(await call("slides_get", { presentation_id: "deck-1", start_slide: 2, end_slide: 2 }));
    expect(out.slides).toHaveLength(1);
    expect(out.slides[0].n).toBe(2);
    expect(out.slides[0].objectId).toBe("s_two");
    expect(out.coverage).toEqual({
      complete: false,
      slides: { total: 3, start_slide: 2, end_slide: 2 },
      skipped: { tables: 0, groups: 0, images: 1, charts: 0, notes: 0, videos: 0, images_in_groups: 0, charts_in_groups: 0, videos_in_groups: 0 },
      truncated: false,
    });
  });

  it("start_slide alone reads to the end; an end_slide past the end reads to the end", async () => {
    serveDeck(three);
    const a = body(await call("slides_get", { presentation_id: "deck-1", start_slide: 2 }));
    const b = body(await call("slides_get", { presentation_id: "deck-1", end_slide: 9 }));
    expect(a.slides.map((s: any) => s.n)).toEqual([2, 3]);
    expect(a.coverage.slides).toEqual({ total: 3, start_slide: 2, end_slide: 3 });
    expect(b.slides.map((s: any) => s.n)).toEqual([1, 2, 3]);
  });

  it.each([
    [{ start_slide: 4 }, /has 3 slides/],
    [{ start_slide: 3, end_slide: 2 }, /start_slide \(3\) is after end_slide \(2\)/],
    [{ start_slide: 0 }, /start_slide is a slide number, 1 or more/],
    [{ end_slide: 1.5 }, /end_slide is a slide number, 1 or more/],
  ])("%j is refused in words", async (args, words) => {
    serveDeck(three);
    const res = await call("slides_get", { presentation_id: "deck-1", ...args });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(words);
  });

  it("drive_read_file takes start_slide and end_slide for a Slides file", async () => {
    serveDeck(three);
    const out = body(await call("drive_read_file", { file_id: "deck-1", start_slide: 3, end_slide: 3 }));
    expect(out.content.map((s: any) => s.n)).toEqual([3]);
    expect(out.coverage.slides).toEqual({ total: 3, start_slide: 3, end_slide: 3 });
  });

  it("drive_read_file refuses start_slide for a Doc, and tab for a deck", async () => {
    serveDeck({}, GOOGLE_DOC);
    const onDoc = await call("drive_read_file", { file_id: "doc-1", start_slide: 2 });
    expect(onDoc.isError).toBe(true);
    expect(onDoc.content[0].text).toMatch(/start_slide and end_slide apply to a Google Slides or PowerPoint file/);
    vi.restoreAllMocks();
    serveDeck(three);
    const onDeck = await call("drive_read_file", { file_id: "deck-1", tab: "x" });
    expect(onDeck.isError).toBe(true);
    expect(onDeck.content[0].text).toMatch(/tab and start_index apply to a Google Doc or Word file/);
  });

  it("drive_read_file on a .pptx passes the range to the converted copy, and a refused range is the caller's", async () => {
    const sent = google(({ url, method }) => {
      if (url.hostname === "slides.googleapis.com") return json(three);
      if (method === "POST" && url.pathname.endsWith("/copy")) return json({ id: "copy-1", mimeType: GOOGLE_SLIDES });
      if (method === "DELETE") return new Response(null, { status: 204 });
      return json({ name: "Deck.pptx", mimeType: PPTX });
    });
    const ok = body(await call("drive_read_file", { file_id: "pptx-1", start_slide: 2, end_slide: 2 }));
    expect(ok.content.map((s: any) => s.n)).toEqual([2]);
    expect(sent.some((r) => r.url.hostname === "slides.googleapis.com" && decodeURIComponent(r.url.pathname).endsWith("/presentations/copy-1"))).toBe(true);
    const refused = await call("drive_read_file", { file_id: "pptx-1", start_slide: 9 });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toMatch(/has 3 slides/);
    expect(refused.content[0].text).not.toMatch(/could not convert/);
  });
});

/* ---------- the size cap ---------- */

/** origin/main's answers for a deck, as an oracle, without the coverage
 * block (the part its cap checked): slides_get wrote its outline pretty,
 * drive_read_file compact. Used to size fixtures against the old cap. */
function oldAnswerLength(deck: { presentationId: string; title: string; slides: any[] }): number {
  return JSON.stringify(oldOutline(deck), null, 2).length;
}
function mainDriveLength(deck: { presentationId: string; title: string; slides: any[] }): number {
  return JSON.stringify({ fileId: "deck-1", name: "Deck", mimeType: GOOGLE_SLIDES, content: oldOutline(deck).slides }).length;
}
function oldOutline(deck: { presentationId: string; title: string; slides: any[] }) {
  return {
    presentationId: deck.presentationId,
    title: deck.title,
    slides: deck.slides.map((s) => {
      const elements = (s.pageElements ?? [])
        .filter((el: any) => el.shape?.placeholder || el.shape?.text?.textElements?.length)
        .map((el: any) => {
          const text = (el.shape?.text?.textElements ?? []).map((te: any) => te.textRun?.content ?? "").join("");
          const r: Record<string, unknown> = { objectId: el.objectId };
          if (el.shape?.placeholder?.type) r.placeholderType = el.shape.placeholder.type;
          if (text) r.text = text;
          return r;
        });
      const placeholder_map: Record<string, string> = {};
      for (const e of elements) if (e.placeholderType) placeholder_map[e.placeholderType as string] = e.objectId as string;
      return { objectId: s.objectId, placeholder_map, elements };
    }),
  };
}

/** Every old element of the deck (objectId and text), as the old answer
 * carried them. */
const oldElements = (deck: { slides: any[] }) =>
  deck.slides.flatMap((s) =>
    (s.pageElements ?? []).filter((el: any) => el.shape?.text).map((el: any) => ({ objectId: el.objectId, text: el.shape.text.textElements.map((t: any) => t.textRun?.content ?? "").join("") }))
  );
const returnedElements = (out: Record<string, any>, key: "slides" | "content" = "slides") =>
  out[key].flatMap((s: any) => s.elements.filter((e: any) => "text" in e).map((e: any) => ({ objectId: e.objectId, text: e.text })));

/** The part of an answer the size cap sees: the data, without its coverage
 * block, which coveredResponse attaches outside the cap. */
const dataLength = (text: string) => JSON.stringify({ ...JSON.parse(text), coverage: undefined }).length;

describe("a deck past the 900 KB cap", () => {
  it("whose old answer fitted: the first answer carries every old element whole, then as much new content as fits, with next", async () => {
    // 45 slides, each a title of about 19,000 characters and a table of
    // about 1,200; the old answer (no tables) is sized to end just under the
    // cap, and the tables push the full answer over it.
    const slides = Array.from({ length: 45 }, (_, i) =>
      slide(`slide_${i + 1}`, [textBox(`title_${i + 1}`, `${"t".repeat(19_000)}\n`, "TITLE"), table(`table_${i + 1}`, [["c".repeat(600), "d".repeat(600)]])], "notes")
    );
    const deck = deckOf(slides);
    // origin/main cut an answer when its outline passed the cap (the
    // coverage block was added after the check).
    const pad = MAX_RESPONSE_SIZE - 100 - oldAnswerLength(deck);
    const last = (deck.slides[44] as { pageElements: unknown[] }).pageElements[0] as { shape: { text?: unknown } };
    last.shape.text = runs(`${"t".repeat(19_000 + pad)}\n`);
    const old = oldAnswerLength(deck);
    expect(old).toBeLessThan(MAX_RESPONSE_SIZE);
    expect(old).toBeGreaterThan(MAX_RESPONSE_SIZE - 200);

    serveDeck(deck);
    const res = await call("slides_get", { presentation_id: "deck-1" });
    expect(res.content).toHaveLength(1);
    const text = res.content[0].text;
    const out = JSON.parse(text);
    // The data, the part the cap sees, is held to it.
    expect(dataLength(text)).toBeLessThanOrEqual(MAX_RESPONSE_SIZE);

    // Old content first: every slide, every old element, whole.
    expect(out.slides.map((s: any) => s.objectId)).toEqual(Array.from({ length: 45 }, (_, i) => `slide_${i + 1}`));
    expect(returnedElements(out)).toEqual(oldElements(deck));

    // Then the new content, slide by slide, while it fits.
    const full = out.slides.filter((s: any) => "notes" in s);
    const k = full.length;
    expect(k).toBeGreaterThan(0);
    expect(k).toBeLessThan(45);
    for (const s of out.slides.slice(0, k)) expect(s.tables).toHaveLength(1);
    // A slide in old form is origin/main's slide exactly: no n, notes,
    // images, tables, or groups.
    for (const s of out.slides.slice(k)) expect(Object.keys(s)).toEqual(["objectId", "placeholder_map", "elements"]);
    expect(out.coverage).toEqual({
      complete: false,
      slides: { total: 45, start_slide: 1, end_slide: 45, outline_only: { start_slide: k + 1, end_slide: 45 } },
      skipped: { tables: 45 - k, groups: 0, images: 0, charts: 0, notes: 45 - k, videos: 0, images_in_groups: 0, charts_in_groups: 0, videos_in_groups: 0 },
      next: { start_slide: k + 1 },
      // Every slide's old content came back; only new content waits for
      // the next call, so the answer is not truncated.
      truncated: false,
    });

    // No reserve larger than the real envelope: the next slide's new
    // content would not have fitted.
    const nextExtra = JSON.stringify({ objectId: "table_x", table: [["c".repeat(600), "d".repeat(600)]] }).length;
    expect(dataLength(text) + nextExtra).toBeGreaterThan(MAX_RESPONSE_SIZE);

    // The call next names returns those slides in full.
    const more = body(await call("slides_get", { presentation_id: "deck-1", ...out.coverage.next }));
    expect(more.slides[0].n).toBe(k + 1);
    expect(more.slides[0].notes).toBe("notes");
    expect(more.slides[0].tables).toHaveLength(1);
  });

  it("whose old answer did not fit: it stops after a whole slide, and pages joined by next have every slide once, with no gap", async () => {
    const slides = Array.from({ length: 40 }, (_, i) =>
      slide(`slide_${i + 1}`, [textBox(`body_${i + 1}`, `${String(i + 1)}:${"x".repeat(60_000)}\n`, "BODY")], `n${i + 1}`)
    );
    const deck = deckOf(slides);
    serveDeck(deck);
    const seen: number[] = [];
    let args: Record<string, unknown> = {};
    for (let page = 0; page < 10; page++) {
      const res = await call("slides_get", { presentation_id: "deck-1", ...args });
      expect(res.content).toHaveLength(1);
      expect(dataLength(res.content[0].text)).toBeLessThanOrEqual(MAX_RESPONSE_SIZE);
      const out = JSON.parse(res.content[0].text);
      for (const s of out.slides) {
        expect(s.notes).toBe(`n${s.n}`);
        seen.push(s.n);
      }
      if (!out.coverage.next) {
        expect(out.coverage.truncated).toBe(false);
        break;
      }
      expect(out.coverage.truncated).toBe(true);
      expect(out.coverage.complete).toBe(false);
      expect(out.coverage.next).toEqual({ start_slide: out.slides.at(-1).n + 1 });
      args = out.coverage.next;
    }
    expect(seen).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
  });

  it("drive_read_file on a deck whose compact answer on origin/main was within 100 characters of the cap returns every slide's old content in its first answer", async () => {
    // 50 slides: origin/main wrote drive_read_file compact, so there is no
    // indentation to save; anything added to a slide's old form would push
    // the last slides out.
    const make = (pad: number) =>
      deckOf(Array.from({ length: 50 }, (_, i) => slide(`slide_${i + 1}`, [textBox(`body_${i + 1}`, `${"x".repeat(17_900 + (i === 49 ? pad : 0))}\n`, "BODY")], "notes")));
    const deck = make(MAX_RESPONSE_SIZE - 60 - mainDriveLength(make(0)));
    const main = mainDriveLength(deck);
    expect(main).toBeLessThanOrEqual(MAX_RESPONSE_SIZE);
    expect(main).toBeGreaterThan(MAX_RESPONSE_SIZE - 100);

    serveDeck(deck);
    const res = await call("drive_read_file", { file_id: "deck-1" });
    expect(res.content).toHaveLength(1);
    expect(dataLength(res.content[0].text)).toBeLessThanOrEqual(MAX_RESPONSE_SIZE);
    const out = JSON.parse(res.content[0].text);
    expect(out.content).toHaveLength(50);
    expect(returnedElements(out, "content")).toEqual(oldElements(deck));
    expect(out.coverage.truncated).toBe(false);
    // The new content that did not fit waits for next, named.
    const k = out.content.filter((s: any) => "notes" in s).length;
    expect(out.coverage.slides.outline_only).toEqual({ start_slide: k + 1, end_slide: 50 });
    expect(out.coverage.next).toEqual({ start_slide: k + 1 });
  });

  it("a deck whose old answer's data was within 100 characters of the cap comes back whole, as it did before", async () => {
    // Two slides, one a single long text box: little indentation, so the
    // compact answer with its new keys lands close to the old pretty one.
    const make = (pad: number) =>
      deckOf([
        slide("slide_1", [textBox("t_1", "one\n", "TITLE")]),
        slide("slide_2", [textBox("t_2", `${"x".repeat(800_000 + pad)}\n`, "BODY")]),
      ]);
    const deck = make(MAX_RESPONSE_SIZE - 30 - oldAnswerLength(make(0)));
    const old = oldAnswerLength(deck);
    expect(old).toBeLessThanOrEqual(MAX_RESPONSE_SIZE);
    expect(old).toBeGreaterThan(MAX_RESPONSE_SIZE - 100);

    serveDeck(deck);
    const res = await call("slides_get", { presentation_id: "deck-1" });
    expect(res.content).toHaveLength(1);
    expect(dataLength(res.content[0].text)).toBeLessThanOrEqual(MAX_RESPONSE_SIZE);
    const out = JSON.parse(res.content[0].text);
    expect(out.slides.map((s: any) => [s.n, "notes" in s])).toEqual([
      [1, true],
      [2, true],
    ]);
    expect(returnedElements(out)).toEqual(oldElements(deck));
    expect(out.coverage).toEqual({
      complete: true,
      skipped: { tables: 0, groups: 0, images: 0, charts: 0, notes: 0, videos: 0, images_in_groups: 0, charts_in_groups: 0, videos_in_groups: 0 },
      truncated: false,
    });
  });

  it("the answer's data is never over 900,000, on either side of the cap, read the old way or by range", async () => {
    const make = (pad: number) =>
      deckOf(Array.from({ length: 15 }, (_, i) => slide(`slide_${i + 1}`, [textBox(`body_${i + 1}`, `${"x".repeat(59_000 + (i === 14 ? pad : 0))}\n`, "BODY")])));
    // Measure the full answer's data at no pad, then pad the last slide so it
    // lands 40 characters under the cap, and 40 over.
    serveDeck(make(0));
    const unpadded = dataLength((await call("slides_get", { presentation_id: "deck-1" })).content[0].text);
    vi.restoreAllMocks();

    for (const over of [-40, 40]) {
      const deck = make(MAX_RESPONSE_SIZE + over - unpadded);
      serveDeck(deck);
      for (const args of [{}, { start_slide: 1 }]) {
        const res = await call("slides_get", { presentation_id: "deck-1", ...args });
        expect(res.content).toHaveLength(1);
        const size = dataLength(res.content[0].text);
        expect(size, `${over} ${JSON.stringify(args)}`).toBeLessThanOrEqual(MAX_RESPONSE_SIZE);
        const out = JSON.parse(res.content[0].text);
        if (over < 0) {
          // Under the cap: whole, nothing held back.
          expect(out.slides).toHaveLength(15);
          expect(out.coverage.next).toBeUndefined();
        } else {
          expect(out.coverage.next).toBeDefined();
          // The old way, every slide's old content still came back.
          if (!("start_slide" in args)) {
            expect(returnedElements(out)).toEqual(oldElements(deck));
            expect(out.coverage.truncated).toBe(false);
          }
        }
      }
      vi.restoreAllMocks();
    }
  });

  it("a slide whose full form passes the cap alone comes in old form, named, and following next ends without repeating a call", async () => {
    const huge = table("huge_table", [["z".repeat(475_000), "z".repeat(475_000)]]);
    const deck = deckOf([
      slide("slide_1", [textBox("t_1", "one\n", "TITLE")], "n1"),
      slide("slide_2", [textBox("t_2", "two\n", "TITLE"), huge], "n2"),
      slide("slide_3", [textBox("t_3", "three\n", "TITLE")], "n3"),
    ]);
    serveDeck(deck);
    const calls: string[] = [];
    const answers: Array<Record<string, any>> = [];
    let args: Record<string, unknown> = {};
    for (let page = 0; page < 6; page++) {
      const key = JSON.stringify(args);
      expect(calls, `next repeated ${key}`).not.toContain(key);
      calls.push(key);
      const res = await call("slides_get", { presentation_id: "deck-1", ...args });
      expect(res.content).toHaveLength(1);
      expect(dataLength(res.content[0].text)).toBeLessThanOrEqual(MAX_RESPONSE_SIZE);
      const out = JSON.parse(res.content[0].text);
      answers.push(out);
      if (!out.coverage.next) break;
      expect(out.coverage.next).not.toEqual(args);
      args = out.coverage.next;
    }
    const last = answers.at(-1)!;
    expect(last.coverage.next).toBeUndefined();
    // Slide 2 came in old form, said why, and is not complete.
    const named = answers.find((a) => a.coverage.full_form_too_large);
    expect(named?.coverage.full_form_too_large).toEqual({ start_slide: 2 });
    expect(named?.coverage.complete).toBe(false);
    const two = named!.slides.find((s: any) => s.objectId === "slide_2");
    expect(two.elements).toEqual([{ objectId: "t_2", placeholderType: "TITLE", text: "two\n" }]);
    // Every other slide came back in full somewhere.
    const fullSeen = answers.flatMap((a) => a.slides.filter((s: any) => "notes" in s).map((s: any) => s.n));
    expect(fullSeen).toContain(1);
    expect(fullSeen).toContain(3);
  });

  it("a stop inside a range keeps the range's end in next", async () => {
    const slides = Array.from({ length: 30 }, (_, i) => slide(`slide_${i + 1}`, [textBox(`b_${i + 1}`, `${"y".repeat(100_000)}\n`)]));
    serveDeck(deckOf(slides));
    const out = body(await call("slides_get", { presentation_id: "deck-1", start_slide: 3, end_slide: 20 }));
    expect(out.slides[0].n).toBe(3);
    expect(out.coverage.next).toEqual({ start_slide: out.slides.at(-1).n + 1, end_slide: 20 });
  });
});
