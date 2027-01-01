import { wordsOfHtml, wordsOfText } from "./hidden-text";

/**
 * The items in an answer an agent is about to read, each as the words to
 * check. Nothing here sends anything or judges anything.
 *
 * It covers the Google tools whose text anybody can write. `COVERED` has one
 * entry per tool, and `read-items.test.ts` holds it equal to the Google tools
 * `text-sources.ts` classes `anyone`, so a new one fails there until somebody
 * adds it.
 *
 * EVERY TEXT IN AN ANSWER IS READ unless its key is on a short list of keys
 * that hold no words of a stranger's or name the user's own people: ids,
 * links, types, and recipients. A field a plugin adds later is therefore
 * checked from the day it appears.
 */
export type CheckedItem = {
  /** The item's own id at the provider, when it has one. */
  id: string | null;
  /** Who sent or owns it, as the answer names them. */
  sender: string | null;
  /** Its subject, title, or name. */
  title: string | null;
  /** All of its words, the hidden ones too, cut at `MAX_CHECKED_CHARS`. */
  text: string;
  /** Some of the words are hidden from a person. */
  hidden: boolean;
  /** Words past the cut were left out. */
  cut: boolean;
};

export const MAX_CHECKED_CHARS = 250_000;

/** For each tool, the keys its answer may hold a list of items under. A tool
 * with none answers one item. */
const COVERED: Readonly<Record<string, readonly string[]>> = {
  "gws-mcp__calendar_get_event": [],
  "gws-mcp__calendar_list_events": ["events", "items"],
  "gws-mcp__contacts_get": [],
  "gws-mcp__contacts_list": ["connections"],
  "gws-mcp__contacts_search": ["results"],
  "gws-mcp__docs_get": [],
  "gws-mcp__drive_get_file": [],
  "gws-mcp__drive_get_file_permissions": [],
  "gws-mcp__drive_list_recent_files": ["files"],
  "gws-mcp__drive_read_file": [],
  "gws-mcp__drive_search": ["files"],
  "gws-mcp__gmail_get_attachment": [],
  "gws-mcp__gmail_get_draft": [],
  "gws-mcp__gmail_list": ["messages"],
  "gws-mcp__gmail_list_drafts": ["drafts"],
  "gws-mcp__gmail_read": [],
  "gws-mcp__gmail_read_thread": ["messages"],
  "gws-mcp__gmail_search": ["messages"],
  "gws-mcp__sheets_find_rows": [],
  "gws-mcp__sheets_get_metadata": [],
  "gws-mcp__sheets_query": [],
  "gws-mcp__sheets_read": [],
  "gws-mcp__slides_get": [],
  "gws-mcp__tasks_list_tasks": ["items"],
  // Google's own answer, whatever it was asked for.
  "gws-mcp__gws_run": ["messages", "items", "files", "events", "drafts"],
};
export const COVERED_TOOLS: ReadonlySet<string> = new Set(Object.keys(COVERED));

/** Keys whose value is not a stranger's words, or is a person the user's item
 * goes to. */
const NOT_READ: ReadonlySet<string> = new Set(
  [
    "id", "ids", "etag", "kind", "iCalUID", "historyId", "labelIds", "parents", "driveId", "calendarId", "colorId", "recurringEventId", "resourceName", "internalDate", "sha256",
    "threadId", "thread_id", "message_id", "messageId", "draft_id", "attachmentId", "attachment_id", "partId", "part_id", "fileId", "file_id", "documentId", "presentationId", "spreadsheetId", "objectId", "tabId",
    "mimeType", "mime_type", "webViewLink", "link", "htmlLink", "hangoutLink", "iconLink", "selfLink", "nextPageToken", "next_page_token", "nextSyncToken",
    "to", "cc", "bcc", "email", "emailAddress", "html_origin", "text_origin",
  ].map((key) => key.toLowerCase())
);

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string | null => (typeof value === "string" && value.trim() !== "" ? value : null);

const decoded = (data: unknown): string => (typeof data === "string" ? Buffer.from(data, "base64url").toString("utf8") : "");

/** One of a Gmail message's own headers. */
function header(payload: Json, name: string): string | null {
  const headers = Array.isArray(payload.headers) ? payload.headers : [];
  const found = headers.find((h): h is Json => isObject(h) && typeof h.name === "string" && h.name.toLowerCase() === name);
  return text(found?.value);
}

/** Gathers words. What is hidden is kept with the rest: an agent reads both. */
class Gathered {
  private readonly parts: string[] = [];
  private readonly had = new Set<string>();
  hidden = false;

  add(value: string): void {
    const { seen, hidden } = wordsOfText(value);
    if (hidden) this.hidden = true;
    this.keep(seen);
  }
  html(value: string): void {
    const { seen, hidden } = wordsOfHtml(value);
    if (hidden) this.hidden = true;
    this.add(seen);
    this.add(hidden);
  }
  /** The same words twice (a plain part and its HTML twin) are one text. */
  private keep(value: string): void {
    const words = value.trim();
    if (words === "" || this.had.has(words)) return;
    this.had.add(words);
    this.parts.push(words);
  }
  text(): string {
    return this.parts.join("\n");
  }
}

/** How deep an answer is read. Google's own nest far less. */
const MAX_DEPTH = 60;

function gather(value: unknown, into: Gathered, depth = 0): void {
  if (typeof value === "string") return into.add(value);
  if (depth > MAX_DEPTH || typeof value !== "object" || value === null) return;
  if (Array.isArray(value)) {
    for (const entry of value) gather(entry, into, depth + 1);
    return;
  }
  for (const [key, entry] of Object.entries(value)) {
    if (NOT_READ.has(key.toLowerCase())) continue;
    if (key === "payload" && isObject(entry)) gatherMessage(entry, into, depth + 1);
    else if (key === "html_body" && typeof entry === "string") into.html(entry);
    else if (key === "raw" && typeof entry === "string") into.add(decoded(entry));
    else gather(entry, into, depth + 1);
  }
}

/** A Gmail message as Gmail answers it: the words are in encoded parts. */
function gatherMessage(part: Json, into: Gathered, depth: number): void {
  for (const name of ["from", "subject"]) {
    const value = header(part, name);
    if (value) into.add(value);
  }
  if (text(part.filename)) into.add(part.filename as string);
  if (isObject(part.body) && typeof part.body.data === "string") {
    const body = decoded(part.body.data);
    if (part.mimeType === "text/html") into.html(body);
    else if (typeof part.mimeType !== "string" || part.mimeType.startsWith("text/")) into.add(body);
  }
  if (depth < MAX_DEPTH && Array.isArray(part.parts)) for (const p of part.parts) if (isObject(p)) gatherMessage(p, into, depth + 1);
}

function itemOf(value: unknown): CheckedItem {
  const into = new Gathered();
  gather(value, into);
  const all = into.text();
  const item = isObject(value) ? value : {};
  const payload = isObject(item.payload) ? item.payload : isObject(item.message) && isObject(item.message.payload) ? item.message.payload : {};
  const organizer = isObject(item.organizer) ? (text(item.organizer.email) ?? text(item.organizer.displayName)) : text(item.organizer);
  return {
    id: [item.message_id, item.id, item.fileId, item.file_id, item.documentId, item.presentationId, item.spreadsheetId, item.draft_id].map(text).find(Boolean) ?? null,
    sender: text(item.from) ?? header(payload, "from") ?? organizer,
    title: [item.subject, item.summary, item.title, item.name].map(text).find(Boolean) ?? header(payload, "subject"),
    text: all.slice(0, MAX_CHECKED_CHARS),
    hidden: into.hidden,
    cut: all.length > MAX_CHECKED_CHARS,
  };
}

/** The items of a tool's answer, without the ones that hold no words. Empty
 * for a tool that is not covered and for a failed call. */
export function itemsToCheck(tool: string, result: unknown): CheckedItem[] {
  if (!Object.hasOwn(COVERED, tool) || !isObject(result) || result.isError === true || !Array.isArray(result.content)) return [];
  const items: CheckedItem[] = [];
  for (const block of result.content) {
    if (!isObject(block) || block.type !== "text" || typeof block.text !== "string") continue;
    let answer: unknown;
    try {
      answer = JSON.parse(block.text);
    } catch {
      // Words, or an answer cut at the size cap: read as it is.
      answer = block.text;
    }
    const key = isObject(answer) ? COVERED[tool].find((k) => Array.isArray((answer as Json)[k])) : undefined;
    if (Array.isArray(answer)) items.push(...answer.map(itemOf));
    else if (key !== undefined) {
      const { [key]: list, ...rest } = answer as Json;
      // What stands beside the list is somebody's too: a calendar's name.
      items.push(...(list as unknown[]).map(itemOf), { ...itemOf(rest), id: null });
    } else items.push(itemOf(answer));
  }
  return items.filter((item) => item.text !== "");
}
