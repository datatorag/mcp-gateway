import type { GwsClient } from "../gws-client.js";
import { CREATE, MUTATE, READ, ToolDef } from "./annotations.js";
import { jsonResponse } from "./response.js";
import { trashDriveFileResponse } from "./drive-ops.js";
import { coveredResponse } from "./coverage.js";
import { outlineSlide, readDeck, type Slide } from "../readers/deck.js";

export const slidesTools: ToolDef[] = [
  {
    name: "slides_get",
    description:
      "Reads a Google Slides presentation. Returns its ID and title and, per slide, the slide's objectId, a placeholder_map from placeholder type (TITLE, BODY, SUBTITLE) to objectId, " +
      "and elements: each placeholder or text shape with its objectId, placeholder type, and text, without layout or styling. These are the objectIds slides_batch_update takes; elements holds no table or group. " +
      "Each slide also has n, its number in the deck counting from 1; notes, the text of its speaker notes (\"\" when there are none); images, the number of pictures on it; " +
      "tables, each with its objectId, its position among the slide's page elements counting from 1, and table, its rows of cell text in order with an empty cell as \"\"; " +
      "and groups, each with its objectId, position, and group, the elements inside it written as elements are. " +
      "The pictures themselves, linked Sheets charts, and videos are not returned. start_slide and end_slide read a range of slides. " +
      "A deck past the size limit returns every slide's objectId, placeholder_map, and elements, then the rest of each slide in order while it fits, and stops after a whole slide; coverage.next holds the start_slide of the call that continues it. " +
      "A slide named in coverage.slides.outline_only came with objectId, placeholder_map, and elements and nothing else, and the calls that continue from coverage.next return it again in full. " +
      "A slide whose full form alone passes the size limit comes with those three keys, named in coverage.full_form_too_large. " +
      "A coverage block counts what was left out (tables, groups, top-level images, charts, and videos, a group counted once with what is inside it; the same kinds inside a returned group as images_in_groups, charts_in_groups, and videos_in_groups; " +
      "and notes, as the number of slides whose notes hold text), names the slides read when they are not the whole deck, says in truncated whether the answer stopped short of a slide's placeholder and text elements, " +
      "and has complete, which is true when nothing was left out.",
    inputSchema: {
      type: "object",
      properties: {
        presentation_id: {
          type: "string",
          description: "The Google Slides presentation ID (from the URL)",
        },
        start_slide: {
          type: "integer",
          description: "The number of the slide the read starts at, counting from 1, as n reports it and as coverage.next gives it. Without it the read starts at slide 1.",
        },
        end_slide: {
          type: "integer",
          description: "The number of the last slide to read, inclusive. Without it, or past the last slide, the read goes to the end of the deck.",
        },
      },
      required: ["presentation_id"],
    },
    annotations: READ("Read presentation"),
  },
  {
    name: "slides_create",
    description:
      "Create a new Google Slides presentation. Returns the presentationId and a placeholder_map for each slide mapping placeholder types (TITLE, BODY, SUBTITLE) to their objectIds — use these with slides_batch_update insertText.",
    inputSchema: {
      type: "object",
      properties: {
        title: {
          type: "string",
          description: "Title for the new presentation",
        },
      },
      required: ["title"],
    },
    annotations: CREATE("Create presentation"),
  },
  {
    name: "slides_batch_update",
    description:
      "Apply batch updates to a Google Slides presentation. Supports inserting text, replacing text, creating slides, deleting objects, and other modifications. Uses the Google Slides API batchUpdate format.",
    inputSchema: {
      type: "object",
      properties: {
        presentation_id: {
          type: "string",
          description: "The presentation ID",
        },
        requests: {
          type: "array",
          description:
            "Array of update request objects. Examples: createSlide ({ createSlide: { slideLayoutReference: { predefinedLayout: \"TITLE_AND_BODY\" } } }), insertText ({ insertText: { objectId: \"slideId\", text: \"Hello\", insertionIndex: 0 } }), replaceAllText ({ replaceAllText: { containsText: { text: \"old\" }, replaceText: \"new\" } }), deleteObject ({ deleteObject: { objectId: \"elementId\" } })",
          items: { type: "object" },
        },
      },
      required: ["presentation_id", "requests"],
    },
    annotations: MUTATE("Edit presentation"),
  },
  {
    name: "slides_delete",
    description:
      "Moves a Google Slides presentation to the Trash in Google Drive. Takes the presentation ID. The presentation stays in the Trash, where its owner can restore it for 30 days before Drive deletes it for good. " +
      "People the presentation is shared with can still open it until it is deleted for good. " +
      "The ID is not checked to be a presentation's: any Drive file or folder it names is moved to the Trash the same way, a folder with what is inside it. Returns a line confirming the move.",
    inputSchema: {
      type: "object",
      properties: {
        presentation_id: {
          type: "string",
          description: "The ID of the presentation to move to the Trash",
        },
      },
      required: ["presentation_id"],
    },
    annotations: MUTATE("Move presentation to Trash"),
  },
];

/** The outline slides_create answers with: the same slide outline a read
 * starts from (readers/deck.ts), so the objectIds cannot drift. */
function trimPresentation(data: Record<string, unknown>) {
  return {
    presentationId: data.presentationId,
    title: data.title,
    slides: ((data.slides as Slide[]) || []).map(outlineSlide),
  };
}

export async function handleSlides(
  client: GwsClient,
  toolName: string,
  args: Record<string, unknown>
) {
  switch (toolName) {
    case "slides_get": {
      // GWS step 2: the deck reader, in compact JSON.
      const read = await readDeck(
        client,
        args.presentation_id,
        { tool: toolName, start: args.start_slide, end: args.end_slide },
        (meta, slides) => ({ presentationId: meta.presentationId, title: meta.title, slides })
      );
      return coveredResponse(read.data, read.coverage, "compact");
    }

    case "slides_create": {
      const result = await client.api("slides", "presentations", "create", {
        jsonBody: { title: args.title },
      });
      return jsonResponse(trimPresentation(result.data as Record<string, unknown>));
    }

    case "slides_batch_update": {
      const result = await client.api(
        "slides",
        "presentations",
        "batchUpdate",
        {
          params: { presentationId: args.presentation_id },
          jsonBody: { requests: args.requests },
        }
      );
      return jsonResponse(result.data);
    }

    case "slides_delete":
      return trashDriveFileResponse(client, args.presentation_id, "Presentation");

    default:
      throw new Error(`Unknown Slides tool: ${toolName}`);
  }
}
