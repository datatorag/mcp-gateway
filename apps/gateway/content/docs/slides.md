---
title: "Slides"
searchTitle: "Google Slides MCP Server: Read and Edit Decks | DataToRAG"
description: "Let your agent read, create, batch update, and delete Google Slides presentations through the DataToRAG MCP server for Google Workspace."
order: 6
section: "connectors"
connector: "google-workspace"
faqs:
  - q: Can DataToRAG add text to a slide that already exists?
    a: >-
      Yes. The Slides batch update tool inserts or replaces text, adds slides and
      deletes objects, in the Google Slides batchUpdate format, applied in order
      in one call. Reading the deck first returns the slide object IDs to target.
  - q: How does it know where to put text on a deck it just created?
    a: >-
      From the placeholder map. Creating a presentation returns its ID plus a
      placeholder map per slide, pairing TITLE, BODY and SUBTITLE with their
      object IDs, so the first text insertion needs no lookup.
  - q: Will reading a large presentation use up my context window?
    a: >-
      Less than you would expect. The Slides read tool returns slide object IDs,
      text, tables, and speaker notes, stripped of layout and styling data, in
      compact JSON. For a long deck, start_slide and end_slide read a range of
      slides.
  - q: Can Slides tools target a specific Google account?
    a: >-
      Yes. Every tool on this page takes an optional account argument naming the
      connected Google account to act on, and omitting it uses the default
      account. With a personal and a work account connected, your agent can
      read from one and write to the other in the same turn.
---

DataToRAG is an MCP server whose Google Slides tools let an agent read presentation content, create new decks, and apply batch updates to slides.

![A slides_batch_update call inserting text into an existing slide's body placeholder, with the revision id it returned](/docs/slides-batch-update.png)

## Google Slides tools

| Tool | Description |
|------|-------------|
| `slides_get` | Read a presentation's content: per slide, its `objectId`, placeholder types (TITLE/BODY/SUBTITLE) and text, its tables as rows of cell text, the shapes inside its groups, its speaker notes, its number `n`, and how many pictures it has, stripped of layout and styling data. Feed the returned `objectId`s to `slides_batch_update`. `start_slide` and `end_slide` read a range of slides. A `coverage` field counts what was left out (pictures, charts, and videos) |
| `slides_create` | Create a presentation. Returns the `presentationId` and a `placeholder_map` per slide, mapping TITLE/BODY/SUBTITLE to their `objectId`s, so the first `insertText` needs no lookup |
| `slides_batch_update` | Insert or replace text, add slides, delete objects and other edits, in the Google Slides API `batchUpdate` format. One call, applied in order |
| `slides_delete` | Move a presentation to the Trash, where its owner can restore it for 30 days before Drive deletes it for good. People the presentation is shared with can still open it until it is deleted for good. The ID is not checked to be a presentation's: any Drive file or folder it names goes to the Trash the same way, a folder with what is inside it |

## What a Slides read returns

`slides_get`, and `drive_read_file` on a deck or a PowerPoint file, return each slide with:

- `objectId`, `placeholder_map`, and `elements`, exactly as before: each placeholder or text shape with its `objectId`, placeholder type, and text, and no table or group;
- `tables`, each as `{"objectId": ..., "position": 2, "table": [["Tier", "Price"], ["Pro", ""]]}`, its rows in order with empty cells kept, and `groups`, each as `{"objectId": ..., "position": 4, "group": [...]}`, holding the shapes inside it written as `elements` are; `position` is the item's place among the slide's page elements, counting from 1;
- `n`, the slide's number in the deck, counting from 1;
- `notes`, the text of its speaker notes, or `""` when there are none;
- `images`, how many pictures are on the slide. The pictures themselves are not returned.

`start_slide` and `end_slide` read a range of slides; both count from 1 and both ends are
included. A read without them returns the whole deck, up to the size limit of about 900,000
characters. A deck past the limit returns every slide's text first, then the rest of each slide
in order while it fits, and stops after a whole slide; `coverage.next` holds the `start_slide`
of the call that continues it. A slide that came with its text only is named in
`coverage.slides.outline_only`, and the calls that continue from `coverage.next` return it again
in full. A slide too large to return in full even on its own comes with its text, named in
`coverage.full_form_too_large`. `truncated` is true only when a slide's text was left out.

The `coverage` field says what the read left out: linked Sheets charts, videos, and pictures on the
slide are counted in `skipped` as before (a group counted once, with what is inside it), and those
inside a group that is returned are counted in `images_in_groups`, `charts_in_groups`, and
`videos_in_groups`; `slides` names the slides read when they are not the whole deck, and
`complete` is true only when nothing was left out, so a deck with a video reports `complete: false`.

## Scopes the Google Slides tools need

- `https://www.googleapis.com/auth/presentations`
- `https://www.googleapis.com/auth/drive` (for delete, which is a Drive operation)

## Using Google Slides on more than one account

Every tool on this page takes an optional `account` argument: the email address
of the connected Google account to act on. Omit it and the default account is
used. Connect a personal and a work account and your agent can read from
one and write to the other in the same turn, without you switching profiles.

## Example prompts for Google Slides

- "Read my Q2 sales deck and summarize the key points from each slide"
- "Create a new presentation called 'Team Update' with a title slide"
- "Find the latest investor deck in Drive and update the revenue numbers on slide 3"
- "Add a new slide at the end of the product roadmap deck with this quarter's milestones"
