import type { GwsClient } from "../gws-client.js";
import { CREATE, MUTATE, READ, ToolDef } from "./annotations.js";
import { jsonResponse } from "./response.js";
import { trashDriveFileResponse } from "./drive-ops.js";
import { coveredResponse } from "./coverage.js";
import { readDocument, type AnswerShape } from "../readers/document.js";

export const docsTools: ToolDef[] = [
  {
    name: "docs_get",
    description:
      'Reads a Google Doc in one of three modes. "text" (the default) returns the text of one tab, the top tab unless tab names another: ' +
      "its paragraphs, each table in place as rows written | a | b | with empty cells kept, each link's target beside its text as text (url), " +
      "an inline image as [image:id], a footnote reference as [^n], and after the body its headers, footers, and footnotes, each under a line such as === Header ===. " +
      "A table of contents is not returned. tab takes a tab's title or id; \"all\" returns every tab as tabs, a list of title, id, and text. " +
      "A coverage block counts what was left out (other tabs by name, tables, tables of contents, links, headers, footers, footnotes, and the part of the tab outside a range), " +
      "says whether the answer was cut at the size limit, and has complete, which is true when nothing was left out. " +
      "One tab is returned whole up to the size limit of about 900,000 characters; tab \"all\" returns up to 100,000 characters. " +
      "A read that stops there ends at a paragraph or a whole table row, and coverage.next holds the arguments of the call that continues it (tab, and start_index within that tab). " +
      '"index" returns the top tab\'s paragraphs as runs with startIndex and endIndex, the positions docs_batch_update takes. ' +
      '"full" returns the API\'s whole response for the top tab, styles included. Index and full modes carry no coverage block and take no tab. ' +
      'start_index and end_index read part of a tab, in the character positions mode "index" reports; ' +
      "a ranged answer also reports totalEndIndex, clipped, and nextStartIndex when more content follows; when coverage.next is absent from a ranged answer, nextStartIndex is the start_index of the part that follows. " +
      "A part whose fuller text is over the size limit by itself is returned as its plain text and named in coverage.full_form_too_large by start_index and end_index.",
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
        tab: {
          type: "string",
          description:
            'Text mode only. The tab to read, by its title or its tab id (such as t.0); \"all\" reads every tab, returned as tabs. Without it the top tab is read. ' +
            "start_index and end_index are positions within the tab read, so they are refused with \"all\". Tabs nested under another tab are found by their own title or id.",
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
      "Moves a Google Doc to the Trash in Google Drive. Takes the document ID. The document stays in the Trash, where its owner can restore it for 30 days before Drive deletes it for good. " +
      "People the document is shared with can still open it until it is deleted for good. " +
      "The ID is not checked to be a document's: any Drive file or folder it names is moved to the Trash the same way, a folder with what is inside it. Returns a line confirming the move.",
    inputSchema: {
      type: "object",
      properties: {
        document_id: {
          type: "string",
          description: "The ID of the document to move to the Trash",
        },
      },
      required: ["document_id"],
    },
    annotations: MUTATE("Move document to Trash"),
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

/** docs_get's text-mode answer for one tab, in the key order it has always
 * had. The reader measures the size cap against this same shape. */
const docsGetAnswer: AnswerShape = (text, p) => ({
  documentId: p.documentId,
  title: p.title,
  text,
  ...(p.slice ?? {}),
  ...(p.inlineObjects !== undefined ? { inlineObjects: p.inlineObjects } : {}),
});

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
        // GWS step 2: the document reader, shared with drive_read_file,
        // answered as compact JSON.
        const read = await readDocument(client, args.document_id, {
          tool: "docs_get",
          tab: args.tab as string | undefined,
          start,
          end,
          inlineObjects: true,
          shape: docsGetAnswer,
        });
        const data = read.tabs
          ? { documentId: read.documentId, title: read.title, tabs: read.tabs }
          : docsGetAnswer(read.text ?? "", read);
        return coveredResponse(data, read.coverage, "compact");
      }
      if (args.tab !== undefined) {
        throw new Error(`docs_get: tab reads a tab in mode "text"; modes "index" and "full" read the top tab.`);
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
      return trashDriveFileResponse(client, args.document_id, "Document");

    default:
      throw new Error(`Unknown Docs tool: ${toolName}`);
  }
}
