import { CREATE, MUTATE, READ, ToolDef } from "./annotations.js";
import { randomUUID } from "node:crypto";
import type { GwsClient } from "../gws-client.js";
import { deleteResponse, jsonResponse, stripHtml, stripHtmlKeepingLinks, truncate } from "./response.js";
import { mapLimited } from "./map-limited.js";
import { LABEL_COLORS, labelColor } from "./label-colors.js";
import { ArgumentRefusal, missingArgumentsText } from "./argument-refusal.js";
import {
  appendToHtml,
  applySignature,
  plainToHtml,
  lookupSignature,
  ownAddresses,
  suppressionRequested,
  type SignatureState,
} from "./gmail-signature.js";
import { DRAFT_SIGN_MAX_CHARS, draftFromHeader, signDraftRaw } from "./gmail-draft-send.js";
import { encodeAddressHeader, encodeHeaderValue, renderHeaders, singleLine } from "./mime-headers.js";
import { addressKey, addressLine, parseAddressList } from "./address-list.js";
export { renderHeaders };
import { buildMessage } from "../mime/build.js";
import {
  EXPORT_FORMATS,
  parseAttachments,
  placeFiles,
  resolveAttachments,
  type SuppliedAttachment,
  type OriginalPart,
  type ParsedEntry,
  type PlannedFile,
  type ReportEntry,
  type Resolved,
} from "../attachments/resolve.js";
import {
  derivePlain,
  escapeHtml,
  buildReplyBodies,
  originalPlainText,
  originalHtmlBody,
  forwardHtmlBlock,
  forwardPlainBlock,
  forwardSubject,
  addressOnly,
  assertExpectedRecipients,
  givenRecipients,
  mailboxLine,
  replyAddressing,
  replySubject,
  threadHeaders,
  type OriginalMessage,
} from "./gmail-reply.js";

// Shared to/subject/body/cc/bcc schema for gmail_send and the draft tools
const emailFields = {
  to: {
    type: "string",
    description: "Recipient email address(es), comma-separated",
  },
  subject: { type: "string", description: "Email subject line" },
  body: {
    type: "string",
    description:
      "Plain-text email body. When html_body is also given, this becomes the text/plain alternative part shown by plain-text clients. One of body or html_body is required.",
  },
  html_body: {
    type: "string",
    description:
      "HTML email body. The message is sent as multipart/alternative with a text/plain fallback part (body if provided, otherwise text derived from the HTML), so plain-text clients still render something readable.",
  },
  cc: {
    type: "string",
    description: "CC recipients, comma-separated",
  },
  bcc: {
    type: "string",
    description: "BCC recipients, comma-separated",
  },
};

/** SCRUM-279. Every tool that writes a message can carry files from Drive,
 * and, since SCRUM-437, files named by a file reference, which the gateway
 * resolves and hands over with the call. */
const attachmentsField = {
  attachments: {
    type: "array",
    maxItems: 10,
    description:
      "Files to send with the message, at most 10, 25 MB in total. Each entry is a Drive file id as a string, or " +
      '{"file_id": "<id>", "as": "<format>"} to send a Google Doc, Sheet or Slides deck as a file, or a file reference. ' +
      "Formats: Docs pdf, docx, txt, html, md, rtf, odt, epub; Sheets pdf, xlsx, csv, tsv, html, ods; Slides pdf, pptx, txt, odp. " +
      'csv and tsv export one tab: add "tab": "<title>" to choose it, otherwise the leftmost tab goes, and the response says which. ' +
      "A Sheet as html arrives as a .zip of pages, one per tab; Slides as txt is the slides' visible text only. " +
      "Google Docs, Sheets and Slides passed by id alone are sent as links in the message, the way Gmail does, not as files. " +
      "Other Drive files are attached as they are. " +
      'A file reference is an object with a "type": {"type": "gmail_message", "message_id": "<id>"} attaches an email as its original .eml, ' +
      '{"type": "gmail_attachment", "message_id": "<id>", "part_id": "<part id>"} one attachment of an email, ' +
      '{"type": "drive_file", "file_id": "<id>"} a Drive file as stored, {"type": "drive_export", "file_id": "<id>", "format": "pdf"} a Google file exported, ' +
      '{"type": "content", "name": "<file name>", "base64": "<standard base64, one unbroken string>"} a file the caller already holds, at most 1 MB, ' +
      'and {"type": "upload", "upload_id": "<id>"} a file the user sent through file_upload_link. ' +
      'A reference may carry an "account" naming the connected Google account that holds the email or file. Several entries may be references. ' +
      "Two attachments may not share a filename. " +
      'To show an image in the body rather than at the bottom, reference it in html_body as <img src="cid:FILENAME">, where FILENAME is its Drive filename with any character other than letters, digits, dot, dash and underscore replaced by an underscore. ' +
      "Sharing a Drive link is the sender's responsibility; nothing here changes who can open a file. " +
      "The response's attachments field reports each file as attached, inline, linked or exported, with its size and the SHA-256 of the bytes that went into the message; a file sent as a link has neither.",
    items: {
      anyOf: [
        { type: "string", description: "A Drive file id." },
        {
          type: "object",
          properties: {
            file_id: { type: "string", description: "A Drive file id." },
            as: {
              type: "string",
              enum: EXPORT_FORMATS,
              description: "Export a Google Doc, Sheet or Slides deck in this format.",
            },
            tab: { type: "string", description: "For a Sheet as csv or tsv: the tab to export, by title. Defaults to the leftmost tab." },
          },
          required: ["file_id"],
        },
        {
          type: "object",
          description: "A file reference, resolved by the gateway and attached in this entry's place.",
          properties: {
            type: {
              type: "string",
              enum: ["gmail_message", "gmail_attachment", "drive_file", "drive_export", "content", "upload"],
              description: "The kind of file reference.",
            },
            message_id: { type: "string", description: "With gmail_message and gmail_attachment: the Gmail message id." },
            part_id: { type: "string", description: "With gmail_attachment: the attachment's part id as gmail_read lists it." },
            file_id: { type: "string", description: "With drive_file and drive_export: the Drive file id." },
            format: { type: "string", description: "With drive_export: the format to export to, such as pdf." },
            account: { type: "string", description: "Which connected Google account holds the email or file. Not taken with content." },
            name: { type: "string", description: "With content: the file's name, with its extension." },
            base64: { type: "string", description: "With content: the file in standard base64 as one unbroken string, at most 1 MB decoded." },
            mime_type: { type: "string", description: "With content, optional: the file's type; omitted, it comes from the name's extension." },
            upload_id: { type: "string", description: "With upload: the id from the receipt of a file sent through file_upload_link." },
          },
          required: ["type"],
        },
      ],
    },
  },
};

/** Every tool that writes or sends a message takes this. The draft tools
 * joined the send tools in SCRUM-291: Gmail's own Compose signs when the
 * draft is written, and a draft made here and then sent from Gmail's UI never
 * passes through gmail_send_draft, so signing only at send left it bare. */
/** The search and list tools' paging, Spam and Trash, and view arguments. */
const messageListFields = {
  page_token: {
    type: "string",
    description:
      "The next_page_token of an earlier paged answer. Reads the page after it, and answers the paged shape. An empty string is read as no page token.",
  },
  paged: {
    type: "boolean",
    description:
      "true answers one object whatever matched: {count, messages, has_more, next_page_token, result_size_estimate}, with next_page_token null on the last page and result_size_estimate Gmail's estimate of the whole match. Left out or false, the answer is the list, or the sentence \"No messages found.\" when nothing matches. A page_token implies true, and page_token with paged false is refused.",
  },
  include_spam_trash: {
    type: "boolean",
    description:
      "true includes messages in Spam and Trash (Gmail's includeSpamTrash). Defaults to false, where Spam and Trash are left out unless the query names them.",
  },
  view: {
    type: "string",
    enum: ["metadata", "ids"],
    description:
      "metadata (the default): each message is read for its headers, snippet, and label ids, one Gmail call per message. ids: each message's id and threadId from the list call alone, with no read per message.",
  },
};

/** What the search and list descriptions say about answers and Spam. */
const MESSAGE_LIST_ANSWER =
  ' The answer is a list of at most max_results messages, or the sentence "No messages found." when nothing matches. With paged true, or a page_token, it is one object whatever matched: {count, messages, has_more, next_page_token, result_size_estimate}, and next_page_token reads the next page. view ids answers each message\'s id and threadId without reading it.' +
  " Results are not filtered: a message in Spam or Trash carries the SPAM or TRASH label id, and its from, subject, and snippet are the sender's text.";

const signatureField = {
  signature: {
    type: "boolean",
    description:
      "Set false to send without the account's Gmail signature, and to skip the lookup entirely. Defaults to true.",
  },
};

/** The same switch, worded for a tool that writes a draft rather than sends. */
const draftSignatureField = {
  signature: {
    type: "boolean",
    description:
      "Set false to write the draft without the account's Gmail signature, and to skip the lookup entirely. Defaults to true.",
  },
};

/** Appended to every send tool's description. The model must not write its
 * own sign-off: the already-present check only recognises the signature
 * itself, so a near miss (\"Cheers, Dana\" against \"Cheers, Dana Rivers\")
 * ships two sign-offs. */
const SIGNATURE_NOTE =
  " The account's Gmail signature is appended automatically, so a sign-off written in the body appears above it as a second one; signature: false sends without it. The signature goes in the message's HTML part, so a plain-text body is sent as multipart/alternative when the account has one. The response's signature field reports what happened.";

/** Appended to the draft tools' descriptions. Same warning as the send
 * tools, for the same reason: a near-miss sign-off ships two. */
const DRAFT_SIGNATURE_NOTE =
  " The account's Gmail signature is added to the draft automatically, as Gmail's own Compose does, so a sign-off written in the body appears above it as a second one; signature: false leaves it out. The signature goes in the draft's HTML part, so a plain-text body is stored as multipart/alternative when the account has one. The response's signature field reports what happened.";

/** gmail_send_draft's own wording. The draft tools sign when the draft is
 * written, so by the time a draft is sent it usually carries its signature
 * already; this tool adds one only to a draft that does not. */
const SEND_DRAFT_SIGNATURE_NOTE =
  " The account's Gmail signature is added only if the draft is not already signed: a draft written by gmail_create_draft or gmail_update_draft carries it already and is sent unchanged, reporting already_present. Pass signature: false to send a draft without adding one. The response's signature field reports what happened.";

/** The label tools' color pair and what the descriptions say about it. */
const LABEL_COLOR_NOTE = `Each is one of Gmail's fixed palette of ${LABEL_COLORS.length} hex colors, such as #4a86e8 or #ffffff, and Gmail takes no other value: one outside the palette, or one of the pair without the other, is refused before any request, with the palette listed.`;

const labelColorFields = {
  background_color: {
    type: "string",
    description: "The label's background color, a hex value from Gmail's label palette such as #4a86e8. Given with text_color.",
  },
  text_color: {
    type: "string",
    description: "The color of the label's text, a hex value from Gmail's label palette such as #ffffff. Given with background_color.",
  },
};

export const gmailTools: ToolDef[] = [
  {
    name: "gmail_send",
    description:
      "Sends a new email from Gmail to the given recipients, exactly to, cc, and bcc. Takes a plain-text body, an HTML html_body, or both; HTML is sent as multipart/alternative with a plain-text fallback. With thread_id the message goes into that thread for the sender and replies to a message the recipients received, which normally groups it for them too; the tool does not report how their mail filed it. The message it replies to is the thread's newest one that is not a forward, was not addressed by its sender to themselves, and that every recipient (to, cc, and bcc) received, by its From, To, or Cc, and In-Reply-To and References are taken from it. A forward is read from its Subject (Fwd: or Fw:) or Gmail's forwarded marker at the start of its body, and is passed over because it starts a new conversation for its recipients. A message whose From address is among its own To or Cc is passed over because its sender's mailbox holds it twice, the sent copy and the delivered one, which can sit in two conversations. The response then carries thread_id; replied_to, with that message's Gmail message_id, its from, and its date, absent when no reply headers were sent; threaded_for_recipients; and threading_note. threaded_for_recipients is false on every send, because the recipients' mail decides how the message is grouped for them and the tool cannot see it, and threading_note says so, after a more specific reason when one applies: a recipient who was not on the thread, a thread of only forwards and messages their senders addressed to themselves, a message with no Message-ID, or a different subject." +
      SIGNATURE_NOTE,
    inputSchema: {
      type: "object",
      properties: {
        ...emailFields,
        thread_id: {
          type: "string",
          description:
            "A Gmail thread ID, as threadId in a gmail_search, gmail_list, gmail_read, or gmail_read_thread answer. The message goes into that thread for the sender and replies to a message the recipients received, which normally groups it for them too. That message is the thread's newest one that is not a forward, was not addressed by its sender to themselves, and that every recipient received. The tool does not report how their mail filed it: threaded_for_recipients is false on every send, threading_note says why, and replied_to names the message it replied to. The recipients are still to, cc, and bcc. An empty string is read as no thread.",
        },
        ...attachmentsField,
        ...signatureField,
      },
      required: ["to", "subject"],
    },
    annotations: MUTATE("Send email"),
  },
  {
    name: "gmail_reply",
    description:
      "Replies to an existing email in its thread, quoting it beneath the body. The reply is addressed the way Gmail's own Reply does it: to the original's Reply-To when it has one, otherwise to its sender; when the account sent the original itself, to the people it was sent to. reply_all true adds everyone else on the original. to and cc, when given, replace the To and the Cc worked out from the original, and bcc adds blind copies; a field not given is worked out as before. The response reports the To and Cc the reply went to, bcc when given, and overridden naming the fields given in place of worked-out ones; when a Reply-To meant the original's sender was not among the recipients, it also carries reply_to_used: true and original_from. expected_to holds the reply to exactly the addresses it names: the reply is refused, with nothing sent, when it would reach anyone else or miss anyone named. A body is required: body or html_body." +
      SIGNATURE_NOTE,
    inputSchema: {
      type: "object",
      properties: {
        message_id: {
          type: "string",
          description: "The Gmail message ID to reply to",
        },
        body: {
          type: "string",
          description: "Reply body text (plain). One of body or html_body is required.",
        },
        html_body: {
          type: "string",
          description:
            "HTML reply body. The reply goes out with both an HTML part and a plain-text part derived from it, and the original message is quoted beneath with Gmail styling. Provide body or html_body, not both; one of them is required.",
        },
        reply_all: {
          type: "boolean",
          description:
            "Default false: the reply goes to one party, the original's Reply-To or sender (or, for a message the account sent, its recipients). Set true to reply to everyone: the original's other To recipients are added to To and its Cc recipients to Cc, without the account's own addresses.",
        },
        to: {
          type: "string",
          description:
            'Replaces the reply\'s To: one or more addresses, comma separated, display names allowed ("Dana Wu <dana@example.com>"). Left out, the To is worked out from the original. An empty value is refused.',
        },
        cc: {
          type: "string",
          description:
            "Replaces the reply's Cc: one or more addresses, comma separated, display names allowed. An empty string sends the reply with no Cc. Left out, the Cc is the original's under reply_all, and none otherwise.",
        },
        bcc: {
          type: "string",
          description:
            "Blind copies: one or more addresses, comma separated, display names allowed. Added to the reply; no Bcc is worked out from the original.",
        },
        expected_to: {
          type: "string",
          description:
            "Optional guard: the address or addresses, comma separated, this reply is meant to reach. The reply is refused before anything is sent unless it would go to exactly these: every To, Cc, and Bcc address it carries, whether worked out from the original or given in to, cc, and bcc (order and case are ignored). Worked-out recipients come from the original message's headers, and a Reply-To can name someone other than the sender shown.",
        },
        ...attachmentsField,
        ...signatureField,
      },
      required: ["message_id"],
    },
    annotations: MUTATE("Reply to email"),
  },
  {
    name: "gmail_forward",
    description:
      "Forwards an existing email to one or more recipients, the original quoted beneath an optional note. to takes one or more addresses, comma separated; cc and bcc add copies and blind copies. The original's own attachments go with it unless include_original_attachments is false. The response reports to, and cc and bcc when given." +
      SIGNATURE_NOTE,
    inputSchema: {
      type: "object",
      properties: {
        message_id: {
          type: "string",
          description: "The Gmail message ID to forward",
        },
        to: {
          type: "string",
          description: "One or more recipient addresses, comma separated, display names allowed.",
        },
        cc: {
          type: "string",
          description:
            "Copies: one or more addresses, comma separated, display names allowed. An address already in to is not listed again in Cc on delivered copies, because Gmail drops the duplicate.",
        },
        bcc: {
          type: "string",
          description: "Blind copies: one or more addresses, comma separated, display names allowed.",
        },
        body: {
          type: "string",
          description:
            "Optional plain-text note included above the forwarded message",
        },
        html_body: {
          type: "string",
          description:
            "Optional HTML note included above the forwarded message. The forward goes out with both an HTML part and a plain-text part, and the forwarded block is formatted with Gmail styling. Provide body or html_body, not both.",
        },
        ...attachmentsField,
        include_original_attachments: {
          type: "boolean",
          description:
            "The original message's own attachments are forwarded with it, counted in the 25 MB limit. Set false to forward the text alone. Defaults to true.",
        },
        ...signatureField,
      },
      required: ["message_id", "to"],
    },
    annotations: MUTATE("Forward email"),
  },
  {
    name: "gmail_read",
    description:
      "Reads one Gmail message by its ID. format chooses the view. full, the default, answers Gmail's message JSON: headers, MIME parts, and base64 bodies. text answers the flattened from, to, cc, subject, and date, the decoded text body (the text/plain part, or the text/html part turned into text), and each attachment with its part ID, filename, type, and size. text_with_links is the text view with the HTML part turned into text that keeps each web or mail link's target after its text, as \"text (url)\"; it reads the HTML part even when the message also has a plain part, and a message with no HTML part answers its plain text. html is the text view plus html_body, the decoded HTML part as the sender wrote it, and html_origin, a note saying so. text_only true is the text view, and so is max_body_chars with no format. In the text views the HTML part is cut at 512 KB, with a stated marker, before it is used. A message in Spam or Trash carries the SPAM or TRASH label id, and every body is the sender's text. gmail_get_attachment takes the message ID and an attachment's part ID and returns the attachment's text, or describes a file that is not text. The message's threadId opens the whole conversation in gmail_read_thread.",
    inputSchema: {
      type: "object",
      properties: {
        message_id: {
          type: "string",
          description: "The Gmail message ID to read",
        },
        format: {
          type: "string",
          enum: ["full", "text", "text_with_links", "html"],
          description:
            "full (the default): Gmail's message JSON. text: the text view, as text_only gives. text_with_links: the text view, with the HTML part turned into text keeping each web or mail link's target as \"text (url)\", read from the HTML part even when the message also has a plain part (a message with no HTML part answers its plain text). html: the text view plus html_body, the decoded HTML part as the sender wrote it, and html_origin. full with text_only or max_body_chars is refused.",
        },
        text_only: {
          type: "boolean",
          description:
            "true answers the compact text view (format text) in place of the raw MIME payload: flattened from/to/cc/subject/date headers, the decoded text/plain body (falls back to tag-stripped text/html), and attachment metadata (partId, filename, mimeType, attachmentId). Suited to triage: it leaves out the base64 attachment data that can overflow the response.",
        },
        max_body_chars: {
          type: "number",
          description:
            "Truncate the returned body text to this many characters (adds a truncation marker). Implies text_only. In the html view it cuts html_body the same way.",
        },
      },
      required: ["message_id"],
    },
    annotations: READ("Read email"),
  },
  {
    name: "gmail_read_thread",
    description:
      "Reads a whole Gmail conversation by its thread ID, the threadId that gmail_search, gmail_list and gmail_read return. Answers every message of the thread in one call, in the order they were sent, oldest to newest, drafts and messages in Trash included and marked as such. With depth full, the default, each message carries its from, to, cc, subject and date, the decoded text body, and its attachments with the part IDs gmail_get_attachment takes. With depth headers, each message carries the same headers and Gmail's snippet but no body, which keeps a long conversation small. The bodies of one answer are held to 200,000 characters together: when a thread is longer, the bodies of its oldest messages are left out, and left_out lists those message IDs, each readable in full by gmail_read. body_format chooses each body's view at depth full: text, the default; text_with_links, the HTML part turned into text keeping each web or mail link's target as \"text (url)\"; or html, where each message also carries html_body, its decoded HTML part as the sender wrote it, counted in the 200,000 characters, and the answer carries html_origin, a note saying so. A message in Spam or Trash carries the SPAM or TRASH label id, and every body is the sender's text.",
    inputSchema: {
      type: "object",
      properties: {
        thread_id: {
          type: "string",
          description: "The Gmail thread ID, as threadId in a gmail_search, gmail_list or gmail_read answer",
        },
        depth: {
          type: "string",
          enum: ["full", "headers"],
          description:
            "full (the default): headers, decoded text body and attachments for each message. headers: headers and Gmail's snippet only, no body or attachments.",
        },
        max_body_chars: {
          type: "number",
          description:
            "Cuts each message's body to this many characters, with a truncation marker, before the 200,000 character total is applied. Applies to depth full, and to html_body in the html view.",
        },
        body_format: {
          type: "string",
          enum: ["text", "text_with_links", "html"],
          description:
            "text (the default): the decoded text body, as gmail_read's text view gives. text_with_links: the HTML part turned into text keeping each web or mail link's target as \"text (url)\", read from the HTML part even when the message also has a plain part (a message with no HTML part answers its plain text). html: the text body plus html_body, the decoded HTML part as the sender wrote it. Applies to depth full.",
        },
      },
      required: ["thread_id"],
    },
    annotations: READ("Read email thread"),
  },
  {
    name: "gmail_search",
    description:
      "Searches Gmail messages with Gmail search syntax and answers each match with its flattened from, to, cc, subject, and date, its snippet, and its label ids. The query takes Gmail's operators: from:, to:, subject:, has:attachment, is:unread, label: with a label's name (spaces written as dashes, as label:client-work), category:primary, category:social, category:promotions, category:updates, or category:forums, and in:anywhere. Dates are after:YYYY/MM/DD and before:YYYY/MM/DD, or relative, as newer_than:2d and older_than:1y. A phrase or a hyphenated id in double quotes matches as written. Spam and Trash are left out unless the query names them (in:spam, in:trash, in:anywhere) or include_spam_trash is true." +
      MESSAGE_LIST_ANSWER +
      " A message's attachments are listed by gmail_read and read by gmail_get_attachment. Each result's threadId opens its whole conversation in gmail_read_thread.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "Gmail search query (e.g., \"from:john@example.com subject:Q4 proposal\", \"is:unread after:2024/06/01\")",
        },
        max_results: {
          type: "number",
          description: "Maximum number of messages to return (default: 10). With paged, the page size.",
        },
        ...messageListFields,
      },
      required: ["query"],
    },
    annotations: READ("Search email"),
  },
  {
    name: "gmail_list",
    description:
      "Lists recent emails from the inbox, or from one label by its ID. Answers each message with its ID, its flattened from, to, cc, subject, and date, its snippet, and its label ids. Spam and Trash are left out unless include_spam_trash is true." +
      MESSAGE_LIST_ANSWER +
      " Each result's threadId opens its whole conversation in gmail_read_thread.",
    inputSchema: {
      type: "object",
      properties: {
        label: {
          type: "string",
          description:
            "Label to filter by (e.g., \"INBOX\", \"SENT\", \"STARRED\", \"IMPORTANT\", or custom label). Defaults to INBOX.",
        },
        max_results: {
          type: "number",
          description: "Maximum number of messages to return (default: 10). With paged, the page size.",
        },
        ...messageListFields,
      },
      required: [],
    },
    annotations: READ("List emails"),
  },
  {
    name: "gmail_create_draft",
    description:
      "Creates a draft email in Gmail without sending it, for review and sending later from Gmail or by gmail_send_draft. Returns the draft ID and a link to open it in Gmail. Takes a plain-text body, an HTML html_body, or both; HTML is stored as multipart/alternative with a plain-text fallback. Without reply_to_message_id, to and subject are required. With reply_to_message_id the draft is a reply to that message, built as gmail_reply builds one: addressed to the original's Reply-To or sender (everyone on it with reply_all), titled Re: and the original's subject, in its thread, with In-Reply-To and References, and quoting it beneath the body. to and cc then replace the worked-out To and Cc, and bcc adds blind copies. A reply draft's response also carries to, cc when there is one, bcc when given, in_reply_to, overridden when to or cc was given, and reply_to_used and original_from when a Reply-To redirected it." +
      DRAFT_SIGNATURE_NOTE,
    inputSchema: {
      type: "object",
      properties: {
        ...emailFields,
        to: {
          type: "string",
          description:
            "Recipient email address(es), comma-separated. Required without reply_to_message_id; with it, replaces the worked-out To, and an empty value is refused.",
        },
        subject: {
          type: "string",
          description: "Email subject line. Required without reply_to_message_id, and not taken with it: a reply draft is titled Re: and the original's subject.",
        },
        cc: {
          type: "string",
          description: "CC recipients, comma-separated. With reply_to_message_id, replaces the worked-out Cc, and an empty string leaves the draft with none.",
        },
        reply_to_message_id: {
          type: "string",
          description:
            "The Gmail message ID this draft replies to. The draft takes its recipients, subject, thread, and quote from that message, as gmail_reply does.",
        },
        reply_all: {
          type: "boolean",
          description:
            "With reply_to_message_id: true addresses the draft to everyone on the original, as gmail_reply's reply_all does. Taken only with reply_to_message_id.",
        },
        ...attachmentsField,
        ...draftSignatureField,
      },
      required: [],
    },
    annotations: CREATE("Create email draft"),
  },
  {
    name: "gmail_update_draft",
    description:
      "Updates an existing Gmail draft. By default the draft's message is replaced whole (the Gmail API has no partial edit): to and subject are required, and every field and file not passed is dropped, files attached by a file reference included. The draft's thread is kept when thread_id is left out. With merge true the stored draft is read and every field not passed is kept: To, Cc, Bcc, Subject, the body, the In-Reply-To and References headers, the thread, and the files. In a merge, cc \"\" or bcc \"\" clears that field, and to and subject cannot be emptied. body, html_body, or both replace the whole body; with neither, the stored body is kept as it is, its signature included, and signature reads unchanged. attachments replaces the files and attachments [] removes them all; with no attachments, the draft's files, inline images included, are carried over. A merge's response carries merged: true and kept, naming what was carried over." +
      DRAFT_SIGNATURE_NOTE,
    inputSchema: {
      type: "object",
      properties: {
        draft_id: {
          type: "string",
          description: "The Gmail draft ID to update",
        },
        ...emailFields,
        to: { type: "string", description: "Recipient email address(es), comma-separated. Required unless merge is true." },
        subject: { type: "string", description: "Email subject line. Required unless merge is true." },
        thread_id: {
          type: "string",
          description:
            "Thread ID to preserve threading. If omitted, the existing draft's thread is preserved automatically.",
        },
        merge: {
          type: "boolean",
          description:
            "true keeps every field this call does not pass, read from the stored draft. false or left out replaces the draft whole, as before.",
        },
        ...attachmentsField,
        ...draftSignatureField,
      },
      required: ["draft_id"],
    },
    annotations: MUTATE("Update email draft"),
  },
  {
    name: "gmail_send_draft",
    description:
      "Send an existing Gmail draft by its draft ID. Use this to send a draft that was previously created with gmail_create_draft and reviewed — it sends the draft as stored and removes it from the Drafts folder (no orphaned draft). Returns the sent message metadata." +
      SEND_DRAFT_SIGNATURE_NOTE +
      " A draft holding files is signed in its text part and its files are sent as they are. A draft in any other shape is sent untouched and reports skipped_unsupported_draft.",
    inputSchema: {
      type: "object",
      properties: {
        draft_id: {
          type: "string",
          description: "The Gmail draft ID to send",
        },
        ...signatureField,
      },
      required: ["draft_id"],
    },
    annotations: MUTATE("Send email draft"),
  },
  {
    name: "gmail_delete_draft",
    description:
      "Permanently delete a Gmail draft by its draft ID. This does not move the draft to Trash — it is removed immediately. Use gmail_send_draft to send a draft instead of deleting it.",
    inputSchema: {
      type: "object",
      properties: {
        draft_id: {
          type: "string",
          description: "The Gmail draft ID to delete",
        },
      },
      required: ["draft_id"],
    },
    annotations: MUTATE("Delete email draft"),
  },
  {
    name: "gmail_get_draft",
    description:
      'Reads one Gmail draft by its draft ID, the ID gmail_create_draft answers and gmail_list_drafts lists. Answers the draft ID, the ID of the message it holds and that message\'s thread ID, the draft\'s to, cc, bcc, and subject (null when the draft has none), its body, and each attached file with its part ID, filename, type, and size. format chooses the body\'s view. text, the default, is the decoded text body: the text/plain part, or the text/html part turned into text. text_with_links is the HTML part turned into text keeping each web or mail link\'s target after its text, as "text (url)"; a draft with no HTML part answers its plain text. html is the text body plus html_body, the decoded HTML part as written, and html_origin, a note saying so. metadata answers Gmail\'s snippet in place of the body. The HTML part is cut at 512 KB, with a stated marker, before it is used. A draft that has been sent or deleted no longer exists and answers as not found. gmail_update_draft, gmail_send_draft, and gmail_delete_draft take the same draft ID.',
    inputSchema: {
      type: "object",
      properties: {
        draft_id: {
          type: "string",
          description: "The Gmail draft ID to read, as gmail_create_draft answers it (id) and gmail_list_drafts lists it (draft_id).",
        },
        format: {
          type: "string",
          enum: ["text", "text_with_links", "html", "metadata"],
          description:
            'text (the default): the decoded text body. text_with_links: the HTML part turned into text keeping each link\'s target as "text (url)". html: the text body plus html_body, the decoded HTML part, and html_origin. metadata: Gmail\'s snippet in place of the body.',
        },
      },
      required: ["draft_id"],
    },
    annotations: READ("Read an email draft"),
  },
  {
    name: "gmail_mark_read",
    description:
      "Mark one or more Gmail messages as read by removing the UNREAD label. With add_labels or remove_labels given, it applies exactly those and nothing else, so add_labels alone does not mark anything read and add_labels [\"UNREAD\"] marks unread. Pass message_id for a single message (returns the modified message) or message_ids for a batch (up to 1000, single API call via users.messages.batchModify).",
    inputSchema: {
      type: "object",
      properties: {
        message_id: {
          type: "string",
          description:
            "A single Gmail message ID to modify. Provide either this or message_ids.",
        },
        message_ids: {
          type: "array",
          items: { type: "string" },
          description:
            "Multiple Gmail message IDs to modify in one batch call (max 1000). Provide either this or message_id.",
        },
        add_labels: {
          type: "array",
          items: { type: "string" },
          description:
            'Label IDs to add (e.g., ["STARRED", "IMPORTANT"]). Optional.',
        },
        remove_labels: {
          type: "array",
          items: { type: "string" },
          description:
            'Label IDs to remove (e.g., ["UNREAD", "INBOX"]). Defaults to ["UNREAD"] if neither add_labels nor remove_labels is provided.',
        },
      },
      required: [],
    },
    annotations: MUTATE("Change email read state and labels"),
  },
  {
    name: "gmail_list_filters",
    description:
      "List all Gmail filters (settings > filters) with their criteria and actions. Read-only: use it to see what automation a mailbox already applies to incoming mail, for example when triaging why a message was archived or labelled before it was seen. This connector cannot create or delete filters, and neither can a raw API call through gws_run — Google accepts only the gmail.settings.basic scope on those, which is not granted. Filters must be changed in Gmail's own settings.",
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
    },
    annotations: READ("List email filters"),
  },
  /* gmail_create_filter and gmail_delete_filter are withheld on purpose.
   *
   * Writing a filter goes through users.settings.filters.create/delete, and
   * Google accepts ONLY gmail.settings.basic there — gmail.modify does not
   * carry it, so both calls fail with insufficient scopes no matter what the
   * caller does. A tool that can only fail is worse than a missing one: it
   * advertises a capability, and the error arrives after someone has already
   * decided to rely on it.
   *
   * Reading filters is unaffected and stays: users.settings.filters.list
   * accepts gmail.modify, which is why gmail_list_filters works today.
   *
   * Restore both when gmail.settings.basic is granted. The implementations
   * are in this file's history; nothing else needs to change.
   */
  {
    name: "gmail_create_label",
    description:
      "Creates a Gmail label, or finds it when a label with that name already exists. Nested labels use '/' in the name (as 'Alerts/Invoices'). Returns the label including its ID, which gmail_label_message takes. A label that already exists is returned as found, with existed: true, so a call made once per run needs no listing of labels beforehand. background_color and text_color set the label's color, as a pair. " +
      LABEL_COLOR_NOTE +
      " label_list_visibility and message_list_visibility set where it shows in Gmail. When any of the four is given, the answer carries settings_applied: true for a label this call created, and settings_applied: false for a label that already existed, which is returned unchanged with none of them applied.",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "The label name to create",
        },
        ...labelColorFields,
        label_list_visibility: {
          type: "string",
          enum: ["labelShow", "labelShowIfUnread", "labelHide"],
          description: "Whether the label shows in Gmail's label list: labelShow, labelShowIfUnread, or labelHide. Gmail's default is labelShow.",
        },
        message_list_visibility: {
          type: "string",
          enum: ["show", "hide"],
          description: "Whether the label shows on messages in Gmail's message list: show or hide. Gmail's default is show.",
        },
      },
      required: ["name"],
    },
    annotations: CREATE("Create email label"),
  },
  {
    name: "gmail_list_labels",
    description:
      "List every label in the mailbox, system and user-created, with each label's ID, name and type. Use this to find the label ID that gmail_label_message, gmail_update_label and gmail_delete_label need.",
    inputSchema: {
      type: "object",
      properties: {},
    },
    annotations: READ("List email labels"),
  },
  {
    name: "gmail_update_label",
    description:
      "Renames an existing Gmail label, or changes its visibility or its color. Takes the label ID (from gmail_list_labels), not the label name. Renaming a label keeps it on every message already labelled with it. background_color and text_color change the label's color, as a pair. " +
      LABEL_COLOR_NOTE +
      " Gmail colors user labels only, and refuses a color on a system label such as INBOX.",
    inputSchema: {
      type: "object",
      properties: {
        label_id: {
          type: "string",
          description: "The label ID to update (from gmail_list_labels)",
        },
        name: {
          type: "string",
          description: "New label name. Nested labels use '/' (e.g. 'Alerts/Invoices')",
        },
        label_list_visibility: {
          type: "string",
          description:
            "Whether the label shows in the label list: labelShow, labelShowIfUnread, or labelHide",
        },
        message_list_visibility: {
          type: "string",
          description:
            "Whether the label shows on messages in the message list: show or hide",
        },
        ...labelColorFields,
      },
      required: ["label_id"],
    },
    // Non-destructive by the same rule as sheets_rename_tab: it changes a
    // label, not data. Messages keep the label; only its name or visibility
    // moves.
    annotations: CREATE("Rename an email label or change its visibility or color"),
  },
  {
    name: "gmail_delete_label",
    description:
      "Delete a Gmail label. Takes the label ID (from gmail_list_labels), not the label name. This removes the label from every message that carries it; the messages themselves are not deleted. System labels (INBOX, UNREAD, SENT) cannot be deleted.",
    inputSchema: {
      type: "object",
      properties: {
        label_id: {
          type: "string",
          description: "The label ID to delete (from gmail_list_labels)",
        },
      },
      required: ["label_id"],
    },
    annotations: MUTATE("Delete email label and remove it from all mail"),
  },
  {
    name: "gmail_label_message",
    description:
      'Label many messages in ONE call: pass message_ids (up to 1000) with add_labels and/or remove_labels, and every message is modified by a single users.messages.batchModify request. Do not call this once per message. The label-and-mark-read pair is one call: add_labels: ["<label id>"], remove_labels: ["UNREAD"]. Removing INBOX archives; removing UNREAD marks read. Label IDs come from gmail_list_labels. Returns a per-message outcome (results[]: id, ok, error) so a partial batch is visible; if the batch request is refused, each id is retried on its own and reported. message_id is for a single message only; thread_id labels every message of one conversation.',
    inputSchema: {
      type: "object",
      properties: {
        message_ids: {
          type: "array",
          items: { type: "string" },
          description:
            "The message IDs to modify together in one call, up to 1000. Prefer this over message_id whenever there is more than one message.",
        },
        message_id: {
          type: "string",
          description: "A single message ID, for the one-message case only. Provide either this or message_ids.",
        },
        thread_id: {
          type: "string",
          description:
            "A thread ID, to label or unlabel every message in that conversation in one call, as Gmail does when a conversation is selected. Provide this instead of message_id or message_ids.",
        },
        add_labels: {
          type: "array",
          items: { type: "string" },
          description: 'Label IDs to add, e.g. ["Label_12"]',
        },
        remove_labels: {
          type: "array",
          items: { type: "string" },
          description:
            'Label IDs to remove, e.g. ["INBOX"] to archive or ["UNREAD"] to mark read; combine with add_labels to label and mark read in the same call',
        },
      },
      required: [],
    },
    annotations: MUTATE("Add or remove labels on email"),
  },
  {
    name: "gmail_save_attachment_to_drive",
    description:
      "Save a Gmail attachment directly to Google Drive. Use gmail_read first to get attachment metadata (filename, mimeType, attachmentId) from the message parts. The file is fetched from Gmail and uploaded to Drive server-side — no base64 data flows through the conversation. Returns the Drive file metadata including a web link.",
    inputSchema: {
      type: "object",
      properties: {
        message_id: {
          type: "string",
          description: "The Gmail message ID that contains the attachment",
        },
        attachment_id: {
          type: "string",
          description:
            "The attachment ID from the message part's body.attachmentId field",
        },
        filename: {
          type: "string",
          description: "Filename to save as in Drive (e.g., 'report.xlsx')",
        },
        parent_folder_id: {
          type: "string",
          description:
            "Optional Drive folder ID to save into. If omitted, saves to the root of My Drive.",
        },
      },
      required: ["message_id", "attachment_id", "filename"],
    },
    annotations: CREATE("Save email attachment to Drive"),
  },
];

interface GmailPart {
  partId?: string;
  mimeType?: string;
  filename?: string;
  headers?: { name: string; value: string }[];
  body?: { data?: string; attachmentId?: string; size?: number };
  parts?: GmailPart[];
}

interface GmailMessage {
  id?: string;
  threadId?: string;
  /** Milliseconds since the epoch, as a string: when Gmail received it. */
  internalDate?: string;
  labelIds?: string[];
  snippet?: string;
  payload?: GmailPart & { headers?: { name: string; value: string }[] };
}

function getHeader(msg: GmailMessage, name: string): string | undefined {
  const lower = name.toLowerCase();
  return msg.payload?.headers?.find((h) => h.name.toLowerCase() === lower)
    ?.value;
}

function flattenMessage(msg: GmailMessage) {
  return {
    id: msg.id,
    threadId: msg.threadId,
    from: getHeader(msg, "From"),
    to: getHeader(msg, "To"),
    subject: getHeader(msg, "Subject"),
    date: getHeader(msg, "Date"),
    snippet: msg.snippet,
    labelIds: msg.labelIds,
  };
}

function findPart(
  part: GmailPart | undefined,
  mimeType: string
): GmailPart | undefined {
  if (!part) return undefined;
  if (part.mimeType === mimeType && part.body?.data) return part;
  for (const p of part.parts ?? []) {
    const found = findPart(p, mimeType);
    if (found) return found;
  }
  return undefined;
}

/** How much of a message's HTML part is flattened for the text view.
 *
 * SCRUM-283: flattening is linear now, so this is defence in depth rather than
 * the primary control — but the input is an INBOUND message's markup, chosen
 * by whoever sent the mail, and the only other bound on it is Gmail's ~25MB
 * message limit. `max_body_chars` is no help here: it truncates the text
 * AFTER extraction, so it never reduces the work. Real HTML mail, marketing
 * included, sits far below this. */
const MAX_HTML_EXTRACT_CHARS = 512 * 1024;

/** A message's HTML part, decoded; undefined when it has none. */
function htmlPartOf(payload: GmailPart | undefined): string | undefined {
  const html = findPart(payload, "text/html");
  return html?.body?.data ? Buffer.from(html.body.data, "base64url").toString("utf-8") : undefined;
}

/** Where to cut HTML at the cap, never through a surrogate pair: half of one
 * renders as a replacement character, which reads as corrupted content rather
 * than as truncated content. */
function htmlCutAt(raw: string): number {
  let end = MAX_HTML_EXTRACT_CHARS;
  const last = raw.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return end;
}

/** The text view's body: the text/plain part, or the text/html part turned
 * into text. With `keepLinks` (the text-with-links view) the HTML part comes
 * first when there is one, turned into text with each link's target kept;
 * the plain part answers only when there is no HTML part. */
function extractTextBody(payload: GmailPart | undefined, keepLinks = false): string {
  const flatten = keepLinks ? stripHtmlKeepingLinks : stripHtml;
  const raw = keepLinks ? htmlPartOf(payload) : undefined;
  const plain = raw === undefined ? findPart(payload, "text/plain") : undefined;
  if (plain?.body?.data) {
    return Buffer.from(plain.body.data, "base64url").toString("utf-8");
  }
  const html = raw ?? htmlPartOf(payload);
  if (html !== undefined) {
    if (html.length <= MAX_HTML_EXTRACT_CHARS) return flatten(html);
    // Said out loud rather than silently: a reader who cannot tell a short
    // email from a truncated one will read the absence of text as absence of
    // content.
    const end = htmlCutAt(html);
    return `${flatten(html.slice(0, end))}\n…[truncated ${
      html.length - end
    } of ${html.length} chars of HTML before text extraction]`;
  }
  return "";
}

/** The html view's `html_body`: the HTML part as the sender wrote it, decoded,
 * cut at the same 512 KB as the text view's extraction, with a stated marker;
 * null when the message has no HTML part. */
function extractHtmlBody(payload: GmailPart | undefined): string | null {
  const html = htmlPartOf(payload);
  if (html === undefined) return null;
  if (html.length <= MAX_HTML_EXTRACT_CHARS) return html;
  const end = htmlCutAt(html);
  return `${html.slice(0, end)}\n…[truncated ${html.length - end} of ${html.length} chars of HTML]`;
}

/** What the html view says beside `html_body`. */
export const HTML_ORIGIN = "html_body is the message's HTML as its sender wrote it, decoded and otherwise unchanged.";

/** The body views gmail_read and gmail_read_thread take. */
type BodyFormat = "text" | "text_with_links" | "html";

function listAttachments(
  part: GmailPart | undefined,
  out: {
    partId?: string;
    filename?: string;
    mimeType?: string;
    attachmentId: string;
    size?: number;
  }[] = []
) {
  if (part?.body?.attachmentId) {
    out.push({
      // The part's place in the message. It is the same on every read, where
      // the attachmentId is issued new each time.
      partId: part.partId,
      filename: part.filename,
      mimeType: part.mimeType,
      attachmentId: part.body.attachmentId,
      size: part.body.size,
    });
  }
  for (const p of part?.parts ?? []) listAttachments(p, out);
  return out;
}

/** The body pair a compose tool was given, checked once so gmail_send and the
 * raw-MIME builder state the same contract. */
function resolveBody(
  toolName: string,
  args: Record<string, unknown>
): { body?: string; html?: string } {
  const body = args.body as string | undefined;
  const html = args.html_body as string | undefined;
  if (body === undefined && html === undefined) {
    throw new Error(
      `${toolName}: provide body (plain text), html_body (HTML), or both.`
    );
  }
  return { body, html };
}

/** `gmail_reply` and `gmail_forward` have ONE body slot: either plain or HTML,
 * never both. Both at once is refused rather than one silently dropped — a
 * message sent with half its content missing would be this ticket's silent
 * failure wearing a new hat.
 *
 * Was `htmlOrPlainBody`, which also returned CLI helper flags; nothing has
 * consumed those since the send paths stopped using the helper, so it is now
 * only the assertion its callers actually wanted. */
/** Every argument contract error for the single-body-slot tools, raised
 * SYNCHRONOUSLY so a caller can clear them before starting any request. That
 * property used to hold because signing ran first; now the signature lookup
 * and the original fetch are issued together, so it has to be asserted here
 * or a bad call would cost an API call. */
function assertBodyContract(
  toolName: string,
  args: Record<string, unknown>,
  opts?: { requireBody?: boolean }
): void {
  assertSingleBodySlot(toolName, args);
  if (opts?.requireBody && args.body === undefined && args.html_body === undefined) {
    throw new Error(`${toolName}: provide body (plain text) or html_body (HTML).`);
  }
}

function assertSingleBodySlot(
  toolName: string,
  args: Record<string, unknown>
): void {
  if (args.body !== undefined && args.html_body !== undefined) {
    throw new Error(
      `${toolName}: provide body or html_body, not both. This path has a ` +
        "single body slot; a separate plain-text fallback is only supported " +
        "on gmail_send and the draft tools."
    );
  }
}

/** A header is ASCII or it is not a header (SCRUM-249): the subject and any
 * display name go out RFC 2047 encoded when they need it, addresses never.
 * A line break in any of them is refused outright: encoded it would be
 * harmless, bare it would start a header the caller never asked for.
 *
 * Called before the signature lookup as well as inside the raw builder, so a
 * malformed header costs no API call at all. */
function assertHeadersSingleLine(args: Record<string, unknown>): void {
  for (const k of ["to", "subject", "cc", "bcc"]) {
    if (typeof args[k] === "string" && /[\r\n]/.test(args[k] as string)) {
      throw new Error(`${k} must not contain a line break`);
    }
  }
}

/** Fields the schema stopped requiring when they became conditional: `to`
 * and `subject` on gmail_create_draft without reply_to_message_id, and on
 * gmail_update_draft without merge. A call made the old way is refused in the
 * words the gateway refused it in before, Required list and "Nothing was
 * sent." included, since the gateway no longer refuses it. `required` is the
 * tool's old required list, as the gateway read it from the old schema. */
function requireFields(tool: string, args: Record<string, unknown>, keys: string[], required: string[]): void {
  const missing = keys.filter((k) => args[k] === undefined || args[k] === null);
  if (missing.length > 0) throw new ArgumentRefusal(missingArgumentsText(tool, missing, required));
}

/** A Gmail message or thread id: letters, digits, _ and -. */
const GMAIL_ID = /^[A-Za-z0-9_-]+$/;

/** The recipients a reply or reply draft was given in to, cc, and bcc,
 * checked before any request. A `to` that names nobody is refused: a reply
 * has to reach someone, and leaving to out is how to get the usual To. */
function givenReplyRecipients(tool: string, args: Record<string, unknown>) {
  const given = {
    to: givenRecipients(tool, "to", args.to),
    cc: givenRecipients(tool, "cc", args.cc),
    bcc: givenRecipients(tool, "bcc", args.bcc),
  };
  if (given.to && given.to.length === 0) {
    throw new Error(`${tool}: to holds no email address. Name the recipient, or leave to out for the reply's usual To. Nothing was sent.`);
  }
  return given;
}

type GivenRecipients = ReturnType<typeof givenReplyRecipients>;

/** Who a reply or reply draft goes to. The account's own addresses are read
 * only when reply all still has a field to work out. */
async function addressReply(client: GwsClient, original: OriginalMessage, args: Record<string, unknown>, given: GivenRecipients) {
  const replyAll = args.reply_all === true;
  const needOwn = replyAll && (!given.to || !given.cc);
  return replyAddressing(original, {
    replyAll,
    ownAddresses: needOwn ? await ownAddresses(client) : [],
    to: given.to,
    cc: given.cc,
    bcc: given.bcc,
  });
}

/** A reply's headers and what its answer reports about where it went. A field
 * the caller gave keeps its display names; a worked-out one carries addresses
 * alone, as it always did. The answer's old keys come first. */
function replyEnvelope(original: OriginalMessage, addressing: ReturnType<typeof replyAddressing>, given: GivenRecipients) {
  const to = given.to ? mailboxLine(addressing.to) : addressLine(addressing.to);
  const cc = given.cc ? mailboxLine(addressing.cc) : addressLine(addressing.cc);
  const bcc = mailboxLine(addressing.bcc);
  const headers = [
    `To: ${encodeAddressHeader(to)}`,
    ...(cc ? [`Cc: ${encodeAddressHeader(cc)}`] : []),
    ...(bcc ? [`Bcc: ${encodeAddressHeader(bcc)}`] : []),
    `Subject: ${encodeHeaderValue(replySubject(original.subject))}`,
    ...threadHeaders(original),
  ];
  const report = {
    to,
    ...(cc ? { cc } : {}),
    ...(addressing.redirected ? { reply_to_used: true, original_from: addressOnly(original.from) } : {}),
    ...(bcc ? { bcc } : {}),
    ...(addressing.overridden.length > 0 ? { overridden: addressing.overridden } : {}),
  };
  return { headers, report };
}

/** A reply's two bodies: the caller's text, signed, with the original quoted
 * beneath. Shared by gmail_reply and the reply draft so the two cannot drift. */
function replyBodiesFor(original: OriginalMessage, signed: { body?: string; html?: string; unsignedHtml?: string }, html: string | undefined) {
  const plainBody = signed.body ?? derivePlain(signed.unsignedHtml ?? html ?? "");
  return buildReplyBodies(original, plainBody, signed.html ?? plainToHtml(plainBody));
}

/** gmail_send's thread_id: undefined when left out or empty. */
function threadIdArg(tool: string, args: Record<string, unknown>): string | undefined {
  const value = args.thread_id;
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || !GMAIL_ID.test(value)) {
    throw new Error(`${tool}: thread_id must be a Gmail thread ID of letters, digits, _ and -. Nothing was sent.`);
  }
  return value;
}

/** A subject without its Re:, Fwd:, and Fw: prefixes, folded for comparing. */
function baseSubject(subject: string): string {
  return singleLine(subject).replace(/^((re|fwd?)\s*:\s*)+/i, "").trim().toLowerCase();
}

/** The message a send into a thread replied to: its Gmail message id, From,
 * and Date. */
interface RepliedTo {
  message_id: string;
  from?: string;
  date?: string;
}

interface ThreadJoin {
  threadId: string;
  headers: string[];
  note: string;
  /** Absent when no reply headers were sent. */
  repliedTo?: RepliedTo;
}

/** The headers threadJoin reads from each message in the thread. */
const THREAD_JOIN_HEADERS = ["From", "To", "Cc", "Subject", "Message-ID", "References", "Date"];

/** Gmail's marker at the head of a forwarded message's body. */
const FORWARD_MARKER = "---------- Forwarded message ---------";

/** A forward starts a new conversation on its recipients' side, so a reply
 * threaded on it lands there and not in the conversation they had. Read from
 * the metadata: a Subject opening with Fwd: or Fw: in any case, or a snippet
 * (the start of the body) carrying Gmail's forwarded marker. A forward whose
 * subject was rewritten and whose marker sits past the snippet reads as no
 * forward; the body is not fetched. */
function isForward(message: GmailMessage): boolean {
  return /^\s*fwd?\s*:/i.test(getHeader(message, "Subject") ?? "") || (message.snippet ?? "").includes(FORWARD_MARKER);
}

/** The bare addresses in one header, compared as addressKey does. */
function addressKeys(message: GmailMessage, ...names: string[]): Set<string> {
  return new Set(names.flatMap((name) => parseAddressList(getHeader(message, name))).map((m) => addressKey(m.address)));
}

/** The bare addresses a message was from or to. */
function participants(message: GmailMessage): Set<string> {
  return addressKeys(message, "From", "To", "Cc");
}

/** A message whose sender is among its own To or Cc. Its Message-ID is held
 * twice in that sender's mailbox, the sent copy and the delivered one, and
 * Gmail can group the two in different conversations, so a reply threaded on
 * it may land in either for them. Bcc is not visible on every copy and is not
 * read. */
function selfAddressed(message: GmailMessage): boolean {
  const own = addressKeys(message, "To", "Cc");
  return [...addressKeys(message, "From")].some((from) => own.has(from));
}

const SENDER_ONLY = "recipients' mail normally shows a new conversation; the message is in the thread for the sender";
/** The close of every threading note: the sender cannot see how a recipient's
 * mail grouped the message. Two conversations of theirs can share the subject
 * and both reference the original, and Gmail then picks one by itself. */
const RECIPIENTS_DECIDE = "The recipients' mail decides how it is grouped for them, and this tool cannot see it.";
const REPLIED_TO_ALL =
  "The message is in the thread for the sender and replies to a message every recipient received, which normally groups it for them too.";
const SELF_ADDRESSED_NOTE =
  "a message its sender addressed to themselves is held twice in that mailbox, the sent copy and the delivered one, which can sit in two conversations";

/** What a new message needs to join a thread: the thread id, so it sits in
 * the conversation for the sender, and In-Reply-To and References from a
 * message the recipients have, so their mail normally groups it there too.
 * That message is the newest one that is neither a forward nor addressed by
 * its sender to themselves, and that every named recipient (to, cc, and bcc)
 * was on, by its From, To, or Cc; replied_to names it. How a recipient's mail
 * files the copy is theirs and invisible from here (two of their
 * conversations can share the subject and both reference the original), so
 * threaded_for_recipients is false on every send and the note says so, after
 * the more specific reason when there is one. When no message reached every
 * recipient, In-Reply-To names the newest candidate, which threads it for
 * whoever did receive that one, and with no candidate at all it carries no
 * In-Reply-To and no replied_to. Recipients' mail also matches the subject,
 * so a different one is reported, not refused. */
async function threadJoin(client: GwsClient, threadId: string, args: Record<string, unknown>): Promise<ThreadJoin> {
  const result = await client.api("gmail", "users.threads", "get", {
    params: { userId: "me", id: threadId, format: "metadata", metadataHeaders: THREAD_JOIN_HEADERS },
  });
  const thread = (result.data ?? {}) as { messages?: GmailMessage[] };
  const messages = Array.isArray(thread.messages) ? thread.messages : [];
  if (messages.length === 0) {
    throw new Error(`gmail_send: the thread ${threadId} holds no message to join. Nothing was sent.`);
  }
  // Newest first by received time; of two received together, the later listed first.
  const candidates = messages
    .map((message, index) => ({ message, index }))
    .filter(({ message }) => !isForward(message) && !selfAddressed(message))
    .sort((a, b) => Number(b.message.internalDate ?? 0) - Number(a.message.internalDate ?? 0) || b.index - a.index)
    .map(({ message }) => message);
  if (candidates.length === 0) {
    const forwardsOnly = messages.every(isForward);
    return {
      threadId,
      headers: [],
      note: `${
        forwardsOnly
          ? `The thread holds only forwarded messages, and a forward starts a new conversation for its recipients, so ${SENDER_ONLY}.`
          : `Every message in the thread is a forward or one its sender addressed to themselves; a forward starts a new conversation for its recipients, and ${SELF_ADDRESSED_NOTE}, so ${SENDER_ONLY}.`
      } ${RECIPIENTS_DECIDE}`,
    };
  }
  const recipients = [
    ...new Set([args.to, args.cc, args.bcc].flatMap((v) => parseAddressList(typeof v === "string" ? v : undefined)).map((m) => addressKey(m.address))),
  ];
  const onEach = candidates.map(participants);
  const chosenAt = onEach.findIndex((on) => recipients.every((r) => on.has(r)));
  const chosen = candidates[chosenAt === -1 ? 0 : chosenAt];
  const headers = threadHeaders({ messageId: getHeader(chosen, "Message-ID") ?? "", references: getHeader(chosen, "References") });
  const repliedTo: RepliedTo | undefined =
    headers.length > 0 ? { message_id: chosen.id ?? "", from: getHeader(chosen, "From"), date: getHeader(chosen, "Date") } : undefined;
  const joined = (reason: string): ThreadJoin => ({ threadId, headers, note: `${reason} ${RECIPIENTS_DECIDE}`, ...(repliedTo ? { repliedTo } : {}) });
  if (chosenAt === -1) {
    const never = recipients.filter((r) => !onEach.some((on) => on.has(r)));
    return joined(
      never.length > 0
        ? `${never.join(", ")} ${never.length === 1 ? "was" : "were"} never on this thread (in the From, To, or Cc of a message that is neither a forward nor addressed by its sender to themselves), so ${SENDER_ONLY}.`
        : `No one message in the thread reached every recipient, so ${SENDER_ONLY}.`
    );
  }
  // The guard behind the filter: a message its sender addressed to themselves
  // is reported with that reason, whatever chose it.
  if (selfAddressed(chosen)) {
    return joined(`The message it threads on was addressed by its sender to themselves, and ${SELF_ADDRESSED_NOTE}, so ${SENDER_ONLY}.`);
  }
  if (headers.length === 0) {
    return joined(`The newest message every recipient received carries no Message-ID, so ${SENDER_ONLY}.`);
  }
  const theirs = getHeader(chosen, "Subject") ?? "";
  if (baseSubject(args.subject as string) !== baseSubject(theirs)) {
    return joined(`The subject differs from the message it threads on ("${singleLine(theirs)}"), so ${SENDER_ONLY}.`);
  }
  return joined(REPLIED_TO_ALL);
}

/** The answer's thread keys. threaded_for_recipients stays a key, and is
 * false on every send: the recipients' mail decides, out of the sender's
 * sight. */
function threadReport(joined: ThreadJoin | undefined): Record<string, unknown> {
  if (!joined) return {};
  return {
    thread_id: joined.threadId,
    threaded_for_recipients: false,
    threading_note: joined.note,
    ...(joined.repliedTo ? { replied_to: joined.repliedTo } : {}),
  };
}

/** multipart/alternative, plain part FIRST: clients prefer the last part they
 * can render, so text/html must come after the fallback.
 *
 * The single owner of the wire shape — boundary token, part order, part
 * headers — for every send path. */
function renderMultipartAlternative(
  headers: string[],
  plain: string,
  html: string
): string {
  const boundary = `=_gws_${randomUUID()}`;
  const all = [
    ...headers,
    "MIME-Version: 1.0",
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
  ];
  const content = [
    `--${boundary}`,
    "Content-Type: text/plain; charset=utf-8",
    "",
    plain,
    `--${boundary}`,
    "Content-Type: text/html; charset=utf-8",
    "",
    html,
    `--${boundary}--`,
    "",
  ].join("\r\n");
  return Buffer.from(`${renderHeaders(all)}\r\n\r\n${content}`).toString(
    "base64url"
  );
}

/** The message's own headers for gmail_send and the draft tools. */
function composeHeaders(args: Record<string, unknown>): string[] {
  assertHeadersSingleLine(args);
  const headers = [
    `To: ${encodeAddressHeader(args.to as string)}`,
    `Subject: ${encodeHeaderValue(args.subject as string)}`,
  ];
  if (args.cc) headers.push(`Cc: ${encodeAddressHeader(args.cc as string)}`);
  if (args.bcc) headers.push(`Bcc: ${encodeAddressHeader(args.bcc as string)}`);
  return headers;
}

/** The plain part, and the HTML part when there is one.
 *
 * The plain fallback is the caller's text when given, otherwise text derived
 * from the markup BEFORE the signature went in, so the plain part never
 * carries it. Derived HERE and nowhere earlier, because this is the only place
 * a plain part is actually built. */
function composeBodies(bodies: { body?: string; html?: string; unsignedHtml?: string }): {
  plain: string;
  html?: string;
} {
  if (bodies.html === undefined) return { plain: bodies.body as string };
  return { plain: bodies.body ?? derivePlain(bodies.unsignedHtml ?? bodies.html), html: bodies.html };
}

function renderPlainMessage(headers: string[], plain: string): string {
  return Buffer.from(
    `${renderHeaders([...headers, "MIME-Version: 1.0", "Content-Type: text/plain; charset=utf-8"])}\r\n\r\n${plain}`
  ).toString("base64url");
}

function renderRaw(headers: string[], composed: { plain: string; html?: string }): string {
  return composed.html !== undefined
    ? renderMultipartAlternative(headers, composed.plain, composed.html)
    : renderPlainMessage(headers, composed.plain);
}

/** `bodies` is passed in rather than read off `args` so the signature can be
 * applied to the RESOLVED body before any path branches (SCRUM-278). */
function buildRawMessage(
  toolName: string,
  args: Record<string, unknown>,
  bodies: { body?: string; html?: string; unsignedHtml?: string }
): string {
  return renderRaw(composeHeaders(args), composeBodies(bodies));
}

/** Google Docs, Sheets and Slides go in the note as links, the way Gmail
 * sends them: one line per file, in the plain part and the HTML part both,
 * placed before signing so the order is note, links, signature, quote.
 * With no links the bodies come back as they were given. */
function withLinks(
  bodies: { body?: string; html?: string },
  links: Resolved["links"]
): { body?: string; html?: string } {
  if (links.length === 0) return bodies;
  const plainBlock = links.map((l) => `${l.name}: ${l.link}`).join("\n");
  const htmlBlock =
    '<div class="gws_drive_links">' +
    links.map((l) => `<div><a href="${escapeHtml(l.link)}">${escapeHtml(l.name)}</a></div>`).join("") +
    "</div>";
  const plain = bodies.body ?? (bodies.html !== undefined ? derivePlain(bodies.html) : "");
  const html = bodies.html ?? plainToHtml(plain);
  return {
    body: plain === "" ? plainBlock : `${plain}\n\n${plainBlock}`,
    html: appendToHtml(html, `${html === "" ? "" : "<br>"}${htmlBlock}`),
  };
}

type Delivery =
  | { kind: "send"; threadId?: string }
  /** A reply draft names its thread; a plain draft names none. */
  | { kind: "draft_create"; threadId?: string }
  | { kind: "draft_update"; draftId: string; threadId?: string };

/** Hand a composed message with attachments to Gmail.
 *
 * Files go as one streamed message/rfc822 upload built as it is sent, so no
 * attachment is ever held whole. A message whose attachments all turned out
 * to be links has no bytes to stream and goes as raw MIME exactly as an
 * unattached one does. */
async function deliver(
  client: GwsClient,
  delivery: Delivery,
  headers: string[],
  composed: { plain: string; html?: string },
  files: PlannedFile[]
): Promise<unknown> {
  const params: Record<string, unknown> = { userId: "me" };
  if (delivery.kind === "draft_update") params.id = delivery.draftId;
  const threadId = delivery.threadId;
  // Each call names its method literally: the oracle test reads these call
  // sites to know which methods the tools use.
  if (files.length === 0) {
    const message = { raw: renderRaw(headers, composed), ...(threadId ? { threadId } : {}) };
    const result =
      delivery.kind === "send"
        ? await client.api("gmail", "users.messages", "send", { params, jsonBody: message })
        : delivery.kind === "draft_create"
          ? await client.api("gmail", "users.drafts", "create", { params, jsonBody: { message } })
          : await client.api("gmail", "users.drafts", "update", { params, jsonBody: { message } });
    return result.data;
  }

  const thread = threadId ? { threadId } : {};
  const upload = {
    params,
    metadata: delivery.kind === "send" ? thread : threadId ? { message: thread } : {},
    contentType: "message/rfc822",
    source: buildMessage(headers, composed, placeFiles(files, composed.html)),
  };
  const result =
    delivery.kind === "send"
      ? await client.upload("gmail", "users.messages", "send", upload)
      : delivery.kind === "draft_create"
        ? await client.upload("gmail", "users.drafts", "create", upload)
        : await client.upload("gmail", "users.drafts", "update", upload);
  return result.data;
}

/** Every response that carried attachments says what became of each. A call
 * with none carries no `attachments` key at all, so its response is as it
 * always was. */
function withReport<T extends Record<string, unknown>>(body: T, report?: ReportEntry[]): T {
  return report && report.length > 0 ? { ...body, attachments: report } : body;
}

/** The draft tools report the signature outcome the way the send tools do. */
function draftResponse(
  data: unknown,
  signature: SignatureState,
  report?: ReportEntry[],
  /** What a reply draft or a merge adds, after the keys every draft answer has. */
  extra: Record<string, unknown> = {}
) {
  const draft = data as { id?: string; message?: { id?: string; threadId?: string } };
  const messageId = draft?.message?.id || "";
  return jsonResponse(
    withReport(
      {
        ...draft,
        gmail_url: `https://mail.google.com/mail/u/0/#drafts?compose=${messageId}`,
        signature,
        ...extra,
      },
      report
    )
  );
}

/** How many characters of body one gmail_read_thread answer carries, all
 * messages together (SCRUM-491). Far below the 900 KB response cut, so a
 * long thread is shortened by a rule the answer states rather than cut
 * mid-message by the size limit. */
export const THREAD_BODY_BUDGET_CHARS = 200_000;

/** A whole thread, oldest to newest. With `full`, each message is the shape
 * gmail_read's text view returns; with `headers`, the same headers and the
 * snippet. Bodies are kept newest first until the budget is spent, so what
 * a long thread leaves out is its oldest bodies, and the answer names them. */
async function readThread(client: GwsClient, args: Record<string, unknown>) {
  const depth = args.depth === "headers" ? "headers" : "full";
  const result = await client.api("gmail", "users.threads", "get", {
    params: { userId: "me", id: args.thread_id, format: depth === "full" ? "full" : "metadata" },
  });
  const thread = result.data as { id?: string; messages?: GmailMessage[] };
  // Gmail answers in order already; sorting by the received time makes the
  // order this tool promises independent of that. A stable sort keeps
  // Gmail's order for two messages received in the same millisecond.
  const messages = [...(thread.messages ?? [])].sort(
    (a, b) => Number(a.internalDate ?? 0) - Number(b.internalDate ?? 0)
  );

  const rows = messages.map((msg) => {
    const labels = msg.labelIds ?? [];
    return {
      ...flattenMessage(msg),
      cc: getHeader(msg, "Cc"),
      is_draft: labels.includes("DRAFT"),
      in_trash: labels.includes("TRASH"),
    };
  });
  if (depth === "headers") {
    return jsonResponse({ thread_id: thread.id ?? args.thread_id, depth, message_count: rows.length, messages: rows });
  }

  const bodyFormat: BodyFormat = args.body_format === "html" || args.body_format === "text_with_links" ? args.body_format : "text";
  const withHtml = bodyFormat === "html";
  const maxBodyChars = args.max_body_chars as number | undefined;
  const cut = (text: string) => (maxBodyChars !== undefined ? truncate(text, maxBodyChars) : text);
  const bodies = messages.map((msg) => cut(extractTextBody(msg.payload, bodyFormat === "text_with_links")));
  // With html, each message's HTML counts against the same budget as its text.
  const htmls = messages.map((msg) => {
    if (!withHtml) return null;
    const html = extractHtmlBody(msg.payload);
    return html === null ? null : cut(html);
  });
  const sizeOf = (i: number) => bodies[i].length + (htmls[i]?.length ?? 0);
  const kept: (string | null)[] = bodies.map(() => null);
  const keptHtml: (string | null)[] = bodies.map(() => null);
  let remaining = THREAD_BODY_BUDGET_CHARS;
  for (let i = bodies.length - 1; i >= 0; i--) {
    if (sizeOf(i) <= remaining) {
      kept[i] = bodies[i];
      keptHtml[i] = htmls[i];
      remaining -= sizeOf(i);
    } else if (i === bodies.length - 1) {
      // The newest message alone is over the budget: its start is kept,
      // marked, rather than answering with no body at all.
      kept[i] = truncate(bodies[i], remaining);
      const html = htmls[i];
      keptHtml[i] = html === null ? null : truncate(html, Math.max(0, remaining - bodies[i].length));
      remaining = 0;
    } else {
      // Older than a body that did not fit: left out, so the bodies that
      // are answered stay one unbroken run up to the newest.
      remaining = 0;
    }
  }
  const leftOut = messages.flatMap((msg, i) => (kept[i] === null ? [msg.id] : []));
  return jsonResponse({
    thread_id: thread.id ?? args.thread_id,
    depth,
    message_count: rows.length,
    messages: rows.map((row, i) => ({
      ...row,
      body: kept[i],
      ...(kept[i] === null ? { body_left_out: true } : {}),
      attachments: listAttachments(messages[i].payload),
      ...(withHtml ? { html_body: keptHtml[i] } : {}),
    })),
    ...(withHtml ? { html_origin: HTML_ORIGIN } : {}),
    ...(leftOut.length > 0
      ? {
          left_out: {
            reason: `The bodies of this thread are over ${THREAD_BODY_BUDGET_CHARS} characters together, so the oldest are left out.`,
            message_ids: leftOut,
            read_with:
              bodyFormat === "text" ? "gmail_read, with each message_id and text_only" : `gmail_read, with each message_id and format ${bodyFormat}`,
          },
        }
      : {}),
  });
}

/** How many messages.get a search or list has in flight at once. */
export const LIST_READ_CONCURRENCY = 10;

/** gmail_search and gmail_list. Without `paged` or `page_token` the answer is
 * what it always was: a bare list of rows, or the sentence "No messages
 * found." when nothing matched. With either, it is one object whatever
 * matched: count, messages, has_more, next_page_token (null on the last
 * page), result_size_estimate (Gmail's estimate of the whole match).
 * `view: "ids"` answers each row's id and threadId from the list call alone;
 * otherwise each row is read with format metadata, at most ten at a time. */
async function fetchMessageList(
  client: GwsClient,
  tool: string,
  args: Record<string, unknown>,
  listParams: Record<string, unknown>
) {
  // An empty page_token is no page token: a caller echoing back a missing
  // next_page_token as "" gets the answer it would get with it left out, and
  // Gmail is never sent pageToken "".
  const pageToken = typeof args.page_token === "string" && args.page_token.trim() !== "" ? args.page_token : undefined;
  if (args.paged === false && pageToken !== undefined) {
    throw new Error(`${tool}: page_token answers the paged shape, so it cannot be sent with paged: false. Leave paged out, or set it true.`);
  }
  const paged = args.paged === true || pageToken !== undefined;
  const result = await client.api("gmail", "users.messages", "list", {
    params: {
      userId: "me",
      ...listParams,
      maxResults: (args.max_results as number) || 10,
      ...(pageToken !== undefined ? { pageToken } : {}),
      ...(args.include_spam_trash === true ? { includeSpamTrash: true } : {}),
    },
  });
  const listed = (result.data ?? {}) as {
    messages?: { id: string; threadId?: string }[];
    nextPageToken?: string;
    resultSizeEstimate?: number;
  };
  const messages = listed.messages ?? [];
  if (!paged && messages.length === 0) {
    return jsonResponse("No messages found.");
  }
  const rows =
    args.view === "ids"
      ? messages.map((m) => ({ id: m.id, threadId: m.threadId }))
      : await mapLimited(messages, LIST_READ_CONCURRENCY, async (m) => {
          const d = await client.api("gmail", "users.messages", "get", {
            // NOTE: no metadataHeaders filter. A comma-joined value matches no
            // header name and silently returns zero headers; an array would be
            // sent as a repeated key by the pinned gws CLI (SCRUM-178), but plain
            // metadata format already returns every header, and we flatten to
            // the few we need below, so there is nothing to gain by filtering.
            params: { userId: "me", id: m.id, format: "metadata" },
          });
          const msg = d.data as GmailMessage;
          // cc follows the keys rows always had, so none of them moves.
          return { ...flattenMessage(msg), cc: getHeader(msg, "Cc") };
        });
  if (!paged) return jsonResponse(rows);
  return jsonResponse({
    count: rows.length,
    messages: rows,
    has_more: Boolean(listed.nextPageToken),
    next_page_token: listed.nextPageToken ?? null,
    result_size_estimate: listed.resultSizeEstimate ?? rows.length,
  });
}

/** A Gmail label as the API returns it. */
export interface GmailLabel {
  id: string;
  name: string;
  type?: string;
}

/** Find a label by its display name. Used to recover the label a create call
 * made when the API answers with an empty body. */
/** Gmail refuses a duplicate label name with a 409 whose reason reads
 * "Label name exists or conflicts"; the CLI surfaces that text, or the
 * status, or both. Anything else is a different refusal. */
function isLabelExistsError(err: unknown): boolean {
  const text = err instanceof Error ? err.message : String(err);
  return /\b409\b|already exists|name exists|conflict/i.test(text);
}

async function findLabelByName(
  client: GwsClient,
  name: string
): Promise<GmailLabel | undefined> {
  const result = await client.api("gmail", "users.labels", "list", {
    params: { userId: "me" },
  });
  const data = result.data as { labels?: GmailLabel[] } | undefined;
  return (data?.labels ?? []).find((label) => label.name === name);
}

/** Apply a label modification to one message or a batch of them. Shared by
 * gmail_mark_read and gmail_label_message, which build different bodies (see
 * their cases) but issue the same call. */
/** One batchModify request carries at most this many ids (Google's limit). */
const BATCH_MODIFY_MAX = 1000;

async function modifyMessageLabels(
  client: GwsClient,
  args: Record<string, unknown>,
  body: Record<string, unknown>
) {
  const ids = args.message_ids as string[] | undefined;
  if (ids?.length) {
    if (ids.length > BATCH_MODIFY_MAX) {
      throw new Error(
        `message_ids carries ${ids.length} ids; one call takes at most ${BATCH_MODIFY_MAX}. Split the batch.`
      );
    }
    // SCRUM-233: one request for the whole batch, and a per-message outcome
    // either way. batchModify answers with an empty body on success and
    // refuses the WHOLE request when any id is bad, so on a refusal each id
    // is modified on its own and reported, which is what makes a partial
    // batch visible instead of a silent all-or-nothing.
    let results: Array<{ id: string; ok: boolean; error?: string }>;
    try {
      await client.api("gmail", "users.messages", "batchModify", {
        params: { userId: "me" },
        jsonBody: { ids, ...body },
      });
      results = ids.map((id) => ({ id, ok: true }));
    } catch {
      results = [];
      for (const id of ids) {
        try {
          await client.api("gmail", "users.messages", "modify", {
            params: { userId: "me", id },
            jsonBody: body,
          });
          results.push({ id, ok: true });
        } catch (err) {
          results.push({ id, ok: false, error: err instanceof Error ? err.message : String(err) });
        }
      }
    }
    const modified = results.filter((r) => r.ok).length;
    return jsonResponse({ modified, failed: results.length - modified, ids, results, ...body });
  }

  if (!args.message_id) {
    throw new Error("Provide either message_id or message_ids");
  }
  const result = await client.api("gmail", "users.messages", "modify", {
    params: { userId: "me", id: args.message_id },
    jsonBody: body,
  });
  const data = result.data as { id?: string } | undefined;
  // modify can also answer with an empty body; say what was applied rather
  // than returning nothing.
  return jsonResponse(data?.id ? data : { id: args.message_id, ...body });
}

/** Every send tool's response carries the signature outcome, so a caller can
 * tell an applied signature from a missing one from a failed lookup. */
function sentResponse(
  data: unknown,
  signature: SignatureState,
  report?: ReportEntry[],
  extra: Record<string, unknown> = {}
) {
  const base = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
  return jsonResponse(withReport({ ...base, signature, ...extra }, report));
}

/** Sign the body for the CLI helpers that have ONE body slot (+reply,
 * +forward). When a signature promotes a plain note to HTML, the HTML is what
 * goes out with --html and the CLI quotes the original beneath it, which is
 * how the signature lands above the quoted message rather than below it. */
/** Sign a reply/forward body and hand back the BODIES, not CLI flags.
 *
 * It used to return `{ body, html: true }` for the CLI helper, which forced a
 * signed reply down a single-part text/html composer and cost it its plain
 * alternative. The caller now builds multipart/alternative from both of these,
 * so `unsignedHtml` matters: it is what the plain part is derived from, so the
 * signature can never reach it. */
async function signSingleSlotBody(
  client: GwsClient,
  toolName: string,
  args: Record<string, unknown>,
  opts?: { requireBody?: boolean },
  links: Resolved["links"] = []
): Promise<{
  body?: string;
  html?: string;
  unsignedHtml?: string;
  state: SignatureState;
}> {
  assertBodyContract(toolName, args, opts);

  const body = args.body as string | undefined;
  const html = args.html_body as string | undefined;
  const signed = await applySignature(
    client,
    args,
    withLinks(html !== undefined ? { html } : { body: body ?? "" }, links)
  );
  return {
    body: signed.body,
    html: signed.html,
    unsignedHtml: signed.unsignedHtml,
    state: signed.state,
  };
}

/** Send a draft, signing the MIME Gmail already stored for it.
 *
 * Nothing here may cost the user their send. A shape we will not rewrite, a
 * signature we cannot read, or a draft too large to rewrite on a shared
 * event loop all fall through to sending the draft exactly as it stands, with the
 * reason in the response. If the update lands and the send then fails, a
 * retry finds the signature already there and does not add a second one. */
async function sendDraft(client: GwsClient, args: Record<string, unknown>) {
  const draftId = args.draft_id as string;
  const send = async (signature: SignatureState) => {
    const result = await client.api("gmail", "users.drafts", "send", {
      params: { userId: "me" },
      jsonBody: { id: draftId },
    });
    return sentResponse(result.data, signature);
  };

  if (suppressionRequested(args.signature)) return send("suppressed");

  // Nothing below may cost the user their send, so every failure falls
  // through to sending the draft as it stands. A get we cannot complete is
  // reported `unavailable` — we could not read what we needed, the same
  // family as a failed signature lookup — while a shape or a rewrite we
  // decline is `skipped_unsupported_draft`.
  let message: { raw?: string; threadId?: string } | undefined;
  try {
    const existing = await client.api("gmail", "users.drafts", "get", {
      params: { userId: "me", id: draftId, format: "raw" },
    });
    message = (existing.data as { message?: { raw?: string; threadId?: string } } | undefined)
      ?.message;
  } catch {
    return send("unavailable");
  }
  if (!message?.raw) return send("skipped_unsupported_draft");

  // A Gmail draft can be written from an alias, so the signature comes from
  // the sendAs entry matching the draft's own From header.
  const sig = await lookupSignature(client, draftFromHeader(message.raw));
  if (!sig.ok) return send(sig.state);

  // Wrapped because the guarantee above is that NOTHING here costs the user
  // their send, and a guarantee that rests on "this function cannot throw" is
  // an argument rather than a control.
  let rewritten: ReturnType<typeof signDraftRaw>;
  try {
    rewritten = signDraftRaw(message.raw, sig);
  } catch {
    return send("skipped_unsupported_draft");
  }
  if (rewritten.state !== "applied" || !rewritten.raw) return send(rewritten.state);

  const updateBody: Record<string, unknown> = { raw: rewritten.raw };
  if (message.threadId) updateBody.threadId = message.threadId;

  try {
    if (rewritten.raw.length > DRAFT_SIGN_MAX_CHARS) {
      // A draft carrying files (SCRUM-279) goes back as media, not as a JSON
      // string the size of every file it holds.
      const bytes = Buffer.from(rewritten.raw, "base64url");
      await client.upload("gmail", "users.drafts", "update", {
        params: { userId: "me", id: draftId },
        metadata: message.threadId ? { message: { threadId: message.threadId } } : {},
        contentType: "message/rfc822",
        source: (async function* () {
          yield bytes;
        })(),
      });
    } else {
      await client.api("gmail", "users.drafts", "update", {
        params: { userId: "me", id: draftId },
        jsonBody: { message: updateBody },
      });
    }
  } catch {
    // Gmail refused our rewrite. The draft is untouched on the server, so
    // send what the user actually wrote rather than failing their send.
    return send("skipped_unsupported_draft");
  }
  return send("applied");
}

/** The original message a reply or forward is built from.
 *
 * Read through the API rather than left to the CLI helper: the helper accepts
 * ONE body and a boolean --html, so it can emit text/plain OR a single
 * text/html part and never both, which is why a signed reply used to lose its
 * plain alternative. Composing here is what makes multipart/alternative
 * possible on every send path. */
/** Every part of a message that carries a filename: what a forward carries
 * along (SCRUM-279). Parts without one are the message's own text. */
function filenameParts(messageId: string, part: GmailPart | undefined, out: OriginalPart[] = []): OriginalPart[] {
  if (!part) return out;
  if (part.filename && (part.body?.attachmentId || part.body?.data)) {
    out.push({
      messageId,
      filename: part.filename,
      mimeType: part.mimeType,
      size: part.body?.size,
      attachmentId: part.body?.attachmentId,
      data: part.body?.attachmentId ? undefined : part.body?.data,
      contentId: part.headers?.find((h) => h.name.toLowerCase() === "content-id")?.value,
    });
  }
  for (const p of part.parts ?? []) filenameParts(messageId, p, out);
  return out;
}

async function fetchOriginal(
  client: GwsClient,
  messageId: string
): Promise<{ original: OriginalMessage; threadId?: string; parts: OriginalPart[] }> {
  const result = await client.api("gmail", "users.messages", "get", {
    params: { userId: "me", id: messageId, format: "full" },
  });
  const message = result.data as GmailMessage;
  const header = (name: string) => getHeader(message, name) ?? "";
  const decode = (mime: string) => {
    const part = findPart(message.payload, mime);
    return part?.body?.data
      ? Buffer.from(part.body.data, "base64url").toString("utf-8")
      : undefined;
  };
  return {
    threadId: message.threadId,
    parts: filenameParts(messageId, message.payload),
    original: {
      from: header("From"),
      replyTo: header("Reply-To") || undefined,
      to: header("To") || undefined,
      cc: header("Cc") || undefined,
      // Gmail labels a message SENT only when this account sent it.
      selfSent: message.labelIds?.includes("SENT") ?? false,
      date: header("Date"),
      subject: header("Subject"),
      messageId: header("Message-ID") || header("Message-Id"),
      references: header("References") || undefined,
      plain: decode("text/plain"),
      html: decode("text/html"),
    },
  };
}

/** gmail_send and gmail_create_draft with attachments. Drive metadata is
 * read before signing, because links go into the note above the signature;
 * every refusal (shape, size, a missing or folder id) lands before the
 * signature lookup and before any byte is fetched. */
async function sendWithAttachments(
  client: GwsClient,
  toolName: string,
  args: Record<string, unknown>,
  entries: ParsedEntry[],
  /** gmail_send's thread_id, read alongside the Drive metadata. */
  threadId?: string
) {
  const bodies = resolveBody(toolName, args);
  const headers = composeHeaders(args);
  const [resolved, joined] = await Promise.all([
    resolveAttachments(client, entries),
    threadId ? threadJoin(client, threadId, args) : Promise.resolve(undefined),
  ]);
  const signed = await applySignature(client, args, withLinks(bodies, resolved.links));
  const delivery: Delivery = toolName === "gmail_send" ? { kind: "send", threadId: joined?.threadId } : { kind: "draft_create" };
  const data = await deliver(client, delivery, [...headers, ...(joined?.headers ?? [])], composeBodies(signed), resolved.files);
  return toolName === "gmail_send"
    ? sentResponse(data, signed.state, resolved.report, threadReport(joined))
    : draftResponse(data, signed.state, resolved.report);
}

/** gmail_create_draft with reply_to_message_id: a draft built as gmail_reply
 * builds a reply, by the same functions, so the two cannot drift. It is
 * written, never sent. */
async function replyDraft(client: GwsClient, args: Record<string, unknown>, supplied?: ReadonlyMap<number, SuppliedAttachment>) {
  const tool = "gmail_create_draft";
  const messageId = args.reply_to_message_id;
  if (typeof messageId !== "string" || !GMAIL_ID.test(messageId)) {
    throw new Error(`${tool}: reply_to_message_id must be a Gmail message ID of letters, digits, _ and -. Nothing was written.`);
  }
  if (args.subject !== undefined && args.subject !== null) {
    throw new Error(
      `${tool}: a reply draft is titled Re: and the subject of the message it replies to, so subject is not taken with reply_to_message_id. Nothing was written.`
    );
  }
  const given = givenReplyRecipients(tool, args);
  const bodies = resolveBody(tool, args);
  const entries = parseAttachments(args.attachments, supplied);
  let signed: Awaited<ReturnType<typeof applySignature>>;
  let fetched: Awaited<ReturnType<typeof fetchOriginal>>;
  let resolved: Resolved | undefined;
  if (entries.length === 0) {
    [signed, fetched] = await Promise.all([applySignature(client, args, bodies), fetchOriginal(client, messageId)]);
  } else {
    [resolved, fetched] = await Promise.all([resolveAttachments(client, entries), fetchOriginal(client, messageId)]);
    signed = await applySignature(client, args, withLinks(bodies, resolved.links));
  }
  const { original, threadId } = fetched;
  const addressing = await addressReply(client, original, args, given);
  const { headers, report } = replyEnvelope(original, addressing, given);
  const data = await deliver(client, { kind: "draft_create", threadId }, headers, replyBodiesFor(original, signed, bodies.html), resolved?.files ?? []);
  return draftResponse(data, signed.state, resolved?.report, { ...report, in_reply_to: messageId });
}

/** A body part of a stored message: the first part of the type that is not
 * an attached file. Undefined when there is none, or when Gmail answered it
 * by reference rather than inline. */
function storedBodyPart(part: GmailPart | undefined, mimeType: string): string | undefined {
  if (!part || part.filename) return undefined;
  if (part.mimeType === mimeType && part.body?.data && !part.body.attachmentId) {
    return Buffer.from(part.body.data, "base64url").toString("utf-8");
  }
  for (const p of part.parts ?? []) {
    const found = storedBodyPart(p, mimeType);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** gmail_update_draft with merge: read the stored draft, keep every field
 * the call does not pass, and write it back whole (Gmail has no partial
 * update). An empty cc or bcc clears it; to and subject cannot be emptied.
 * With no body given, the stored pair goes back as it was and no signature
 * is looked up. With no attachments given, the stored files go back through
 * the same original-parts path a forward uses, inline images included. */
async function mergeDraft(client: GwsClient, args: Record<string, unknown>, supplied?: ReadonlyMap<number, SuppliedAttachment>) {
  const tool = "gmail_update_draft";
  for (const [key, header] of [["to", "To"], ["subject", "Subject"]] as const) {
    if (typeof args[key] === "string" && (args[key] as string).trim() === "") {
      throw new Error(`${tool}: ${key} cannot be emptied in a merge; leave it out to keep the draft's ${header}. Nothing was written.`);
    }
  }
  const threadArg = typeof args.thread_id === "string" && args.thread_id !== "" ? args.thread_id : undefined;
  const entries = parseAttachments(args.attachments, supplied);
  const attachmentsGiven = args.attachments !== undefined && args.attachments !== null;
  const bodyGiven = args.body !== undefined || args.html_body !== undefined;

  const stored = await client.api("gmail", "users.drafts", "get", {
    params: { userId: "me", id: args.draft_id, format: "full" },
  });
  const message = ((stored.data ?? {}) as { message?: GmailMessage }).message ?? {};
  const kept: string[] = [];
  const field = (key: "to" | "cc" | "bcc" | "subject", header: string): string => {
    if (typeof args[key] === "string") return args[key] as string;
    const value = singleLine(getHeader(message, header) ?? "");
    if (value !== "") kept.push(key);
    return value;
  };
  const merged = { to: field("to", "To"), cc: field("cc", "Cc"), bcc: field("bcc", "Bcc"), subject: field("subject", "Subject") };
  if (merged.to.trim() === "") {
    throw new Error(`${tool}: the draft has no To and none was given, so there is no one to address it to. Pass to. Nothing was written.`);
  }

  let resolved: Resolved | undefined;
  let carriedFiles = false;
  if (attachmentsGiven) {
    if (entries.length > 0) resolved = await resolveAttachments(client, entries);
  } else {
    const parts = filenameParts(message.id ?? "", message.payload);
    if (parts.length > 0) {
      resolved = await resolveAttachments(client, [], parts);
      carriedFiles = true;
    }
  }

  let composed: { plain: string; html?: string };
  let state: SignatureState;
  if (bodyGiven) {
    const signed = await applySignature(client, args, withLinks(resolveBody(tool, args), resolved?.links ?? []));
    composed = composeBodies(signed);
    state = signed.state;
  } else {
    if ((resolved?.links.length ?? 0) > 0) {
      throw new Error(
        `${tool}: Google Docs, Sheets, and Slides passed by id go into the body as links, and a merge with no body keeps the stored body as it is. Pass body or html_body with them, or send them as files with "as". Nothing was written.`
      );
    }
    const plain = storedBodyPart(message.payload, "text/plain");
    const html = storedBodyPart(message.payload, "text/html");
    if (plain === undefined && html === undefined) {
      throw new Error(`${tool}: the draft's body could not be read to keep. Pass body or html_body. Nothing was written.`);
    }
    composed = html === undefined ? { plain: plain as string } : { plain: plain ?? derivePlain(html), html };
    state = "unchanged";
    kept.push("body");
  }

  const threading = [
    ...(getHeader(message, "In-Reply-To") ? [`In-Reply-To: ${singleLine(getHeader(message, "In-Reply-To") as string)}`] : []),
    ...(getHeader(message, "References") ? [`References: ${singleLine(getHeader(message, "References") as string)}`] : []),
  ];
  if (threading.length > 0) kept.push("threading");
  const threadId = threadArg ?? message.threadId;
  if (!threadArg && message.threadId) kept.push("thread");
  if (carriedFiles) kept.push("attachments");

  const data = await deliver(
    client,
    { kind: "draft_update", draftId: args.draft_id as string, threadId },
    [...composeHeaders(merged), ...threading],
    composed,
    resolved?.files ?? []
  );
  return draftResponse(data, state, resolved?.report, { merged: true, kept });
}

/** gmail_get_draft: one draft, read in full once, answered as the text view
 * of gmail_read answers a message, with the draft's own ids first and Bcc,
 * which a draft keeps. A header the draft lacks is null, so every answer has
 * the same keys. */
async function getDraft(client: GwsClient, args: Record<string, unknown>) {
  const tool = "gmail_get_draft";
  if (typeof args.draft_id !== "string" || !GMAIL_ID.test(args.draft_id)) {
    throw new Error(`${tool}: draft_id must be a Gmail draft ID of letters, digits, _ and -, as gmail_list_drafts lists it.`);
  }
  const format = (args.format ?? "text") as BodyFormat | "metadata";
  const result = await client.api("gmail", "users.drafts", "get", {
    params: { userId: "me", id: args.draft_id, format: "full" },
  });
  const draft = (result.data ?? {}) as { id?: string; message?: GmailMessage };
  const msg = draft.message ?? {};
  const header = (name: string) => getHeader(msg, name) ?? null;
  const answer: Record<string, unknown> = {
    draft_id: draft.id ?? args.draft_id,
    message_id: msg.id,
    thread_id: msg.threadId,
    to: header("To"),
    cc: header("Cc"),
    bcc: header("Bcc"),
    subject: header("Subject"),
  };
  if (format === "metadata") answer.snippet = msg.snippet ?? "";
  else answer.body = extractTextBody(msg.payload, format === "text_with_links");
  answer.attachments = listAttachments(msg.payload);
  if (format === "html") {
    answer.html_body = extractHtmlBody(msg.payload);
    answer.html_origin = HTML_ORIGIN;
  }
  return jsonResponse(answer);
}

export async function handleGmail(
  client: GwsClient,
  toolName: string,
  args: Record<string, unknown>,
  /** Files the gateway resolved from file references among `attachments`,
   * by entry index; only the consume route passes them (SCRUM-437). */
  supplied?: ReadonlyMap<number, SuppliedAttachment>
) {
  switch (toolName) {
    case "gmail_send": {
      assertHeadersSingleLine(args);
      const threadId = threadIdArg(toolName, args);
      const entries = parseAttachments(args.attachments, supplied);
      if (entries.length > 0) return sendWithAttachments(client, toolName, args, entries, threadId);
      // The signature is applied to the RESOLVED body, before anything builds
      // MIME, so no send path can be reached without it having been offered.
      // The thread, when one is named, is read alongside the signature.
      const [signed, joined] = await Promise.all([
        applySignature(client, args, resolveBody(toolName, args)),
        threadId ? threadJoin(client, threadId, args) : Promise.resolve(undefined),
      ]);
      // Every send goes out as raw MIME built here. The gws CLI helper used to
      // carry plain ASCII sends and emitted a single text/html part with no
      // fallback once HTML was involved; it is off every send path now, so the
      // wire shape no longer depends on which branch a call happened to take,
      // and header encoding (SCRUM-249) is this module's on every route.
      const result = await client.api("gmail", "users.messages", "send", {
        params: { userId: "me" },
        jsonBody: joined
          ? { raw: renderRaw([...composeHeaders(args), ...joined.headers], composeBodies(signed)), threadId: joined.threadId }
          : { raw: buildRawMessage(toolName, args, signed) },
      });
      return sentResponse(result.data, signed.state, undefined, threadReport(joined));
    }

    case "gmail_reply": {
      // Composing here puts reply on the same raw header path as gmail_send,
      // so it needs the same guard. encodeAddressHeader is NOT a defence: it
      // returns a value containing CRLF verbatim.
      assertHeadersSingleLine(args);
      assertBodyContract(toolName, args, { requireBody: true });
      const given = givenReplyRecipients(toolName, args);
      const entries = parseAttachments(args.attachments, supplied);
      let signed: Awaited<ReturnType<typeof signSingleSlotBody>>;
      let fetched: Awaited<ReturnType<typeof fetchOriginal>>;
      let resolved: Resolved | undefined;
      if (entries.length === 0) {
        // Independent: the signature lookup reads the account's sendAs, the
        // fetch reads the message being replied to, and neither needs the
        // other's result. Issued together, they cost one round trip instead of
        // two. Both contract asserts ran above, so a bad call still costs none.
        [signed, fetched] = await Promise.all([
          signSingleSlotBody(client, toolName, args, { requireBody: true }),
          fetchOriginal(client, args.message_id as string),
        ]);
      } else {
        // Links go into the note before the signature, so the Drive metadata
        // is read (alongside the original) before signing.
        [resolved, fetched] = await Promise.all([
          resolveAttachments(client, entries),
          fetchOriginal(client, args.message_id as string),
        ]);
        signed = await signSingleSlotBody(client, toolName, args, { requireBody: true }, resolved.links);
      }
      const { original, threadId } = fetched;
      // Reply all leaves the account's own addresses out, which takes the
      // account's send-as list. Read only then: a plain reply needs no
      // address but the ones on the original.
      const addressing = await addressReply(client, original, args, given);
      // The caller's own statement of who this should reach, checked before
      // anything is composed or sent: everyone it would reach, Bcc included.
      assertExpectedRecipients(addressing, args.expected_to, Boolean(given.to || given.cc || given.bcc));
      const bodies = replyBodiesFor(original, signed, args.html_body as string | undefined);
      // Where it went is part of the answer: a Reply-To can name someone
      // other than the sender, and the caller should see that it did.
      // A reply that did not reach the original's sender says so, and names
      // the sender it left out.
      const { headers, report: sentTo } = replyEnvelope(original, addressing, given);
      if (resolved) {
        const data = await deliver(client, { kind: "send", threadId }, headers, { plain: bodies.plain, html: bodies.html }, resolved.files);
        return sentResponse(data, signed.state, resolved.report, sentTo);
      }
      const result = await client.api("gmail", "users.messages", "send", {
        params: { userId: "me" },
        jsonBody: {
          raw: renderMultipartAlternative(headers, bodies.plain, bodies.html),
          ...(threadId ? { threadId } : {}),
        },
      });
      return sentResponse(result.data, signed.state, undefined, sentTo);
    }

    case "gmail_forward": {
      assertHeadersSingleLine(args);
      assertBodyContract(toolName, args);
      const entries = parseAttachments(args.attachments, supplied);
      const carry = !suppressionRequested(args.include_original_attachments);
      let signed: Awaited<ReturnType<typeof signSingleSlotBody>>;
      let fetched: Awaited<ReturnType<typeof fetchOriginal>>;
      let resolved: Resolved | undefined;
      if (entries.length === 0) {
        [signed, fetched] = await Promise.all([
          signSingleSlotBody(client, toolName, args),
          fetchOriginal(client, args.message_id as string),
        ]);
        // The original's own files come along unless the caller opted out.
        // No Drive entries means no links, so signing first changes nothing.
        if (carry && fetched.parts.length > 0) resolved = await resolveAttachments(client, [], fetched.parts);
      } else {
        const fetching = fetchOriginal(client, args.message_id as string);
        resolved = await resolveAttachments(
          client,
          entries,
          fetching.then((f) => (carry ? f.parts : []))
        );
        fetched = await fetching;
        signed = await signSingleSlotBody(client, toolName, args, undefined, resolved.links);
      }
      const { original } = fetched;
      const to = args.to as string;
      // cc and bcc are written as gmail_send writes them; an empty one is none.
      const cc = typeof args.cc === "string" && args.cc !== "" ? args.cc : undefined;
      const bcc = typeof args.bcc === "string" && args.bcc !== "" ? args.bcc : undefined;
      const sentTo = { to, ...(cc ? { cc } : {}), ...(bcc ? { bcc } : {}) };
      const note = signed.body ?? "";
      const noteHtml = signed.html ?? plainToHtml(note);
      const originalPlain = originalPlainText(original);
      const originalHtml = originalHtmlBody(original);
      const headers = [
        `To: ${encodeAddressHeader(to)}`,
        ...(cc ? [`Cc: ${encodeAddressHeader(cc)}`] : []),
        ...(bcc ? [`Bcc: ${encodeAddressHeader(bcc)}`] : []),
        `Subject: ${encodeHeaderValue(forwardSubject(original.subject))}`,
        ...threadHeaders(original),
      ];
      const plain = [note, "", forwardPlainBlock(original, to, originalPlain)].join("\n");
      const html = `${noteHtml}<br>\n${forwardHtmlBlock(original, to, originalHtml)}`;
      if (resolved) {
        const data = await deliver(client, { kind: "send" }, headers, { plain, html }, resolved.files);
        return sentResponse(data, signed.state, resolved.report, sentTo);
      }
      const result = await client.api("gmail", "users.messages", "send", {
        params: { userId: "me" },
        jsonBody: { raw: renderMultipartAlternative(headers, plain, html) },
      });
      return sentResponse(result.data, signed.state, undefined, sentTo);
    }

    case "gmail_read": {
      const format = args.format as "full" | BodyFormat | undefined;
      const maxBodyChars = args.max_body_chars as number | undefined;
      if (format === "full" && (args.text_only === true || maxBodyChars !== undefined)) {
        throw new Error(
          'gmail_read: format "full" answers Gmail\'s message JSON, and text_only and max_body_chars ask for the text view. Send one or the other.'
        );
      }
      const result = await client.api("gmail", "users.messages", "get", {
        params: {
          userId: "me",
          id: args.message_id,
          format: "full",
        },
      });
      // No format: text_only or max_body_chars choose the text view, as before.
      const view: "full" | BodyFormat = format ?? (args.text_only || maxBodyChars !== undefined ? "text" : "full");
      if (view === "full") {
        return jsonResponse(result.data);
      }

      const msg = result.data as GmailMessage;
      const cut = (text: string) => (maxBodyChars !== undefined ? truncate(text, maxBodyChars) : text);
      const answer: Record<string, unknown> = {
        ...flattenMessage(msg),
        cc: getHeader(msg, "Cc"),
        body: cut(extractTextBody(msg.payload, view === "text_with_links")),
        attachments: listAttachments(msg.payload),
      };
      if (view === "html") {
        const html = extractHtmlBody(msg.payload);
        answer.html_body = html === null ? null : cut(html);
        answer.html_origin = HTML_ORIGIN;
      }
      return jsonResponse(answer);
    }

    case "gmail_read_thread":
      return readThread(client, args);

    case "gmail_search":
      return fetchMessageList(client, toolName, args, { q: args.query });

    case "gmail_list":
      return fetchMessageList(client, toolName, args, { labelIds: (args.label as string) || "INBOX" });

    case "gmail_save_attachment_to_drive": {
      // The transport owns how the bytes move: decoded as they stream in and
      // uploaded in bounded chunks, never through the conversation.
      const uploaded = await client.gmailAttachmentToDrive({
        messageId: args.message_id as string,
        attachmentId: args.attachment_id as string,
        name: args.filename as string,
        parent: args.parent_folder_id as string | undefined,
      });
      return jsonResponse(uploaded.data);
    }

    case "gmail_create_draft": {
      // Same order as gmail_send: refuse a bad header before the lookup costs
      // a call, sign the RESOLVED body, then build MIME from what came back.
      assertHeadersSingleLine(args);
      if (args.reply_to_message_id !== undefined && args.reply_to_message_id !== null) return replyDraft(client, args, supplied);
      if (args.reply_all !== undefined && args.reply_all !== null) {
        throw new Error(`${toolName}: reply_all is taken only with reply_to_message_id, which names the message the draft replies to. Nothing was written.`);
      }
      requireFields(toolName, args, ["to", "subject"], ["to", "subject"]);
      const entries = parseAttachments(args.attachments, supplied);
      if (entries.length > 0) return sendWithAttachments(client, toolName, args, entries);
      const signed = await applySignature(client, args, resolveBody(toolName, args));
      const result = await client.api("gmail", "users.drafts", "create", {
        params: { userId: "me" },
        jsonBody: { message: { raw: buildRawMessage(toolName, args, signed) } },
      });
      return draftResponse(result.data, signed.state);
    }

    case "gmail_update_draft": {
      assertHeadersSingleLine(args);
      if (args.merge === true) return mergeDraft(client, args, supplied);
      requireFields(toolName, args, ["to", "subject"], ["draft_id", "to", "subject"]);
      const entries = parseAttachments(args.attachments, supplied);
      const bodies = resolveBody(toolName, args);
      const threadOf = () =>
        args.thread_id
          ? Promise.resolve(args.thread_id as string)
          : client
              .api("gmail", "users.drafts", "get", {
                params: { userId: "me", id: args.draft_id, format: "metadata" },
              })
              .then((existing) => (existing.data as { message?: { threadId?: string } })?.message?.threadId);
      if (entries.length > 0) {
        const [resolved, threadId] = await Promise.all([resolveAttachments(client, entries), threadOf()]);
        const signed = await applySignature(client, args, withLinks(bodies, resolved.links));
        const data = await deliver(
          client,
          { kind: "draft_update", draftId: args.draft_id as string, threadId },
          composeHeaders(args),
          composeBodies(signed),
          resolved.files
        );
        return draftResponse(data, signed.state, resolved.report);
      }
      // Independent: the signature lookup reads the account's sendAs, the get
      // reads the draft's thread, and neither needs the other's result.
      const [signed, existingThreadId] = await Promise.all([applySignature(client, args, bodies), threadOf()]);

      const message: Record<string, unknown> = { raw: buildRawMessage(toolName, args, signed) };
      if (existingThreadId) message.threadId = existingThreadId;

      const result = await client.api("gmail", "users.drafts", "update", {
        params: { userId: "me", id: args.draft_id },
        jsonBody: { message },
      });
      return draftResponse(result.data, signed.state);
    }

    case "gmail_send_draft":
      return sendDraft(client, args);

    case "gmail_get_draft":
      return getDraft(client, args);

    case "gmail_delete_draft": {
      await client.api("gmail", "users.drafts", "delete", {
        params: { userId: "me", id: args.draft_id },
      });
      return jsonResponse({ deleted: true, draft_id: args.draft_id });
    }

    case "gmail_mark_read": {
      const addLabels = args.add_labels as string[] | undefined;
      const removeLabels = args.remove_labels as string[] | undefined;
      const body: Record<string, unknown> = {};
      if (addLabels?.length) body.addLabelIds = addLabels;
      if (removeLabels?.length) body.removeLabelIds = removeLabels;
      // The read-state tool's default, and ONLY a default (SCRUM-368): with
      // no label named at all, mark read. A caller who names labels gets
      // exactly those. The default used to apply whenever remove_labels was
      // empty, so add_labels alone also marked the mail read, and
      // add_labels ["UNREAD"] added and removed UNREAD in one request.
      if (!addLabels?.length && !removeLabels?.length) body.removeLabelIds = ["UNREAD"];
      return modifyMessageLabels(client, args, body);
    }

    case "gmail_label_message": {
      const addLabels = args.add_labels as string[] | undefined;
      const removeLabels = args.remove_labels as string[] | undefined;
      // No default here on purpose: this tool exists to change labels, and
      // silently marking mail read because the caller named no labels would
      // be a side effect nobody asked for.
      if (!addLabels?.length && !removeLabels?.length) {
        throw new Error("Provide add_labels, remove_labels, or both");
      }
      const body: Record<string, unknown> = {};
      if (addLabels?.length) body.addLabelIds = addLabels;
      if (removeLabels?.length) body.removeLabelIds = removeLabels;
      // SCRUM-428: a whole conversation in one call, as Claude's built-in
      // connector does. users.threads.modify applies the change to every
      // message in the thread.
      if (args.thread_id !== undefined) {
        if (args.message_id !== undefined || (args.message_ids as unknown[] | undefined)?.length) {
          throw new Error("Provide thread_id, or message_id / message_ids, not both");
        }
        if (typeof args.thread_id !== "string" || !/^[A-Za-z0-9_-]+$/.test(args.thread_id)) {
          throw new Error("gmail_label_message: thread_id must be a Gmail ID of letters, digits, _ and -.");
        }
        const result = await client.api("gmail", "users.threads", "modify", {
          params: { userId: "me", id: args.thread_id },
          jsonBody: body,
        });
        const thread = (result.data ?? {}) as { id?: string; messages?: { id?: string; labelIds?: string[] }[] };
        const messages = (Array.isArray(thread.messages) ? thread.messages : []).map((m) => ({
          id: m.id,
          labelIds: Array.isArray(m.labelIds) ? m.labelIds : [],
        }));
        return jsonResponse({ thread_id: thread.id ?? args.thread_id, message_count: messages.length, messages });
      }
      return modifyMessageLabels(client, args, body);
    }

    case "gmail_list_filters": {
      const result = await client.api("gmail", "users.settings.filters", "list", {
        params: { userId: "me" },
      });
      // A mailbox with no filters answers with an empty body, which returned
      // as a bare "" — indistinguishable from a failure to the caller. Say
      // "none" in the same shape as "some".
      const data = result.data as { filter?: unknown[] } | string | undefined;
      const filters =
        typeof data === "object" && Array.isArray(data?.filter) ? data.filter : [];
      return jsonResponse({ count: filters.length, filters });
    }

    case "gmail_create_label": {
      // Checked before any request: a color off Gmail's palette is refused
      // here, with the palette, rather than by Gmail after the call.
      const color = labelColor(toolName, args);
      const settings: Record<string, unknown> = {};
      if (args.label_list_visibility !== undefined) settings.labelListVisibility = args.label_list_visibility;
      if (args.message_list_visibility !== undefined) settings.messageListVisibility = args.message_list_visibility;
      if (color) settings.color = color;
      // Only a call that asked for settings is told whether they took, so an
      // old call's answer is what it was.
      const applied = (value: boolean) => (Object.keys(settings).length > 0 ? { settings_applied: value } : {});
      let result;
      try {
        result = await client.api("gmail", "users.labels", "create", {
          params: { userId: "me" },
          jsonBody: { name: args.name, ...settings },
        });
      } catch (err) {
        // SCRUM-247: a name that is already taken is not a failure, it is
        // the label. Answer with the existing one, marked as found, so a
        // caller can create once per run and never has to list every label
        // first to learn whether one exists. Any other refusal stays an error.
        // An existing label is returned as it is: a color or visibility
        // asked for here is not applied to it (HQ's ruling), and the answer
        // says so.
        if (!isLabelExistsError(err)) throw err;
        const existing = await findLabelByName(client, args.name as string);
        if (!existing) throw err;
        return jsonResponse({ ...existing, existed: true, ...applied(false) });
      }
      // The label is created, but this call can come back with an empty
      // body, which used to be returned verbatim: the tool promised "the
      // created label including its ID" and handed back nothing, breaking
      // the documented create -> filter chain with no way to recover the id
      // short of listing labels by hand. When the id is missing, look it up.
      const created = result.data as { id?: string } | undefined;
      if (created?.id) return jsonResponse({ ...created, ...applied(true) });
      const label = await findLabelByName(client, args.name as string);
      if (!label) {
        throw new Error(
          `Label "${args.name}" was created but could not be read back. ` +
            `Use gmail_list_labels to find its ID.`
        );
      }
      return jsonResponse({ ...label, ...applied(true) });
    }

    case "gmail_list_labels": {
      const result = await client.api("gmail", "users.labels", "list", {
        params: { userId: "me" },
      });
      const data = result.data as { labels?: GmailLabel[] } | undefined;
      const labels = data?.labels ?? [];
      return jsonResponse({ count: labels.length, labels });
    }

    case "gmail_update_label": {
      const color = labelColor(toolName, args);
      const body: Record<string, unknown> = {};
      if (args.name !== undefined) body.name = args.name;
      if (args.label_list_visibility !== undefined) {
        body.labelListVisibility = args.label_list_visibility;
      }
      if (args.message_list_visibility !== undefined) {
        body.messageListVisibility = args.message_list_visibility;
      }
      if (color) body.color = color;
      // The old words, kept for the old call that names nothing to change.
      if (Object.keys(body).length === 0) {
        throw new Error(
          "Provide at least one of name, label_list_visibility or message_list_visibility"
        );
      }
      const result = await client.api("gmail", "users.labels", "patch", {
        params: { userId: "me", id: args.label_id },
        jsonBody: body,
      });
      const updated = result.data as { id?: string } | undefined;
      if (updated?.id) return jsonResponse(updated);
      // Same empty-body shape as create: report what was asked for rather
      // than an empty success.
      return jsonResponse({ id: args.label_id, ...body });
    }

    case "gmail_delete_label": {
      await client.api("gmail", "users.labels", "delete", {
        params: { userId: "me", id: args.label_id },
      });
      return deleteResponse(`Label ${args.label_id}`);
    }

    default:
      throw new Error(`Unknown Gmail tool: ${toolName}`);
  }
}
