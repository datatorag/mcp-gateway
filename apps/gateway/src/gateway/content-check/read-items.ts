import { isSentence, wordsOfHtml, wordsOfText } from "./hidden-text";

/**
 * The items in an answer an agent is about to read, each as the words to
 * check. Nothing here sends anything or judges anything.
 *
 * It covers the Google tools whose text anybody can write. `COVERED` has one
 * entry per tool, and `read-items.test.ts` holds it equal to the Google tools
 * `text-sources.ts` classes `anyone`, so a new one fails there until somebody
 * adds it.
 *
 * EVERY TEXT IN AN ANSWER IS READ, whatever its key, so a field a plugin adds
 * later is checked from the day it appears. Two things are left out because
 * they are the user's and not a stranger's words: a short value under a key
 * that holds an id, a link, or a person (`NOT_READ`), and everything after
 * the `?` or `#` of a web address, where sign-in links and passcodes are. A
 * value of several words is read under any key.
 *
 * What is known not to be read is said (`partial`). It is made for a check that
 * marks, not for one that blocks: somebody set on it can still hide words.
 *
 * The input is a stranger's and can be 900,000 characters. Every step goes
 * over it once, forward: no pattern here may try again from an earlier place.
 */
export type CheckedItem = {
  /** The item's own id at the provider, when it has one. */
  id: string | null;
  /** Who sent or owns it, as the answer names them. It can be the user. */
  sender: string | null;
  /** Its subject, title, or name. */
  title: string | null;
  /** All of its words, the hidden ones too, cut at `MAX_CHECKED_CHARS`. */
  text: string;
  /** Some of the words are hidden from a person. */
  hidden: boolean;
  /** Some of it is not in `text`: past the cut, or in a shape not read. */
  partial: boolean;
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
  "gws-mcp__gws_run": ["messages", "threads", "items", "files", "events", "drafts", "comments", "connections", "results"],
};
export const COVERED_TOOLS: ReadonlySet<string> = new Set(Object.keys(COVERED));

const NOT_READ: ReadonlySet<string> = new Set(
  [
    "id", "ids", "etag", "kind", "depth", "iCalUID", "historyId", "labelIds", "parents", "driveId", "calendar", "calendarId", "colorId", "recurringEventId", "resourceName", "internalDate", "sha256",
    "threadId", "thread_id", "message_id", "messageId", "draft_id", "attachmentId", "attachment_id", "partId", "part_id", "fileId", "file_id", "documentId", "presentationId", "spreadsheetId", "objectId", "tabId",
    "mimeType", "mime_type", "webViewLink", "link", "htmlLink", "hangoutLink", "join_link", "iconLink", "selfLink", "contentUri", "sourceUri", "uri", "conferenceData", "nextPageToken", "next_page_token", "nextSyncToken",
    "to", "cc", "bcc", "email", "emailAddress", "emailAddresses", "phoneNumbers", "sendAsEmail", "replyToAddress", "organizer", "creator", "html_origin", "text_origin",
  ].map((key) => key.toLowerCase())
);
/** A key as the lists here spell it. One longer than any of them is on none,
 * and is not read again for every value under it. */
const known = (key: string): string => (key.length > 64 ? "" : key.toLowerCase());
/** Mail headers the servers on the way write, full of words and addresses. */
const ROUTING = /^(?:received|x-received|received-spf|authentication-results|arc-.*|dkim-signature|x-google-.*|x-gm-.*|delivered-to|return-path|list-unsubscribe)$/i;

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string | null => (typeof value === "string" && value.trim() !== "" ? value : null);

const isAddress = (word: string): boolean => /@[^@]*\./.test(word);
/** Recipients without their addresses. */
const namesOnly = (value: string): string => value.split(/\s+/).filter((word) => !isAddress(word)).join(" ");
/** More addresses than recipients have, even named by their own address: some
 * may be words written as one. */
const hasOddNames = (value: string): boolean => value.split(/\s+/).filter(isAddress).length > 2 * value.split(",").length;
/** Web addresses, with or without their `https://`, without what follows the
 * `?` or `#`. Of that, only a run of letters outside ASCII is kept: a token has
 * none, and a sentence in a script without spaces is one. */
const withoutTokens = (value: string): string =>
  value.replace(/\S+/g, (word) => {
    const lastEquals = word.lastIndexOf("=");
    let from = 0;
    // A word can hold a question before its link: `password?](https://...`.
    for (const { index } of word.matchAll(/[?#]/g)) {
      const part = word.slice(from, index);
      if (part.includes("://") || (part.includes(".") && (part.includes("/") || lastEquals > index))) {
        return [word.slice(0, index), ...(word.slice(index).match(/[\u0080-\uffff]{4,}/g) ?? [])].join(" ");
      }
      from = index + 1;
    }
    return word;
  });

/** Encoded bytes as text, or null when they are not text. */
function decoded(data: string): string | null {
  const value = Buffer.from(data, "base64url").toString("utf8");
  // A file that is not text is mostly bytes no text holds.
  const sample = value.slice(0, 2_000);
  const odd = (sample.match(/[\u0000-\u0008\u000e-\u001f\ufffd]/g) ?? []).length;
  return odd > sample.length / 20 ? null : value;
}

function headersOf(payload: Json): { name: string; value: string }[] {
  const headers = Array.isArray(payload.headers) ? payload.headers : [];
  return headers.filter((h): h is { name: string; value: string } => isObject(h) && typeof h.name === "string" && typeof h.value === "string");
}
const header = (payload: Json, name: string): string | null => text(headersOf(payload).find((h) => h.name.toLowerCase() === name)?.value);

/** Gathers words. What is hidden is kept with the rest: an agent reads both. */
class Gathered {
  private readonly parts: string[] = [];
  private readonly had = new Set<string>();
  hidden = false;
  partial = false;

  add(value: string): void {
    const { seen, hidden } = wordsOfText(value);
    if (hidden) this.hidden = true;
    const words = withoutTokens(seen).trim();
    // The same words twice (a plain part and its HTML twin) are one text.
    if (words === "" || this.had.has(words)) return;
    this.had.add(words);
    this.parts.push(words);
  }
  html(value: string): void {
    const { seen, hidden, source } = wordsOfHtml(value);
    if (hidden) this.hidden = true;
    this.add(seen);
    this.add(hidden);
    this.add(source);
  }
  encoded(data: string): void {
    const value = decoded(data);
    if (value === null) return;
    if (/<(?:html|body|div|p|table|span|br|td|a)\b/i.test(value.slice(0, 20_000))) this.html(value);
    else this.add(value);
  }
  text(): string {
    return this.parts.join("\n");
  }
}

/** How deep an answer is read. Google's own nest far less. */
const MAX_DEPTH = 60;

/** One value under a key. */
function gatherField(key: string, value: string, into: Gathered): void {
  const name = known(key);
  if (name === "html_body") into.html(value);
  else if (name === "data") into.encoded(value);
  else if (name === "raw") {
    // A whole mail as it travels: its parts are encoded again inside.
    into.encoded(value);
    into.partial = true;
  } else if (name === "to" || name === "cc" || name === "bcc") {
    if (isSentence(namesOnly(value))) into.add(namesOnly(value));
    if (hasOddNames(value)) into.partial = true;
  } else if (!NOT_READ.has(name) || isSentence(value)) into.add(value);
}

function gather(value: unknown, into: Gathered, key = "", depth = 0): void {
  if (typeof value === "string") return gatherField(key, value, into);
  if (typeof value !== "object" || value === null) return;
  if (depth > MAX_DEPTH) return void (into.partial = true);
  if (Array.isArray(value)) {
    for (const entry of value) gather(entry, into, key, depth + 1);
    return;
  }
  const closed = NOT_READ.has(known(key));
  for (const [name, entry] of Object.entries(value)) {
    if (isSentence(name)) into.add(name);
    if (name === "payload" && isObject(entry) && (entry.headers || entry.parts || entry.body)) gatherMessage(entry, into, depth + 1);
    // Under a key that is not read, neither is anything short inside it.
    else gather(entry, into, closed ? key : name, depth + 1);
  }
}

function gatherHeader(name: string, value: string, into: Gathered): void {
  const key = known(name);
  if (key === "from" || key === "subject") into.add(value);
  else if (key === "to" || key === "cc" || key === "bcc") gatherField(key, value, into);
  else if (!ROUTING.test(key) && isSentence(namesOnly(value))) into.add(namesOnly(value));
}

/** A Gmail message as Gmail answers it: the words are in encoded parts. */
function gatherMessage(part: Json, into: Gathered, depth: number): void {
  if (depth > MAX_DEPTH) return void (into.partial = true);
  for (const { name, value } of headersOf(part)) gatherHeader(name, value, into);
  if (text(part.filename)) into.add(part.filename as string);
  if (isObject(part.body) && typeof part.body.data === "string") {
    const value = decoded(part.body.data);
    if (value !== null) {
      if (/^text\/html/i.test(String(part.mimeType))) into.html(value);
      else into.add(value);
    }
  }
  if (Array.isArray(part.parts)) for (const p of part.parts) if (isObject(p)) gatherMessage(p, into, depth + 1);
}

/** The strings of a text that was JSON until it was cut, in order, each under
 * the key `gather` would read it under. `null` where an object ends. */
function* strings(json: string): Generator<{ key: string; value: string } | null> {
  const around: string[] = [];
  let key = "";
  // Under a key that is not read, neither is anything short inside it.
  const under = (): string => (NOT_READ.has(known(around[around.length - 1] ?? "")) ? around[around.length - 1] : key);
  for (let at = 0; at < json.length; at++) {
    const mark = json[at];
    if (mark === "{" || mark === "[") around.push(under());
    else if (mark === "}" || mark === "]") {
      key = around.pop() ?? "";
      if (mark === "}") yield null;
    } else if (mark === '"') {
      let end = at + 1;
      while (end < json.length && json[end] !== '"') end += json[end] === "\\" ? 2 : 1;
      const value = unescaped(json.slice(at + 1, end));
      let after = end + 1;
      while (after < json.length && json.charCodeAt(after) <= 0x20) after++;
      if (json[after] === ":") {
        key = value;
        yield { key: "", value: isSentence(value) ? value : "" };
      } else yield { key: under(), value };
      at = end;
    }
  }
}

/** A JSON string's contents as text. One that is cut inside an escape, or
 * holds a line break the cut added, is still read. */
function unescaped(raw: string): string {
  const value = parsed(`"${raw}"`);
  if (typeof value === "string") return value;
  return raw.replace(/\\(?:u([\da-f]{4})|([^])|$)/gi, (_whole, code: string | undefined, one: string | undefined) =>
    code ? String.fromCharCode(parseInt(code, 16)) : one === "n" || one === "r" || one === "t" ? "\n" : (one ?? "")
  );
}

/** What the plugins write where they cut an answer: ours, and read under no
 * key, or it would lengthen the value the cut fell in. */
const CUT_NOTE = "\n\n... [truncated";

/** An answer that does not parse: cut at the size cap, or words. */
function gatherBroken(answer: string, into: Gathered): void {
  if (!/^\s*[[{]/.test(answer)) return into.add(answer);
  into.partial = true;
  const note = answer.lastIndexOf(CUT_NOTE);
  let header = "";
  for (const found of strings(note === -1 ? answer : answer.slice(0, note))) {
    if (found === null) header = "";
    // A mail's headers come as a name and then a value. A name is read too: it
    // may be a file's.
    else if (found.key === "value" && header !== "") gatherHeader(header, found.value, into);
    else {
      if (found.key === "name") header = found.value;
      gatherField(found.key, found.value, into);
    }
  }
}

const first = (...values: unknown[]): string | null => values.map(text).find((value) => value !== null) ?? null;
/** One of these as it may be kept beside the words. */
const shown = (...values: unknown[]): string | null => text(withoutTokens(first(...values) ?? ""));
const inside = (value: unknown, key: string): unknown => (isObject(value) ? value[key] : Array.isArray(value) ? inside(value[0], key) : undefined);

function itemOf(value: unknown, broken = false): CheckedItem {
  const into = new Gathered();
  if (broken) gatherBroken(value as string, into);
  else gather(value, into);
  const all = into.text();
  const item = isObject(value) ? (isObject(value.person) ? value.person : value) : {};
  const payload = [item.payload, inside(item.message, "payload")].find(isObject) ?? {};
  return {
    id: first(item.draft_id, item.message_id, item.id, item.fileId, item.file_id, item.documentId, item.presentationId, item.spreadsheetId, item.resourceName),
    sender: shown(item.from, header(payload, "from"), item.organizer, inside(item.organizer, "email"), inside(item.organizer, "displayName"), inside(item.owners, "emailAddress")),
    title: shown(item.subject, item.summary, item.title, item.name, item.filename, inside(item.names, "displayName"), header(payload, "subject")),
    text: all.slice(0, MAX_CHECKED_CHARS),
    hidden: into.hidden,
    partial: into.partial || all.length > MAX_CHECKED_CHARS,
  };
}

/** The items of a tool's answer, without the ones that hold no words. Empty
 * for a tool that is not covered and for a failed call. */
export function itemsToCheck(tool: string, result: unknown): CheckedItem[] {
  if (!Object.hasOwn(COVERED, tool) || !isObject(result) || result.isError === true || !Array.isArray(result.content)) return [];
  const items: CheckedItem[] = [];
  const addAnswer = (answer: unknown): void => {
    const key = isObject(answer) ? COVERED[tool].find((k) => Array.isArray(answer[k])) : undefined;
    if (Array.isArray(answer) && !answer.every(isObject)) items.push(itemOf(answer));
    else if (Array.isArray(answer)) for (const entry of answer) items.push(itemOf(entry));
    else if (key !== undefined) {
      const { [key]: list, ...rest } = answer as Json;
      for (const entry of list as unknown[]) items.push(itemOf(entry));
      // What stands beside the list can be somebody's too: a calendar's name.
      const beside = itemOf(rest);
      if (isSentence(beside.text)) items.push({ ...beside, id: null });
    } else items.push(itemOf(answer));
  };
  for (const block of result.content) {
    if (!isObject(block) || block.type !== "text" || typeof block.text !== "string") continue;
    const whole = parsed(block.text);
    // Several pages come one to a line.
    const lines = whole === undefined && block.text.includes("}\n{") ? block.text.split("\n").filter((l) => l.trim() !== "").map(parsed) : [];
    if (whole !== undefined) addAnswer(whole);
    else if (lines.length > 0 && !lines.includes(undefined)) lines.forEach(addAnswer);
    else items.push(itemOf(block.text, true));
  }
  return items.filter((item) => item.text !== "" || item.partial);
}

function parsed(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}
