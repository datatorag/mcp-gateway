import type { GwsClient } from "../gws-client.js";
import { CREATE, MUTATE, READ, ToolDef } from "./annotations.js";
import { jsonResponse } from "./response.js";
import { deleteDriveFileResponse } from "./drive-ops.js";
import { coveredResponse, unavailable, type CoverageParts, type SkippedCounts } from "./coverage.js";

export const docsTools: ToolDef[] = [
  {
    name: "docs_get",
    description:
      'Reads a Google Doc in one of three modes. "text" (the default) returns the plain text of the top tab\'s paragraphs. ' +
      "Its tables, tables of contents, link targets (the link text is returned), headers, footers, footnotes, and other tabs are not returned; " +
      "a coverage block counts each of them, names the other tabs, says whether the answer was cut at the size limit, and has complete, which is true when nothing was left out. " +
      '"index" returns the same paragraphs as runs with startIndex and endIndex, the positions docs_batch_update takes. ' +
      '"full" returns the API\'s whole response for the top tab, styles included. Index and full modes carry no coverage block. ' +
      'start_index and end_index read part of a long document, in the character positions mode "index" reports; ' +
      "a ranged answer also reports totalEndIndex, clipped, and nextStartIndex when more content follows. Without a range the whole top tab is read.",
    inputSchema: {
      type: "object",
      properties: {
        document_id: {
          type: "string",
          description: "The Google Docs document ID (from the URL)",
        },
        mode: {
          type: "string",
          enum: ["text", "index", "full"],
          description:
            '"text" (default): plain text. "index": text with character positions for edits. "full": raw API response.',
        },
        start_index: {
          type: "number",
          description:
            'Returns content from this character position (inclusive), in the position space mode "index" reports and docs_batch_update takes; a document body starts at index 1. Without it the read starts at the beginning. Not valid with mode "full".',
        },
        end_index: {
          type: "number",
          description:
            "Return content up to this character index (exclusive), same index space as start_index. Omit to read to the end.",
        },
      },
      required: ["document_id"],
    },
    annotations: READ("Read document"),
  },
  {
    name: "docs_write",
    description:
      "Insert text at the beginning of a Google Doc. To append or edit at a specific position, use docs_get (mode 'index') then docs_batch_update.",
    inputSchema: {
      type: "object",
      properties: {
        document_id: {
          type: "string",
          description: "The Google Docs document ID",
        },
        text: {
          type: "string",
          description: "Text content to write to the document",
        },
        content: {
          type: "string",
          "x-alias-of": "text",
          description: "The same as text, under another name. Give text or content, not both. The answer names it under aliased.",
        },
      },
      required: ["document_id", "text"],
    },
    annotations: MUTATE("Insert text into document"),
  },
  {
    name: "docs_batch_update",
    description:
      "Apply batch updates to a Google Doc. Supports inserting text, replacing text, deleting content ranges, and other document modifications. Uses the Google Docs API batchUpdate format.",
    inputSchema: {
      type: "object",
      properties: {
        document_id: {
          type: "string",
          description: "The Google Docs document ID",
        },
        requests: {
          type: "array",
          description:
            'Array of Google Docs API request objects, applied in order. Common shapes, with the nesting exactly as the API requires: ' +
            'insertText { insertText: { location: { index: 1 }, text: "Hello" } }; ' +
            'replaceAllText { replaceAllText: { containsText: { text: "old", matchCase: true }, replaceText: "new" } } — note matchCase sits INSIDE containsText, never at the top level of replaceAllText; ' +
            'deleteContentRange { deleteContentRange: { range: { startIndex: 1, endIndex: 10 } } }; ' +
            'updateTextStyle { updateTextStyle: { range: { startIndex: 1, endIndex: 10 }, textStyle: { bold: true }, fields: "bold" } } — fields is required and names which textStyle properties to apply. ' +
            'Indices are the character positions docs_get mode "index" reports.',
          items: { type: "object" },
        },
      },
      required: ["document_id", "requests"],
    },
    annotations: MUTATE("Edit document"),
  },
  {
    name: "docs_create",
    description: "Create a new Google Doc.",
    inputSchema: {
      type: "object",
      properties: {
        title: {
          type: "string",
          description: "Title for the new document",
        },
      },
      required: ["title"],
    },
    annotations: CREATE("Create document"),
  },
  {
    name: "docs_delete",
    description:
      "Delete a Google Doc. This permanently removes the document from Drive.",
    inputSchema: {
      type: "object",
      properties: {
        document_id: {
          type: "string",
          description: "The document ID to delete",
        },
      },
      required: ["document_id"],
    },
    annotations: MUTATE("Delete document"),
  },
];

interface ParagraphElement {
  startIndex?: number;
  endIndex?: number;
  textRun?: { content?: string; textStyle?: { link?: Record<string, unknown> } };
  inlineObjectElement?: { inlineObjectId?: string };
}

interface DocElement {
  startIndex?: number;
  endIndex?: number;
  paragraph?: {
    elements?: ParagraphElement[];
  };
  table?: unknown;
  tableOfContents?: unknown;
}

interface DocRun {
  startIndex: number;
  endIndex: number;
  text?: string;
  inlineObjectId?: string;
}

/** Single traversal of the doc body shared by the "text" and "index" modes. */
function docRuns(data: Record<string, unknown>): DocRun[] {
  const body = data.body as { content?: DocElement[] } | undefined;
  const runs: DocRun[] = [];
  for (const el of body?.content || []) {
    for (const run of el.paragraph?.elements ?? []) {
      const base = {
        startIndex: run.startIndex ?? 0,
        endIndex: run.endIndex ?? 0,
      };
      if (run.textRun?.content) {
        runs.push({ ...base, text: run.textRun.content });
      } else if (run.inlineObjectElement?.inlineObjectId) {
        runs.push({
          ...base,
          inlineObjectId: run.inlineObjectElement.inlineObjectId,
        });
      }
    }
  }
  return runs;
}

function docResult(
  data: Record<string, unknown>,
  fields: Record<string, unknown>
): Record<string, unknown> {
  const result: Record<string, unknown> = {
    documentId: data.documentId,
    title: data.title,
    ...fields,
  };
  if (data.inlineObjects) result.inlineObjects = data.inlineObjects;
  return result;
}

function textOf(runs: DocRun[]): string {
  return runs.map((r) => r.text ?? `[image:${r.inlineObjectId}]`).join("");
}

function runsToText(data: Record<string, unknown>): string {
  return textOf(docRuns(data));
}

/** Clip runs to [start, end), keeping reported indices ABSOLUTE document
 * positions — the same ones mode "index" reports unclipped and the same ones
 * docs_batch_update consumes. A partially overlapped text run is trimmed and
 * its indices moved with the kept characters, so a caller can take the
 * numbers straight into a positional edit. */
function clipRuns(runs: DocRun[], start: number, end: number): DocRun[] {
  const out: DocRun[] = [];
  for (const run of runs) {
    if (run.endIndex <= start || run.startIndex >= end) continue;
    const from = Math.max(run.startIndex, start);
    const to = Math.min(run.endIndex, end);
    out.push(
      run.text !== undefined
        ? {
            startIndex: from,
            endIndex: to,
            text: run.text.slice(from - run.startIndex, to - run.startIndex),
          }
        : { startIndex: from, endIndex: to, inlineObjectId: run.inlineObjectId }
    );
  }
  return out;
}

/** Slice metadata: the document's total extent, whether content follows the
 * returned slice, and where a follow-up read continues. Without the total,
 * a complete short document and a clipped long one return indistinguishable
 * payloads — and those two situations need opposite next actions. */
function sliceMeta(runs: DocRun[], end: number | undefined) {
  const totalEndIndex = runs.length ? runs[runs.length - 1].endIndex : 0;
  const to = end === undefined ? totalEndIndex : Math.min(end, totalEndIndex);
  const clipped = to < totalEndIndex;
  return {
    to,
    fields: { totalEndIndex, clipped, ...(clipped ? { nextStartIndex: to } : {}) },
  };
}

function extractText(
  data: Record<string, unknown>,
  start?: number,
  end?: number
): Record<string, unknown> {
  const runs = docRuns(data);
  if (start === undefined && end === undefined) {
    return docResult(data, { text: textOf(runs) });
  }
  const { to, fields } = sliceMeta(runs, end);
  return docResult(data, {
    text: textOf(clipRuns(runs, start ?? 0, to)),
    ...fields,
  });
}

/** What text mode leaves out of the body it walks, counted from the same
 * response (GWS step 1, item 2): tables and tables of contents, which the
 * walk skips; link targets (`textStyle.link`; the link's text is returned),
 * a run of adjacent runs with one link counted once; and the headers,
 * footers, and footnotes, which are never read. With a range, only the body
 * elements and links in it are counted. */
export function docSkipped(data: Record<string, unknown>, start?: number, end?: number): SkippedCounts {
  const ranged = start !== undefined || end !== undefined;
  const inRange = (s?: number, e?: number) => !ranged || ((e ?? 0) > (start ?? 0) && (s ?? 0) < (end ?? Infinity));
  const body = data.body as { content?: DocElement[] } | undefined;
  let tables = 0;
  let toc = 0;
  let links = 0;
  for (const el of body?.content ?? []) {
    if (el.table && inRange(el.startIndex, el.endIndex)) tables++;
    if (el.tableOfContents && inRange(el.startIndex, el.endIndex)) toc++;
    let previous: string | undefined;
    for (const run of el.paragraph?.elements ?? []) {
      const link = run.textRun?.textStyle?.link;
      const key = link ? JSON.stringify(link) : undefined;
      if (key && key !== previous && inRange(run.startIndex, run.endIndex)) links++;
      previous = key;
    }
  }
  const count = (map: unknown) => (map && typeof map === "object" ? Object.keys(map).length : 0);
  return {
    tables,
    table_of_contents: toc,
    links,
    headers: count(data.headers),
    footers: count(data.footers),
    footnotes: count(data.footnotes),
  };
}

const TAB_PROPS = "tabProperties(tabId,title)";
/** The tab tree and nothing else: a mask naming `tabs` makes documents.get
 * answer with tabs (includeTabsContent is sent as well, to say so), and
 * naming only `tabProperties` and `childTabs` leaves out every tab's
 * `documentTab`, so no tab body is fetched. Docs nests tabs three deep;
 * the mask reaches four. */
export const DOC_TABS_FIELDS =
  `tabs(${TAB_PROPS},childTabs(${TAB_PROPS},childTabs(${TAB_PROPS},childTabs(${TAB_PROPS}))))`;

interface DocTab {
  tabProperties?: { title?: string };
  childTabs?: DocTab[];
}

/** Every tab's title, a parent before its children. */
function tabTitles(tabs: DocTab[] | undefined): string[] {
  return (tabs ?? []).flatMap((t) => [t.tabProperties?.title ?? "", ...tabTitles(t.childTabs)]);
}

/** The document's tabs against the first, which documents.get returns when
 * includeTabsContent is not set. One extra call, for tab properties only. A
 * failure of that call does not fail the read; the block says the tabs were
 * not counted. */
async function docTabs(client: GwsClient, documentId: unknown): Promise<CoverageParts> {
  try {
    const result = await client.api("docs", "documents", "get", {
      params: { documentId, includeTabsContent: true, fields: DOC_TABS_FIELDS },
    });
    const titles = tabTitles((result.data as { tabs?: DocTab[] } | undefined)?.tabs);
    return { tabs: { total: titles.length, returned: Math.min(1, titles.length), not_returned: titles.slice(1) } };
  } catch (err) {
    return { unavailable: unavailable("tab list", err) };
  }
}

/** The document read in text mode and what that read left out. The read and
 * the tab call go out together. */
async function readDocWithCoverage(client: GwsClient, documentId: unknown) {
  const [result, tabs] = await Promise.all([
    client.api("docs", "documents", "get", { params: { documentId } }),
    docTabs(client, documentId),
  ]);
  return { data: result.data as Record<string, unknown>, tabs };
}

/** Plain text of a document and its coverage parts, for callers that want
 * data rather than an MCP response envelope (drive_read_file). */
export async function readDocText(
  client: GwsClient,
  documentId: unknown
): Promise<{ text: string; coverage: CoverageParts }> {
  const { data, tabs } = await readDocWithCoverage(client, documentId);
  return { text: runsToText(data), coverage: { ...tabs, skipped: docSkipped(data) } };
}

function indexedContent(runs: DocRun[]) {
  return runs.map(({ startIndex, endIndex, text, inlineObjectId }) =>
    text !== undefined
      ? { startIndex, endIndex, text }
      : { startIndex, endIndex, inlineObjectId }
  );
}

function extractIndexed(
  data: Record<string, unknown>,
  start?: number,
  end?: number
): Record<string, unknown> {
  const runs = docRuns(data);
  if (start === undefined && end === undefined) {
    return docResult(data, { content: indexedContent(runs) });
  }
  const { to, fields } = sliceMeta(runs, end);
  return docResult(data, {
    content: indexedContent(clipRuns(runs, start ?? 0, to)),
    ...fields,
  });
}

export async function handleDocs(
  client: GwsClient,
  toolName: string,
  args: Record<string, unknown>
) {
  switch (toolName) {
    case "docs_get": {
      const mode = (args.mode as string) || "text";
      const start = args.start_index as number | undefined;
      const end = args.end_index as number | undefined;
      if (mode === "full" && (start !== undefined || end !== undefined)) {
        throw new Error(
          'docs_get: start_index/end_index cannot be combined with mode "full" — ' +
            'the raw API response has no meaningful slice. Use mode "text" or "index".'
        );
      }
      if (start !== undefined && end !== undefined && start >= end) {
        throw new Error(
          `docs_get: start_index (${start}) must be less than end_index (${end}).`
        );
      }
      if (mode === "text") {
        // GWS step 1, item 2: text mode says what it left out.
        const { data, tabs } = await readDocWithCoverage(client, args.document_id);
        return coveredResponse(extractText(data, start, end), { ...tabs, skipped: docSkipped(data, start, end) });
      }
      const result = await client.api("docs", "documents", "get", {
        params: { documentId: args.document_id },
      });
      const data = result.data as Record<string, unknown>;
      if (mode === "index") return jsonResponse(extractIndexed(data, start, end));
      return jsonResponse(data);
    }

    case "docs_write": {
      const result = await client.api("docs", "documents", "batchUpdate", {
        params: { documentId: args.document_id },
        jsonBody: {
          requests: [
            { insertText: { location: { index: 1 }, text: args.text } },
          ],
        },
      });
      return jsonResponse(result.data);
    }

    case "docs_create": {
      const result = await client.api("docs", "documents", "create", {
        jsonBody: { title: args.title },
      });
      const d = result.data as Record<string, unknown>;
      return jsonResponse({ documentId: d.documentId, title: d.title });
    }

    case "docs_batch_update": {
      const result = await client.api("docs", "documents", "batchUpdate", {
        params: { documentId: args.document_id },
        jsonBody: { requests: args.requests },
      });
      return jsonResponse(result.data);
    }

    case "docs_delete":
      return deleteDriveFileResponse(client, args.document_id, "Document");

    default:
      throw new Error(`Unknown Docs tool: ${toolName}`);
  }
}
