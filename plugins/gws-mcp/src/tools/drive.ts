import { errorMessage, TransientGwsError, type GwsClient } from "../gws-client.js";
import { MAX_RESPONSE_BYTES } from "../google-api/direct-transport.js";
import { GwsUnreachableError, ResponseTooLargeError, reworded } from "../google-api/errors.js";
import { readStreamCapped } from "../internal/file-bytes/shared.js";
import { ConnectorFaultError } from "../error-meta.js";
import { CREATE, MUTATE, READ, ToolDef } from "./annotations.js";
import { jsonResponse } from "./response.js";
import { coveredResponse, type CoverageParts } from "./coverage.js";
import { requireNonBlank } from "./validate.js";
import { GOOGLE_FOLDER, convertCopy, copyDriveFile, deleteTrashedDriveFile, makeTempCopy, removeTempCopy, trashDriveFile } from "./drive-ops.js";
import { GOOGLE_DOC, GOOGLE_SHEET, GOOGLE_SLIDES, googleTypeFor } from "./office-files.js";
import { DocumentArgumentError, readDocument, type AnswerShape } from "../readers/document.js";
import { DeckArgumentError, checkDeckArgs, readDeck, type DeckShape } from "../readers/deck.js";
import { WorkbookArgumentError, checkWorkbookArgs, readWorkbook, type WorkbookShape } from "../readers/workbook.js";

export const driveTools: ToolDef[] = [
  {
    name: "drive_create_folder",
    description: "Create a new folder in Google Drive.",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Name for the new folder",
        },
        parent_id: {
          type: "string",
          description: "Parent folder ID to create inside (optional, defaults to root)",
        },
      },
      required: ["name"],
    },
    annotations: CREATE("Create Drive folder"),
  },
  {
    name: "drive_search",
    description:
      "Searches the files in one account's Google Drive, shared drives it can reach included, with a Drive query. " +
      "Returns up to page_size files (default 20, at most 1000), each with its id, name, mimeType, modifiedTime, size (stored files only), and webViewLink. " +
      "truncated says whether Drive had more matches than were returned; when it did, more_results and results_note say so. " +
      "The account argument decides which connected Google account's Drive is searched, and the answer's account field names it. " +
      "With no account given, the default account is searched; when other Google accounts are connected, the answer says so in account_defaulted and account_note.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "Search query (Drive query syntax, e.g., \"name contains 'report'\" or \"mimeType='application/vnd.google-apps.spreadsheet'\")",
        },
        page_size: {
          type: "number",
          description: "Maximum number of results to return (default: 20)",
        },
      },
      required: ["query"],
    },
    annotations: READ("Search Drive files"),
  },
  {
    name: "drive_read_file",
    description:
      "Reads the text of one Google Drive file by its file ID. It reads Google Docs, Sheets, and Slides, the Office files it converts to them for the read (.docx, .xlsx, .pptx, .doc, .xls, .ppt), plain text, and CSV. " +
      "A Doc or Word file returns the text docs_get returns in text mode, from the same reader: one tab, the top tab unless tab names another, with each table in place as rows written | a | b |, " +
      "each link's target beside its text as text (url), and its headers, footers, and footnotes after the body under lines such as === Header ===; a table of contents is not returned. " +
      "tab \"all\" returns every tab as a list of title, id, and text in content, up to 100,000 characters. " +
      "A read that stops at the size limit or at that budget ends at a paragraph or a whole table row, and coverage.next holds the tab and start_index of the call that continues it. " +
      "A read from start_index runs to the end of the tab, so a ranged answer with no coverage.next reached the end. " +
      "A Sheet or Excel file returns one tab as rows of cell values in content, the leftmost visible tab unless tab names another by its title (a hidden tab included), with every row and column that holds data, each row as wide as the widest. " +
      "Called without tab, start_row, or max_rows, the read returns the cells in A1:Z1000 that it returned before, read as before, then the rest of the tab up to 100,000 characters more, read as one bounded range with a short timeout of its own; " +
      "rows that came with columns A to Z only are named in coverage.rows.narrow, the rows given past Z in coverage.also_returned, and coverage.next holds the tab and start_row of the call that returns them in full and goes on. " +
      "When the rest is slow or cannot be read, the answer is the one it gave before, with coverage.rest_unread saying why and coverage.next for the rest; " +
      "when A1:Z1000 alone passes the size limit, the answer is cut there as before, and coverage.next returns the tab in parts. " +
      "On such a call coverage.grid.returned and complete mean what they meant before (grid.returned is the A1:Z1000 range the read returned before); " +
      "coverage.also_returned names the range content holds past it, and coverage.whole_tab is true when every cell of the tab is in content. " +
      "Called with tab, start_row, or max_rows, it returns whole rows from start_row (1 when absent) up to 100,000 characters or max_rows rows, and coverage.next holds the call that continues; " +
      "it reads a bounded range of rows from start_row with a short timeout, not the whole tab, and a read that fails or times out is answered as an error that names the failure; " +
      "rows read past the answer and found blank are named in coverage.rows.blank, and coverage.next skips them to the next row not read, so following coverage.next to the end reaches every cell, and such a page's coverage.data_end names sheets_get_metadata with include_used, which reports where the data ends; coverage.rows.total is the last row holding data when the read knows it; " +
      "a row whose full form alone passes the size limit is named in coverage.full_form_too_large, and coverage.next moves past it. " +
      "coverage.tab_list names every tab with whether it is hidden and its grid's rows and columns, and only for the tab read, used, the range from A1 to its last row and column holding data; no other tab's cells are read. " +
      "A Slides or PowerPoint file returns the slides slides_get returns, from the same reader: each slide's objectId, placeholder_map, and elements as before (elements holds no table or group), " +
      "then n, its speaker notes, its number of pictures, and its tables and groups, each with its position among the slide's page elements; " +
      "start_slide and end_slide read a range of slides, and a deck past the size limit stops after a whole slide with coverage.next holding the start_slide of the call that continues it; " +
      "a slide named in coverage.slides.outline_only came with objectId, placeholder_map, and elements and nothing else, and the calls that continue from coverage.next return it again in full; " +
      "a slide whose full form alone passes the size limit comes with those three keys, named in coverage.full_form_too_large. " +
      "The answer carries a coverage block that says what this read left out: the tabs not returned (hidden ones marked), the tab's grid size against the range read, counts of what was skipped, " +
      "whether the answer was cut at the size limit, and complete, which is true when nothing was left out. " +
      "A PDF, markdown or other text type it does not read, a saved email, an image, or an Office file whose conversion failed is answered as an error that names the type; " +
      "file_download_link with a drive_file reference gives a link that downloads such a file as stored.",
    inputSchema: {
      type: "object",
      properties: {
        file_id: {
          type: "string",
          description: "The Google Drive file ID to read",
        },
        tab: {
          type: "string",
          description:
            'For a Google Doc or Word file: the tab to read, by its title or tab id; \"all\" reads every tab. Without it the top tab is read. For a Google Sheet or Excel file: the tab to read, by its title. Without it the leftmost visible tab is read. Refused for any other type of file.',
        },
        start_index: {
          type: "number",
          description:
            'For a Google Doc or Word file: the character position in the tab to read from, as docs_get mode "index" reports it and as coverage.next gives it. Refused for any other type of file.',
        },
        start_slide: {
          type: "integer",
          description:
            "For a Google Slides or PowerPoint file: the number of the slide the read starts at, counting from 1, as coverage.next gives it. Refused for any other type of file.",
        },
        end_slide: {
          type: "integer",
          description:
            "For a Google Slides or PowerPoint file: the number of the last slide to read, inclusive. Without it the read goes to the end of the deck. Refused for any other type of file.",
        },
        start_row: {
          type: "integer",
          description:
            "For a Google Sheet or Excel file: the number of the row the read starts at, counting from 1, as coverage.next gives it. Refused for any other type of file.",
        },
        max_rows: {
          type: "integer",
          description:
            "For a Google Sheet or Excel file: the most rows to return. Without it the read returns whole rows up to 100,000 characters. Refused for any other type of file.",
        },
      },
      required: ["file_id"],
    },
    annotations: READ("Read Drive file"),
  },
  {
    name: "drive_rename_file",
    description:
      "Rename a file or folder in Google Drive. Changes the name only: content, location, and sharing are untouched. Works on any Drive item the account can edit, including Docs, Sheets, Slides, and folders.",
    inputSchema: {
      type: "object",
      properties: {
        file_id: {
          type: "string",
          description: "The Google Drive file or folder ID to rename",
        },
        name: {
          type: "string",
          minLength: 1,
          description: "The new name",
        },
      },
      required: ["file_id", "name"],
    },
    annotations: MUTATE("Rename Drive file"),
  },
  {
    name: "drive_copy_file",
    description:
      "Copies a file in Google Drive and names the copy in the same call. The copy carries the original's tabs, formatting and formulas, so a copied template matches its source. With convert set to true, an Excel, Word or PowerPoint file is copied as a Google Sheet, Doc or Slides file, which the sheets_, docs_ and slides_ tools open; the original is left as it was. With target_mime_type, the copy is converted to the Google type named, which is how a PDF or an image becomes a Google Doc with its text read by OCR, optical character recognition (ocr_language sets the language for that recognition); when convert and target_mime_type are both given, target_mime_type decides the type. Returns the copy's id, name, MIME type, folders and link. Folders are not copyable: Drive refuses them with a 403 \"This file cannot be copied by the user\", a limit of the API rather than of permissions.",
    inputSchema: {
      type: "object",
      properties: {
        file_id: {
          type: "string",
          description: "The Google Drive file ID to copy",
        },
        name: {
          type: "string",
          minLength: 1,
          description: "Name for the new copy",
        },
        parent_id: {
          type: "string",
          description:
            "Folder ID to place the copy in (optional, defaults to the original's folder)",
        },
        convert: {
          type: "boolean",
          description:
            "When true, the copy of an Excel, Word or PowerPoint file is a Google Sheet, Doc or Slides file (.xlsx and .xls to Sheets, .docx and .doc to Docs, .pptx and .ppt to Slides). A file of any other type is refused and nothing is copied. Defaults to false, a copy of the same type. Ignored when target_mime_type is given.",
        },
        target_mime_type: {
          type: "string",
          minLength: 1,
          description:
            "The Google type the copy is converted to, e.g. application/vnd.google-apps.document for a Google Doc (a PDF or image copied this way has its text recognized by OCR), application/vnd.google-apps.spreadsheet or application/vnd.google-apps.presentation. Sent to Drive as the copy's mimeType, with no lookup of the source's type; Drive refuses a conversion it does not support. Optional; takes precedence over convert.",
        },
        ocr_language: {
          type: "string",
          minLength: 1,
          description:
            "Language hint for the text recognition when a PDF or image is converted to a Google Doc, as a BCP-47 code such as en, de or ja. Optional; Drive detects the language when it is absent.",
        },
      },
      required: ["file_id", "name"],
    },
    annotations: CREATE("Copy Drive file"),
  },
  {
    name: "drive_get_file",
    description:
      "Describes one file or folder in Google Drive without reading its content. Takes the file ID. Returns its name, MIME type, size in bytes when Drive reports one (folders have none), the IDs of the folders it is in, its owners' names and addresses, when it was created and last modified, its link, whether it is in Trash, whether it is shared, and the shared drive it belongs to when it is in one. A file the account cannot see answers as not found.",
    inputSchema: {
      type: "object",
      properties: {
        file_id: {
          type: "string",
          description: "The Google Drive file or folder ID to describe",
        },
      },
      required: ["file_id"],
    },
    annotations: READ("Get Drive file details"),
  },
  {
    name: "drive_move_file",
    description:
      "Moves a file or folder in Google Drive into another folder. Takes the file ID and the destination folder ID. The item is added to the destination folder and removed from the folder or folders it was in, so it ends up in one place; its name, content and ID are unchanged. Returns the item's ID, name, the folder it is now in and its link. An item already in the destination folder is left where it is and reported as not moved.",
    inputSchema: {
      type: "object",
      properties: {
        file_id: {
          type: "string",
          description: "The Google Drive file or folder ID to move",
        },
        folder_id: {
          type: "string",
          description: "The ID of the folder to move it into",
        },
      },
      required: ["file_id", "folder_id"],
    },
    annotations: MUTATE("Move Drive file to another folder"),
  },
  {
    name: "drive_trash_file",
    description:
      "Moves a file or folder in Google Drive to the Trash. Takes the file ID. The file or folder stays in the Trash, where it can be restored for 30 days before Drive deletes it for good; trashing a folder trashes what is inside it. " +
      "People the file or folder is shared with can still open it until it is deleted for good. drive_delete_trashed_file deletes a trashed file or folder for good. " +
      "Returns the item's ID, name, and its trashed state as Drive reports it afterwards. Works on any Drive item the account is allowed to trash, including Docs, Sheets, and Slides.",
    inputSchema: {
      type: "object",
      properties: {
        file_id: {
          type: "string",
          description: "The Google Drive file or folder ID to move to Trash",
        },
      },
      required: ["file_id"],
    },
    annotations: MUTATE("Move Drive file to Trash"),
  },
  {
    name: "drive_delete_trashed_file",
    description:
      "Deletes one Google Drive file or folder for good, and only an item that was itself moved to the Trash; drive_trash_file is the tool that moves an item there. " +
      "Takes the item's ID and expected_name, the item's current name, which is compared exactly, with no trimming and no change of case: when it is not the item's name, nothing is deleted and the answer gives the name the item has. " +
      "An item that is not in the Trash is refused with nothing deleted, and so is one that is in the Trash only because a folder it is in was trashed: the item named is the one that was trashed. " +
      "Outside a shared drive, deleting a folder deletes with it every item in it that the account owns; an item in it that someone else owns is not deleted and stays with its owner. A folder's contents are not listed or counted, before the delete or after it. " +
      "The account cannot undo the delete: the item does not go back to the Trash. In a Google Workspace organization, an administrator may be able to recover deleted Drive items for up to 25 days. " +
      "Deleting an item for good ends access for everyone it was shared with, where an item in the Trash can still be opened by them. " +
      "In a shared drive only a manager of the drive can delete an item for good, and outside a shared drive only its owner can; for anyone else the delete is refused, by this tool when Drive reports the account may not delete the item and by Drive otherwise. " +
      "Drive has no delete that is conditional on the Trash, so the tool checks the item and then deletes it, and a restore by someone else between the check and the delete is not seen. " +
      "Returns the item's ID and name with deleted: true and kind, which is file or folder; for a folder, folder_contents says what Drive deletes with a folder.",
    inputSchema: {
      type: "object",
      properties: {
        file_id: {
          type: "string",
          description: "The ID of the Google Drive file or folder to delete for good.",
        },
        expected_name: {
          type: "string",
          description:
            "The item's current name, as drive_get_file or drive_search reports it. Compared exactly with the name Drive holds, with no trimming and no change of case; when the two differ, nothing is deleted.",
        },
      },
      required: ["file_id", "expected_name"],
    },
    // Deletes for good: the item does not go back to the Trash.
    annotations: MUTATE("Delete file or folder from Trash for good"),
  },
  {
    name: "drive_share_file",
    description:
      "Shares a Google Drive file or folder with one person by email address, as reader, commenter or writer. Takes the file ID, the address and the role, and optionally a message for the notification email. Google emails the person unless notify is false. Returns the file ID and its permission list afterwards: who has access, at what role. Sharing a file with someone already on it at another role adds no second entry; Drive keeps one per person. This gives the person access to the file and, for a folder, to what is inside it.",
    inputSchema: {
      type: "object",
      properties: {
        file_id: {
          type: "string",
          description: "The Google Drive file or folder ID to share.",
        },
        email: {
          type: "string",
          description: "The email address of the person to share with.",
        },
        role: {
          type: "string",
          enum: ["reader", "commenter", "writer"],
          description: "The access to give: reader (view), commenter (view and comment) or writer (edit).",
        },
        message: {
          type: "string",
          description: "An optional message, sent in the notification email.",
        },
        notify: {
          type: "boolean",
          description: "Whether Google emails the person about the share (default: true).",
        },
      },
      required: ["file_id", "email", "role"],
    },
    // Gives a person access to a file: an effect outside the account that
    // cannot be taken back from their inbox.
    annotations: MUTATE("Share Drive file with a person"),
  },
  {
    name: "drive_get_file_permissions",
    description:
      "Lists who has access to a Google Drive file or folder and at what role. Takes the file ID. Returns one entry per permission: its ID, its type (user, group, domain or anyone), the role (owner, organizer, fileOrganizer, writer, commenter or reader), and the person's name and address or the domain where there is one. A file the account cannot see answers as not found.",
    inputSchema: {
      type: "object",
      properties: {
        file_id: {
          type: "string",
          description: "The Google Drive file or folder ID.",
        },
      },
      required: ["file_id"],
    },
    annotations: READ("List who has access to a Drive file"),
  },
  {
    name: "drive_list_recent_files",
    description:
      "Lists the Google Drive files the account opened most recently, or the ones modified most recently, the most recent at the top. Returns one compact entry per file: its ID, name, MIME type, when it was last modified, when the account last opened it, and its link, plus a page token when more remain. Files in Trash are left out.",
    inputSchema: {
      type: "object",
      properties: {
        by: {
          type: "string",
          enum: ["opened", "modified"],
          description: "Order by when the account last opened each file, or by when each file was last modified by anyone (default: opened).",
        },
        page_size: {
          type: "number",
          description: "The most files to return in one page (default: 20, at most 100).",
        },
        page_token: {
          type: "string",
          description: "The nextPageToken from an earlier call, to read the page after it.",
        },
      },
      required: [],
    },
    annotations: READ("List recent Drive files"),
  },
];

/** What drive_share_file and drive_get_file_permissions report for each
 * permission: who, at what role. */
const PERMISSION_FIELDS = "permissions(id,type,role,emailAddress,displayName,domain),nextPageToken";

/** An address shaped enough to send to Drive; Drive is the judge of the rest. */
const EMAIL = /^[^\s@,;<>"']+@[^\s@,;<>"']+\.[^\s@,;<>"']+$/;

async function listPermissions(client: GwsClient, fileId: string) {
  const result = await client.api("drive", "permissions", "list", {
    params: { fileId, fields: PERMISSION_FIELDS, supportsAllDrives: true },
  });
  const data = (result.data ?? {}) as {
    permissions?: { id?: string; type?: string; role?: string; emailAddress?: string; displayName?: string; domain?: string }[];
  };
  return (Array.isArray(data.permissions) ? data.permissions : []).map((p) => ({
    id: p.id,
    type: p.type,
    role: p.role,
    ...(p.emailAddress ? { email: p.emailAddress } : {}),
    ...(p.displayName ? { name: p.displayName } : {}),
    ...(p.domain ? { domain: p.domain } : {}),
  }));
}

/** What drive_get_file reads: the facts about a file, never its content. */
export const FILE_DETAIL_FIELDS =
  "id,name,mimeType,size,parents,owners(displayName,emailAddress)," +
  "createdTime,modifiedTime,webViewLink,trashed,shared,driveId";


export async function handleDrive(
  client: GwsClient,
  toolName: string,
  args: Record<string, unknown>
) {
  switch (toolName) {
    case "drive_create_folder": {
      const body: Record<string, unknown> = {
        name: args.name as string,
        mimeType: "application/vnd.google-apps.folder",
      };
      if (args.parent_id) {
        body.parents = [args.parent_id as string];
      }
      const result = await client.api("drive", "files", "create", {
        params: { supportsAllDrives: true, fields: "id,name,webViewLink" },
        jsonBody: body,
      });
      return jsonResponse(result.data);
    }

    case "drive_search": {
      // Drive's own bounds, as drive_list_recent_files clamps its own.
      const pageSize = Math.min(Math.max(1, Math.floor(Number(args.page_size) || 20)), DRIVE_SEARCH_MAX_PAGE);
      const result = await client.api("drive", "files", "list", {
        params: {
          q: args.query as string,
          pageSize,
          // nextPageToken is asked for only to know whether Drive had more:
          // there is no page_token parameter yet, so it is not handed on.
          fields: "files(id,name,mimeType,modifiedTime,size,webViewLink),nextPageToken",
          supportsAllDrives: true,
          includeItemsFromAllDrives: true,
        },
      });
      const data = (result.data ?? {}) as { files?: unknown[]; nextPageToken?: string };
      const files = Array.isArray(data.files) ? data.files : [];
      // `files` stays the first key: callers read the first array in the answer.
      return jsonResponse({ files, ...searchCut(files.length, Boolean(data.nextPageToken)) });
    }

    case "drive_read_file": {
      const fileId = args.file_id as string;

      // Step 1: Get file metadata
      const meta = await client.api("drive", "files", "get", {
        params: { fileId, fields: "name,mimeType", supportsAllDrives: true },
      });
      const { name, mimeType } = meta.data as { name: string; mimeType: string };

      // Step 2: Route by mimeType, and say what the read left out.
      const doc: DocOptions = {
        tab: args.tab as string | undefined,
        start: args.start_index as number | undefined,
        // The answer this read becomes, so the document reader holds the
        // size cap against it exactly.
        shape: (text) => ({ fileId, name, mimeType, content: text }),
        startSlide: args.start_slide,
        endSlide: args.end_slide,
        // The same for a deck: the answer its slides become.
        deckShape: (_meta, slides) => ({ fileId, name, mimeType, content: slides }),
        startRow: args.start_row,
        maxRows: args.max_rows,
        // And for a workbook: the answer its rows become.
        workbookShape: (rows) => ({ fileId, name, mimeType, content: rows }),
      };
      const { content, coverage } = await readFileContent(client, fileId, name, mimeType, doc);
      // GWS step 2: compact JSON, for every type of file this tool reads.
      return coveredResponse({ fileId, name, mimeType, content }, coverage, "compact");
    }

    case "drive_rename_file": {
      const result = await client.api("drive", "files", "update", {
        params: {
          fileId: args.file_id as string,
          supportsAllDrives: true,
          fields: "id,name,webViewLink",
        },
        // files.update is a PATCH: whatever is in this body gets written, so
        // it carries the one field the caller asked to change and no other.
        jsonBody: { name: requireNonBlank(toolName, "name", args.name as string) },
      });
      return jsonResponse(result.data);
    }

    case "drive_copy_file": {
      const body: Record<string, unknown> = {
        name: requireNonBlank(toolName, "name", args.name as string),
      };
      if (args.parent_id) {
        body.parents = [args.parent_id as string];
      }
      // `parents` is in the field list because where the copy landed is the
      // one thing the caller cannot see without a second call, and
      // `mimeType` because it is how a converted copy says what it became.
      const fields = "id,name,mimeType,parents,webViewLink";
      // SCRUM-473: a named target type is the copy's mimeType as given, and
      // wins over convert. OCR's language is a query parameter of files.copy.
      const ocrLanguage = typeof args.ocr_language === "string" && args.ocr_language ? args.ocr_language : undefined;
      const target = typeof args.target_mime_type === "string" && args.target_mime_type ? args.target_mime_type : undefined;
      // SCRUM-455: with convert, the copy of an Office file is the Google type.
      const result = target
        ? await copyDriveFile(client, args.file_id as string, { ...body, mimeType: target }, fields, ocrLanguage)
        : args.convert === true
          ? await convertCopy(client, args.file_id as string, body, fields, undefined, ocrLanguage)
          : await copyDriveFile(client, args.file_id as string, body, fields, ocrLanguage);
      return jsonResponse(result.data);
    }

    case "drive_get_file": {
      const result = await client.api("drive", "files", "get", {
        params: { fileId: args.file_id as string, fields: FILE_DETAIL_FIELDS, supportsAllDrives: true },
      });
      return jsonResponse(result.data);
    }

    case "drive_move_file": {
      const fileId = args.file_id as string;
      const folderId = requireNonBlank(toolName, "folder_id", args.folder_id as string);
      // A move in Drive is "add this parent, remove those", so the folders
      // the item is in now have to be read first. Leaving them in place
      // would add a second location rather than move anything.
      const current = await client.api("drive", "files", "get", {
        params: { fileId, fields: "id,name,parents,webViewLink", supportsAllDrives: true },
      });
      const before = (current.data ?? {}) as { id?: string; name?: string; parents?: string[]; webViewLink?: string };
      const parents = Array.isArray(before.parents) ? before.parents : [];
      if (parents.length === 1 && parents[0] === folderId) {
        return jsonResponse({ ...before, moved: false, note: "The item is already in that folder." });
      }
      const from = parents.filter((p) => p !== folderId);
      const result = await client.api("drive", "files", "update", {
        params: {
          fileId,
          addParents: folderId,
          ...(from.length > 0 ? { removeParents: from.join(",") } : {}),
          supportsAllDrives: true,
          fields: "id,name,parents,webViewLink",
        },
        // files.update is a PATCH and whatever is in the body gets written.
        // A move changes no field of the file, so the body is empty.
        jsonBody: {},
      });
      return jsonResponse({ ...(result.data as Record<string, unknown>), moved: true });
    }

    case "drive_trash_file": {
      const result = await trashDriveFile(client, args.file_id as string);
      return jsonResponse(result.data);
    }

    case "drive_delete_trashed_file": {
      const fileId = requireNonBlank(toolName, "file_id", args.file_id as string);
      return jsonResponse(await deleteTrashedDriveFile(client, fileId, args.expected_name));
    }

    case "drive_share_file": {
      const fileId = requireNonBlank(toolName, "file_id", args.file_id as string);
      const email = String(args.email ?? "").trim();
      if (!EMAIL.test(email)) throw new Error("drive_share_file: email must be one email address.");
      const role = args.role as string;
      if (!["reader", "commenter", "writer"].includes(role)) {
        throw new Error("drive_share_file: role must be reader, commenter or writer.");
      }
      const notify = args.notify !== false;
      await client.api("drive", "permissions", "create", {
        params: {
          fileId,
          supportsAllDrives: true,
          sendNotificationEmail: notify,
          ...(notify && typeof args.message === "string" && args.message !== "" ? { emailMessage: args.message } : {}),
          fields: "id",
        },
        jsonBody: { type: "user", role, emailAddress: email },
      });
      return jsonResponse({ file_id: fileId, shared_with: email, role, notified: notify, permissions: await listPermissions(client, fileId) });
    }

    case "drive_get_file_permissions": {
      const fileId = requireNonBlank(toolName, "file_id", args.file_id as string);
      return jsonResponse({ file_id: fileId, permissions: await listPermissions(client, fileId) });
    }

    case "drive_list_recent_files": {
      const byModified = args.by === "modified";
      const params: Record<string, unknown> = {
        q: "trashed = false",
        orderBy: byModified ? "modifiedTime desc" : "viewedByMeTime desc",
        pageSize: Math.min(Math.max(1, Math.floor(Number(args.page_size) || 20)), 100),
        fields: "files(id,name,mimeType,modifiedTime,viewedByMeTime,webViewLink),nextPageToken",
        supportsAllDrives: true,
        includeItemsFromAllDrives: true,
      };
      if (args.page_token) params.pageToken = args.page_token;
      const result = await client.api("drive", "files", "list", { params });
      const data = (result.data ?? {}) as {
        files?: { id?: string; name?: string; mimeType?: string; modifiedTime?: string; viewedByMeTime?: string; webViewLink?: string }[];
        nextPageToken?: string;
      };
      const files = (Array.isArray(data.files) ? data.files : []).map((f) => ({
        id: f.id,
        name: f.name,
        mime_type: f.mimeType,
        modified: f.modifiedTime,
        ...(f.viewedByMeTime ? { opened_by_me: f.viewedByMeTime } : {}),
        link: f.webViewLink,
      }));
      return jsonResponse({ count: files.length, files, ...(data.nextPageToken ? { nextPageToken: data.nextPageToken } : {}) });
    }

    default:
      throw new Error(`Unknown Drive tool: ${toolName}`);
  }
}

/** What drive_read_file passes to the document, deck, and workbook readers. */
interface DocOptions {
  tab?: string;
  start?: number;
  shape?: AnswerShape;
  startSlide?: unknown;
  endSlide?: unknown;
  deckShape?: DeckShape;
  startRow?: unknown;
  maxRows?: unknown;
  workbookShape?: WorkbookShape;
}

async function readFileContent(
  client: GwsClient,
  fileId: string,
  name: string,
  mimeType: string,
  doc: DocOptions = {}
): Promise<{ content: unknown; coverage: CoverageParts }> {
  const isType = (google: string) => mimeType === google || googleTypeFor(mimeType) === google;
  const refuse = (what: string) => {
    throw new Error(`drive_read_file: ${what}; ${JSON.stringify(name)} is ${mimeType}.`);
  };
  // tab names a Doc's tab or a workbook's; start_index is a Doc's position.
  // The refusal keeps the words it had before GWS step 2 and adds the rest.
  if ((doc.tab !== undefined && !isType(GOOGLE_DOC) && !isType(GOOGLE_SHEET)) || (doc.start !== undefined && !isType(GOOGLE_DOC))) {
    refuse("tab and start_index apply to a Google Doc or Word file, and tab also to a Google Sheets or Excel file");
  }
  const forWorkbook = doc.startRow !== undefined || doc.maxRows !== undefined;
  if (forWorkbook && !isType(GOOGLE_SHEET)) refuse("start_row and max_rows apply to a Google Sheets or Excel file");
  // A row or a tab that is not one is refused before an Excel file is copied.
  const workbookArgs = { tool: "drive_read_file", tab: doc.tab, startRow: doc.startRow, maxRows: doc.maxRows };
  if (isType(GOOGLE_SHEET)) checkWorkbookArgs(workbookArgs);
  const forDeck = doc.startSlide !== undefined || doc.endSlide !== undefined;
  if (forDeck && mimeType !== GOOGLE_SLIDES && googleTypeFor(mimeType) !== GOOGLE_SLIDES) {
    throw new Error(
      `drive_read_file: start_slide and end_slide apply to a Google Slides or PowerPoint file; ${JSON.stringify(name)} is ${mimeType}.`
    );
  }
  // A range that is not one is refused before a PowerPoint file is copied.
  const deckArgs = { tool: "drive_read_file", start: doc.startSlide, end: doc.endSlide };
  if (forDeck) checkDeckArgs(deckArgs);
  // Native Google formats: the same extraction the dedicated tools use,
  // called at the data level rather than through their MCP response
  // envelopes.
  if (mimeType === GOOGLE_DOC) {
    const read = await readDocument(client, fileId, {
      tool: "drive_read_file",
      tab: doc.tab,
      start: doc.start,
      shape: doc.shape ?? ((text) => ({ content: text })),
    });
    return { content: read.tabs ?? read.text, coverage: read.coverage };
  }
  if (mimeType === GOOGLE_SHEET) {
    const read = await readWorkbook(client, fileId, workbookArgs, doc.workbookShape ?? ((rows) => ({ content: rows })));
    return { content: read.content, coverage: read.coverage };
  }
  if (mimeType === GOOGLE_SLIDES) {
    const read = await readDeck(client, fileId, deckArgs, doc.deckShape ?? ((_meta, slides) => ({ content: slides })));
    return { content: read.slides, coverage: read.coverage };
  }

  // Office formats → copy-convert to native, read, delete copy
  if (googleTypeFor(mimeType)) {
    let copy: { id: string; mimeType: string } | undefined;
    try {
      const copyResult = await makeTempCopy(client, fileId, name, mimeType);
      copy = copyResult.data as { id: string; mimeType: string };
      const read = await readFileContent(client, copy.id, name, copy.mimeType, doc);
      if (await removeTempCopy(client, copy.id)) return read;
      return { ...read, coverage: { ...read.coverage, temp_copy_left: { id: copy.id } } };
    } catch (err: unknown) {
      const failure = officeReadFailure(err, fileId, name, mimeType);
      if (!copy?.id || (await removeTempCopy(client, copy.id))) throw failure;
      throw reworded(failure, (message) => `${message} The temporary copy ${copy?.id} may still be in Drive; its delete was not confirmed.`);
    }
  }

  // Plain text / CSV (explicit types only)
  if (mimeType === "text/plain" || mimeType === "text/csv") {
    // As stored: `client.api` would parse a file that happens to be JSON, and
    // trim any other. The decoder drops a byte order mark.
    const { stream } = await client.download("drive", "files", "get", { fileId, supportsAllDrives: true });
    const read = await readStreamCapped(stream as unknown as AsyncIterable<Uint8Array>, MAX_RESPONSE_BYTES);
    if ("over" in read) throw new ResponseTooLargeError("drive files get", MAX_RESPONSE_BYTES);
    return { content: new TextDecoder().decode(read.body), coverage: {} };
  }

  // Everything else is a tool error that names the route that works.
  throw new UnreadableFileError(unreadableMessage(fileId, name, mimeType));
}

/** What a failed read of an Office file is thrown as. A failure of the path to
 * Google, or a response over the size limit, is not the conversion's and keeps
 * its own kind and words; a refused argument (a tab the document does not
 * have, a slide past the deck's end) is the caller's. Anything else is the
 * conversion's. */
function officeReadFailure(err: unknown, fileId: string, name: string, mimeType: string): unknown {
  if (
    err instanceof TransientGwsError ||
    err instanceof GwsUnreachableError ||
    err instanceof ResponseTooLargeError ||
    err instanceof DocumentArgumentError ||
    err instanceof DeckArgumentError ||
    err instanceof WorkbookArgumentError
  ) {
    return err;
  }
  return new UnreadableFileError(
    `drive_read_file could not convert the Office file ${JSON.stringify(name)} (${mimeType}) to a ` +
      `Google ${GOOGLE_LABEL[googleTypeFor(mimeType) as string] ?? "file"} file to read it: ${errorMessage(err)} ` +
      downloadRoute(fileId)
  );
}

/** The most results Drive returns in one files.list page. */
const DRIVE_SEARCH_MAX_PAGE = 1000;

/** What drive_search adds about a cut: `truncated` always, and when Drive
 * had more, `more_results` and a sentence saying what to do. */
export function searchCut(returned: number, more: boolean): Record<string, unknown> {
  if (!more) return { truncated: false };
  return {
    truncated: true,
    more_results: true,
    results_note:
      `Drive has more matches than the ${returned} returned here. ` +
      `Narrow the query, or raise page_size (at most ${DRIVE_SEARCH_MAX_PAGE}).`,
  };
}

/** A file drive_read_file does not read: a PDF, markdown or other text it
 * does not take, a saved email, an image, an Office file whose conversion
 * failed. A tool error and not a success with an error inside it, and the
 * connector's limit rather than the caller's mistake, so it is never metered
 * (the same rule as notion-mcp's meeting notes refusal). */
export class UnreadableFileError extends ConnectorFaultError {
  constructor(message: string) {
    super(message, "unsupported_type");
    this.name = "UnreadableFileError";
  }
}

const GOOGLE_LABEL: Record<string, string> = {
  [GOOGLE_DOC]: "Docs",
  [GOOGLE_SHEET]: "Sheets",
  [GOOGLE_SLIDES]: "Slides",
};

const GOOGLE_NATIVE = "application/vnd.google-apps.";

/** The route that saves a stored file: a download link, which carries the
 * bytes outside the conversation. */
function downloadRoute(fileId: string): string {
  return `file_download_link with ${JSON.stringify({ type: "drive_file", file_id: fileId })} gives a link that downloads it as stored.`;
}

/** The refusal's words. "Unsupported file type: <type>" leads, as the old
 * nested error did, so a caller matching those words still matches. A folder
 * or another Google file has no stored content, so no download is offered
 * that would fail. */
function unreadableMessage(fileId: string, name: string, mimeType: string): string {
  const lead = `Unsupported file type: ${mimeType}. drive_read_file does not read the Drive file ${JSON.stringify(name)}.`;
  if (mimeType === GOOGLE_FOLDER) {
    return `${lead} It is a folder; drive_search with "'${fileId}' in parents" lists what is in it.`;
  }
  if (mimeType.startsWith(GOOGLE_NATIVE)) {
    return `${lead} Drive stores no file content for this kind of Google file, so there is nothing to download; drive_get_file describes it.`;
  }
  return `${lead} ${downloadRoute(fileId)}`;
}
