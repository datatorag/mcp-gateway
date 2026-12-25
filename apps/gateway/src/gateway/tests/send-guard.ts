import { AddressParseError, parseAddressList } from "../address-list";
import { GWS_RUN_READ_METHODS } from "../gws-run-read-methods";
import { parseExecCommand } from "../connectors/posthog/exec-command";
import { vendorServed } from "../upstream-tools";

/**
 * The send guard (SCRUM-303): the one place that decides whether a case may
 * put a message in front of a person.
 *
 * It lives in `ctx.call`, not in each case, because a rule repeated in fifty
 * cases is a rule that holds in forty-nine. A case cannot name an account at
 * all (the runner injects it from the role map), and it cannot reach a send
 * except through this function.
 *
 * THE RULE: every recipient is the `reader` mailbox, and the subject carries
 * the `[smoke]` prefix. Anything else is refused before dispatch.
 *
 * WHAT IT CANNOT SEE, stated because a guard whose limits are undocumented
 * gets trusted past them: it inspects arguments and, for the two tools whose
 * recipients are not in their arguments, the stored object. It cannot reason
 * about a document's contents, so a Docs comment body that @-mentions
 * someone is outside it. The mitigation there is that no case creates such a
 * comment, not that this function would stop one.
 *
 * Notion writes have rules of their own, at the end of this file: the
 * fixtures and what the run created, and nothing else (SCRUM-366). So do
 * Slack writes, after them: the fixture channel and the test user's own DM
 * (SCRUM-454). A vendor's own tools come last: PostHog's `exec` is read by
 * its command (SCRUM-511).
 */

export const SUBJECT_PREFIX = "[smoke]";

export type SendCheck = { ok: true } | { ok: false; reason: string };

/** Headers of a stored object, read at the moment of the send. */
export type StoredRecipients = {
  to?: string;
  cc?: string;
  bcc?: string;
  subject?: string;
  from?: string;
  replyTo?: string;
};

export interface GuardLookups {
  /** The stored draft, read at SEND time. The arguments a draft was created
   * with are not trusted: a draft can be edited between the two calls. */
  readDraft(draftId: string): Promise<StoredRecipients | null>;
  /** The message a reply would answer, since a reply carries no recipient
   * argument of its own. */
  readMessage(messageId: string): Promise<StoredRecipients | null>;
  /** The subject of every message in a thread, for the tools that move a
   * whole conversation (SCRUM-428). Null when the thread cannot be read.
   * Optional: a guard without it refuses those tools. */
  readThreadSubjects?(threadId: string): Promise<string[] | null>;
}

/**
 * The addresses a given tool may reach.
 *
 * The reader always. The configured SENDER as well, for `gmail_reply` and
 * `gmail_forward` only, ruled by HQ on 2026-09-20: D12 proves a reply lands
 * in the same thread, which needs a message to travel back to us, and no
 * restructuring avoids that. It is an allowlist of two configured
 * addresses, never a relaxation — `gmail_send`, the drafts and everything
 * else still reach the reader and nothing else.
 */
const SENDER_REACHABLE = new Set(["gmail_reply", "gmail_forward"]);

function permittedFor(name: string, reader: string, sender: string | null): Set<string> {
  const permitted = new Set([reader]);
  if (sender && SENDER_REACHABLE.has(name)) permitted.add(sender);
  return permitted;
}

/**
 * Every argument each Gmail tool that sends or addresses mail takes, by name
 * (Gmail parity, sending and drafts). An argument outside its tool's list is
 * refused, so a field the plugin grows (a new recipient field, a thread to
 * send into) is refused until this guard has a rule for it. `account` is the
 * one the runner injects. A test holds these lists equal to what the plugin
 * serves.
 */
export const GMAIL_ARGUMENTS: Record<string, readonly string[]> = {
  gmail_send: ["to", "subject", "body", "html_body", "cc", "bcc", "thread_id", "attachments", "signature", "account"],
  gmail_reply: ["message_id", "body", "html_body", "reply_all", "to", "cc", "bcc", "expected_to", "attachments", "signature", "account"],
  gmail_forward: ["message_id", "to", "cc", "bcc", "body", "html_body", "attachments", "include_original_attachments", "signature", "account"],
  gmail_create_draft: ["to", "subject", "body", "html_body", "cc", "bcc", "reply_to_message_id", "reply_all", "attachments", "signature", "account"],
  gmail_update_draft: ["draft_id", "to", "subject", "body", "html_body", "cc", "bcc", "thread_id", "merge", "attachments", "signature", "account"],
  gmail_send_draft: ["draft_id", "signature", "account"],
};

/** Tools whose arguments carry the recipients directly. */
const ARG_RECIPIENT_TOOLS = new Set([
  "gmail_send",
  "gmail_forward",
  "gmail_create_draft",
  "gmail_update_draft",
]);

/** `gws_run` is the generic escape hatch, so it is guarded by SERVICE and
 * METHOD rather than by tool name. Sending is the obvious half; the settings
 * half matters just as much, because a forwarding address or a filter with a
 * forward action sends every future message to a stranger without ever
 * looking like a send. */
const GWS_RUN_FORBIDDEN: Record<string, RegExp> = {
  gmail: /(^|\.)(send|import|insert)$|(^|\.)settings\.|forwardingaddresses|sendas|delegates|filters/i,
  drive: /permissions\.(create|update)/i,
  calendar: /(^|\.)(insert|update|patch|import|delete)$/i,
};

/**
 * `gws_run` MAY ONLY READ. Every service, known or not.
 *
 * This started as a denylist of three services and that was the wrong shape
 * twice over. A denylist cannot cover a tool that reaches every Google API,
 * so Chat and Admin were unguarded; and even within a service it knew, a
 * method the pattern missed went straight through. `calendar events.move`
 * carries sendUpdates and mails an existing event's attendees, and it
 * matched nothing.
 *
 * So the rule is inverted: the verbs below fetch, and anything else is
 * refused. The denylist survives as the FIRST answer for the cases where a
 * specific refusal reads better than a generic one, and as a record of what
 * was known to be dangerous. It no longer carries the guarantee.
 *
 * The cost is that a case needing a non-read through `gws_run` has to be
 * allowed for deliberately. That is the right cost: every write these cases
 * actually perform has a dedicated tool, and `gws_run` is the fallback for
 * surfaces nobody has wrapped yet.
 */
/**
 * Verbs that are never a read, wherever they appear in a path.
 *
 * WHAT THIS DOES AND DOES NOT CATCH, stated precisely, because the last
 * version of this comment overclaimed and that is how the original defect
 * survived.
 *
 * It catches a KNOWN write verb hiding in the resource path, which the read
 * allowlist never inspects because that only looks at `method`. It does NOT
 * catch an unknown one: `spreadsheets.batchUpdate` with method `get` is a
 * write this list has never heard of, and nothing here refuses it.
 *
 * The residual risk is small and worth naming rather than papering over.
 * For it to matter the CLI would have to resolve a verb from the middle of
 * the path rather than from the last argument, which is not how it reads
 * an argument vector; every case in this suite passes a noun resource and
 * a verb in `method`; and the read allowlist still gates `method` itself.
 * The honest description of this list is a second lock on a door that is
 * already shut, not the lock.
 *
 * Extending it is cheap. Adding a verb here is a one-line change, so when
 * the next write shape turns up, add it rather than reasoning about
 * whether it is reachable.
 */
/**
 * The address the REPLY TOOL will actually use, extracted the way the tool
 * extracts it.
 *
 * The guard parses `From` as RFC 5322 and takes the first address, ignoring
 * comments. The tool takes the LAST angle pair and does not know what a
 * comment is. Those disagree on a header somebody else can write:
 * `From: <reader@ours.test> (<stranger@evil.test>)` parses as ours and
 * composes to the stranger.
 *
 * Rather than argue about which reading is correct, the guard now computes
 * BOTH and requires them to agree. RFC parsing catches malformed input;
 * this catches the case where the tool and the standard differ, which is
 * the one an attacker gets to choose. If the tool's extraction ever
 * changes, this mirror has to change with it — a comment in the tool's repo
 * says so too.
 */
export function addressAsTheToolReadsIt(from: string): string {
  const safe = from.replace(/[\r\n]+/g, " ");
  const open = safe.lastIndexOf("<");
  if (open === -1) return safe.trim().toLowerCase();
  const close = safe.indexOf(">", open);
  if (close === -1) return safe.trim().toLowerCase();
  return safe.slice(open + 1, close).trim().toLowerCase();
}

const WRITE_VERBS = new Set([
  "send",
  "delete",
  "batchdelete",
  "trash",
  "untrash",
  "insert",
  "create",
  "update",
  "patch",
  "modify",
  "batchmodify",
  "import",
  "move",
  "copy",
  "stop",
  "watch",
  "setup",
  "enable",
  "disable",
]);

const READ_METHODS = GWS_RUN_READ_METHODS;

/** Tools that move a message in or out of Trash, or in or out of spam. Not
 * sends, and guarded anyway: they change a real mailbox, and the raw call
 * that does the same thing is already held to mail this run sent. Spam joined
 * with SCRUM-428: reporting a message moves it out of the inbox exactly as
 * trashing it does. */
const MAILBOX_MOVING_TOOLS = new Set(["gmail_trash", "gmail_untrash", "gmail_mark_spam", "gmail_unmark_spam"]);

/** The two of them that also take a whole thread (Gmail parity, the small
 * items). With a thread_id they take the thread rule below. */
const THREAD_SPAM_TOOLS = new Set(["gmail_mark_spam", "gmail_unmark_spam"]);

/** The same, for a whole conversation at once (SCRUM-428). Every message in
 * the thread is held to the rule, read at the moment of the call: a thread
 * this run started can be answered by anyone, and one stranger's reply in it
 * makes it a thread this run does not own. */
const THREAD_MOVING_TOOLS = new Set(["gmail_trash_thread", "gmail_untrash_thread"]);

/** Tools that give a person access to a file (SCRUM-428). Sharing is an
 * effect outside the account that no cleanup takes back from the recipient's
 * inbox, so a run may share only with a configured mailbox, and silently. */
const SHARING_TOOLS = new Set(["drive_share_file"]);

/** Drive's delete for good, which cannot be taken back, and which the
 * plugin sends only for a file or folder that was itself moved to the
 * Trash. A Google tool with no rule here passes, so this one is named:
 * without a rule a case could delete any trashed item the account may
 * delete. A run may delete for good only a file or folder it made itself,
 * which it knows by the id that item's create answered with, never by its
 * name, and only under an `expected_name` that carries the smoke prefix and
 * the run's stamp. Whether the item is in the Trash is the plugin's check
 * and is left to it, so a case can show the plugin refusing one that is not.
 *
 * WHAT IT CANNOT SEE: a folder takes with it what the account owns in it,
 * and this rule reads the folder's id, not its contents. So the contents
 * are held where they change: `checkDriveMove` lets into a folder the run
 * made only what the run made. The tools that create inside a folder put
 * the run's own work there. Something put into the folder by a person, or
 * by anything outside the run, is still unseen. */
const DRIVE_PERMANENT_DELETE = "drive_delete_trashed_file";

/** The one Drive tool that puts an item that already exists into a folder.
 * An upload, a copy, and a new folder each make something new inside their
 * parent, which is then the run's own; a move brings in whatever its
 * `file_id` names. */
const DRIVE_MOVE = "drive_move_file";

/**
 * A move whose destination is a folder this run created takes only an item
 * this run created. The run may delete that folder for good, and the delete
 * takes what the account owns in it, so nothing else may ever sit there. A
 * move to any other folder passes, once its destination is one bare id:
 * every move names its destination that way, so the folder compared here
 * is the only folder the move can reach.
 */
function checkDriveMove(args: Record<string, unknown>, scope: DriveScope | undefined): SendCheck {
  // ONE BARE ID, before anything is compared. Drive takes the destination
  // as a comma-separated list of folders, so a destination holding a comma,
  // a space, or a link could name a folder the run made beside another and
  // match neither as one string. The id checked is the id sent.
  const folder = args.folder_id;
  if (typeof folder !== "string" || !DRIVE_FILE_ID.test(folder)) {
    return { ok: false, reason: `send refused: ${DRIVE_MOVE} must name its destination by one bare folder id` };
  }
  const created = scope?.created;
  if (!created || !created.has(folder)) return { ok: true };
  const id = args.file_id;
  if (typeof id !== "string" || !created.has(id)) {
    return {
      ok: false,
      reason: `send refused: ${DRIVE_MOVE} may move into a folder this run created only a file or folder this run created, known by the id its create answered with`,
    };
  }
  return { ok: true };
}

/** Every argument `drive_delete_trashed_file` takes, by name. One outside
 * the list is refused. `account` is the one the runner injects. A test holds
 * the list equal to what the plugin serves. */
export const DRIVE_DELETE_ARGUMENTS: readonly string[] = ["file_id", "expected_name", "account"];

/** Ids of the Drive files and folders this run created, as each create answered with them. */
export type DriveCreated = Set<string>;

export function newDriveCreated(): DriveCreated {
  return new Set();
}

/** What a Drive delete for good may reach, and which folders a move is held
 * for. Absent refuses every delete for good, and holds no move. */
export type DriveScope = { created: DriveCreated };

/** A Drive file id as Google issues one: no slash, no space, no scheme, so
 * a link is never read as an id. */
const DRIVE_FILE_ID = /^[A-Za-z0-9_-]{10,200}$/;

/** Where each Drive create puts the new item's id in its answer: a file by
 * upload or copy, and a folder, which the delete takes with what the
 * account owns in it. */
const DRIVE_CREATED_ID: Readonly<Record<string, (answer: Record<string, unknown>) => unknown>> = {
  "gws-mcp__drive_upload_file": (answer) => (answer.file as { id?: unknown } | null | undefined)?.id,
  "gws-mcp__drive_copy_file": (answer) => answer.id,
  "gws-mcp__drive_create_folder": (answer) => answer.id,
};

/**
 * Record the id a Drive create answered with, so a later delete for good in
 * the run may reach that file. Never throws: a create the guard cannot read
 * is a file the run cannot delete for good, which stays in the Trash.
 */
export function recordDriveCreated(created: DriveCreated, tool: string, text: string): void {
  if (!Object.hasOwn(DRIVE_CREATED_ID, tool)) return;
  try {
    const answer: unknown = JSON.parse(text);
    if (typeof answer !== "object" || answer === null) return;
    const id = DRIVE_CREATED_ID[tool](answer as Record<string, unknown>);
    if (typeof id === "string" && DRIVE_FILE_ID.test(id)) created.add(id);
  } catch {
    // Not a file; nothing to record.
  }
}

function checkDriveDelete(args: Record<string, unknown>, scope: DriveScope | undefined, runStamp: string): SendCheck {
  const name = DRIVE_PERMANENT_DELETE;
  const unknown = Object.keys(args).find((key) => !DRIVE_DELETE_ARGUMENTS.includes(key));
  if (unknown !== undefined) {
    return { ok: false, reason: `send refused: ${name} carries ${unknown}, which the guard has no rule for` };
  }
  // The id checked is the id sent, character for character.
  const id = args.file_id;
  if (typeof id !== "string" || !DRIVE_FILE_ID.test(id)) {
    return { ok: false, reason: `send refused: ${name} must name the file by its bare id` };
  }
  if (!scope?.created.has(id)) {
    return {
      ok: false,
      reason: `send refused: ${name} may delete for good only a file or folder this run created, known by the id its create answered with`,
    };
  }
  const expected = args.expected_name;
  if (typeof expected !== "string" || runStamp === "" || !expected.includes(SUBJECT_PREFIX) || !expected.includes(runStamp)) {
    return {
      ok: false,
      reason: `send refused: ${name} needs an expected_name that carries ${SUBJECT_PREFIX} and this run's stamp`,
    };
  }
  return { ok: true };
}

function toolPrefix(tool: string): string {
  const i = tool.indexOf("__");
  return i === -1 ? "" : tool.slice(0, i);
}

function toolSuffix(tool: string): string {
  const i = tool.indexOf("__");
  return i === -1 ? tool : tool.slice(i + 2);
}

/** Tools that mail every attendee unless told not to. `delete` is in here
 * because a cancellation is a message too, and it carries no attendee
 * argument to check. */
const CALENDAR_NOTIFYING_TOOLS = new Set([
  "calendar_create_event",
  "calendar_update_event",
  "calendar_delete_event",
  // SCRUM-428. An answer to an invitation is mailed to the organizer unless
  // told not to. It carries no attendee argument, like a cancellation, so
  // send_updates none is its only protection.
  "calendar_respond_to_event",
]);

/**
 * Every argument each calendar notifying tool takes, by name (SCRUM-531).
 * An argument outside its tool's list is refused: the rule that stops the
 * next attendee-shaped field from slipping past the attendee check the way
 * a string-versus-array mismatch once did. `account` is the one the runner
 * injects. A test holds these lists equal to what the plugin serves.
 */
const EVENT_FIELDS = [
  "summary",
  "start",
  "end",
  "time_zone",
  "recurrence",
  "attendees",
  "description",
  "location",
  "add_meet",
  "meet_url",
  "reminders",
  "use_default_reminders",
  "color_id",
  "visibility",
  "availability",
  "guests_can_modify",
  "guests_can_invite_others",
  "guests_can_see_other_guests",
  "calendar_id",
  "send_updates",
  "account",
] as const;

export const CALENDAR_ARGUMENTS: Record<string, readonly string[]> = {
  calendar_create_event: [...EVENT_FIELDS, "optional_attendees", "rooms", "attachments"],
  calendar_update_event: [
    ...EVENT_FIELDS,
    "event_id",
    "add_attendees",
    "add_optional_attendees",
    "add_rooms",
    "remove_attendees",
    "add_attachments",
    "remove_attachments",
  ],
  calendar_delete_event: ["event_id", "this_and_following", "calendar_id", "send_updates", "account"],
  calendar_respond_to_event: ["event_id", "response", "comment", "calendar_id", "send_updates", "account"],
};

/** Every argument that names a guest or a room. Each is read, and each may
 * hold only the reader or the configured sender. */
const CALENDAR_ATTENDEE_FIELDS = [
  "attendees",
  "optional_attendees",
  "rooms",
  "add_attendees",
  "add_optional_attendees",
  "add_rooms",
  "remove_attendees",
] as const;

/** Ids of the events this run created, as each create answered with them. */
export type CalendarCreated = Set<string>;

export function newCalendarCreated(): CalendarCreated {
  return new Set();
}

/** What a calendar write may reach (SCRUM-531): the run's own events, and
 * the `doc` fixture as an attachment. Absent refuses every update and
 * delete. */
export type CalendarScope = { created: CalendarCreated; doc: string | null };

/** A Calendar event id: base32hex characters, as Google issues them. */
const EVENT_ID = /^[a-v0-9]{5,1024}$/;

/**
 * Record the id a calendar create answered with, so later updates and
 * deletes in the run may reach that event and its occurrences. Never throws:
 * a create the guard cannot read is an event the run cannot touch again,
 * which leaves residue and is reported as such.
 */
export function recordCalendarCreated(created: CalendarCreated, tool: string, text: string): void {
  if (toolSuffix(tool) !== "calendar_create_event") return;
  try {
    const id = (JSON.parse(text) as { id?: unknown })?.id;
    if (typeof id === "string" && EVENT_ID.test(id)) created.add(id);
  } catch {
    // Not an event; nothing to record.
  }
}

/**
 * Attendee addresses, lowercased, or null if the field cannot be read.
 *
 * The tool's own shape is a comma-separated STRING, so that is the case that
 * matters; an array is accepted too rather than refused, because refusing a
 * shape the tool might grow would be a guard that fails open the day it
 * changes. Anything unparseable is null, which refuses.
 */
function attendeeAddresses(value: unknown): string[] | null {
  if (value === undefined || value === null || value === "") return [];
  try {
    // The tool splits this field on commas and nothing else, so a quoted
    // comma or a comment means the guard and the tool disagree about how
    // many addresses are here. Refuse those outright rather than resolve the
    // disagreement in either direction: the tool cannot express them anyway.
    if (typeof value === "string") {
      if (/["'()]/.test(value)) throw new AddressParseError("quotes and comments are not allowed in an attendee list");
      return parseAddressList(value).map((a) => a.address);
    }
    if (Array.isArray(value)) {
      // EVERY address in each entry, not the first. Destructuring the first
      // one is how the string branch's own bug got reintroduced here: an
      // entry of "reader@x, stranger@y" reported one address and passed.
      return value.flatMap((entry) => {
        const raw =
          typeof entry === "string" ? entry : String((entry as Record<string, unknown>)?.email ?? "");
        if (/["'()]/.test(raw)) throw new AddressParseError("quotes and comments are not allowed in an attendee list");
        const parsed = parseAddressList(raw);
        if (parsed.length === 0) throw new AddressParseError("an empty attendee");
        return parsed.map((a) => a.address);
      });
    }
  } catch {
    return null;
  }
  return null;
}

/** A list argument as the plugin will read it: an array, or a string that is
 * a JSON array (the plugin unwraps that envelope). Null otherwise. */
function listArgument(value: unknown): unknown[] | null {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** The Drive file id a reference names, read the way the plugin reads it:
 * a bare id, or a drive.google.com or docs.google.com link. Null otherwise. */
function driveReferenceId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const raw = value.trim();
  if (/^[A-Za-z0-9_-]{10,}$/.test(raw)) return raw;
  try {
    const url = new URL(raw);
    if (url.hostname !== "drive.google.com" && url.hostname !== "docs.google.com") return null;
    return url.pathname.match(/\/d\/([A-Za-z0-9_-]{10,})/)?.[1] ?? url.searchParams.get("id");
  } catch {
    return null;
  }
}

/** The one attachment beside the doc fixture a run may name: a Drive id
 * that does not exist (NF1 to NF4 prove it is missing on every run), so CA10
 * can show a file the account cannot read is refused before any event is
 * made. Naming it cannot attach anything. */
export const MISSING_DRIVE_FILE = "1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

/** An occurrence of a repeating event: the series id, an underscore, and the
 * occurrence's original start (a date, or a UTC time). */
const OCCURRENCE_SUFFIX = /^_\d{8}(T\d{6}Z)?$/;

/**
 * The calendar notifying tools (SCRUM-303, widened by SCRUM-531). An
 * invitation, an update, a cancellation and an answer are all sends, and all
 * four tools default to notifying everyone, so:
 *
 *  3. send_updates none is required, checked first: it is what covers every
 *     path a tool has, Meet, attachments, reminders, recurrence and one
 *     occurrence included, because each sends through a call that takes it;
 *  2. an argument this guard has no rule for is refused;
 *  1. every attendee-carrying argument holds only the reader or the
 *     configured sender (the sender is the runner's own account, the
 *     organizer of every event a case makes, and is allowed on the calendar
 *     only);
 *  4. update and delete reach only an event this run created, known by the
 *     id its create answered with, or an occurrence of one; a delete with
 *     this_and_following patches the SERIES of the occurrence it names, so
 *     it reaches only an occurrence (never the series id itself) of a
 *     series this run created;
 *  5. attachments name only the doc fixture (or MISSING_DRIVE_FILE, which
 *     names nothing);
 *  6. no email reminder, which would mail the runner's account if an event
 *     ever survived to its start.
 */
function checkCalendar(
  name: string,
  args: Record<string, unknown>,
  reader: string,
  sender: string | null,
  scope: CalendarScope | undefined
): SendCheck {
  if (args.send_updates !== "none") {
    return { ok: false, reason: "send refused: a calendar tool that notifies must pass send_updates none" };
  }

  const known = new Set(CALENDAR_ARGUMENTS[name] ?? []);
  for (const key of Object.keys(args)) {
    if (!known.has(key)) return { ok: false, reason: `send refused: ${name} carries ${key}, which the guard has no rule for` };
  }

  const permitted = new Set([reader, ...(sender ? [sender] : [])]);
  for (const field of CALENDAR_ATTENDEE_FIELDS) {
    const addresses = attendeeAddresses(args[field]);
    if (addresses === null) return { ok: false, reason: `send refused: ${field} could not be parsed` };
    if (addresses.some((address) => !permitted.has(address))) {
      return { ok: false, reason: `send refused: ${field} holds an address that is not the reader or sender mailbox` };
    }
  }

  if (name === "calendar_update_event" || name === "calendar_delete_event") {
    const id = typeof args.event_id === "string" ? args.event_id : "";
    const own = scope?.created ?? new Set<string>();
    const series = id.includes("_") ? id.slice(0, id.indexOf("_")) : id;
    const ownOccurrence = own.has(series) && OCCURRENCE_SUFFIX.test(id.slice(series.length));
    if (args.this_and_following !== undefined) {
      if (typeof args.this_and_following !== "boolean") {
        return { ok: false, reason: "send refused: this_and_following must be true or false" };
      }
      if (args.this_and_following && !ownOccurrence) {
        return {
          ok: false,
          reason: `send refused: ${name} with this_and_following may reach only an occurrence of a series this run created`,
        };
      }
    }
    if (!own.has(id) && !ownOccurrence) {
      return { ok: false, reason: `send refused: ${name} may reach only an event this run created, or an occurrence of one` };
    }
  }

  for (const field of ["attachments", "add_attachments"] as const) {
    if (args[field] === undefined) continue;
    const list = listArgument(args[field]);
    const doc = scope?.doc ?? null;
    const allowed = (ref: unknown) => {
      const id = driveReferenceId(ref);
      return id === doc || id === MISSING_DRIVE_FILE;
    };
    if (!list || doc === null || !list.every(allowed)) {
      return { ok: false, reason: `send refused: ${field} may name only the doc fixture` };
    }
  }

  if (args.reminders !== undefined) {
    const list = listArgument(args.reminders);
    if (!list) return { ok: false, reason: "send refused: reminders could not be read" };
    // Popup only: anything else, email or a spelling the plugin might read
    // as one, is refused.
    if (list.some((r) => (r as { method?: unknown } | null)?.method !== "popup")) {
      return { ok: false, reason: "send refused: an email reminder would mail the runner's account" };
    }
  }

  return { ok: true };
}

function subjectOk(subject: unknown): boolean {
  if (typeof subject !== "string") return false;
  // A reply or forward arrives as "Re: [smoke] ..." or "Fwd: [smoke] ...",
  // so the prefix is required to be PRESENT rather than leading.
  return subject.includes(SUBJECT_PREFIX);
}

function checkRecipients(
  fields: { to?: unknown; cc?: unknown; bcc?: unknown },
  /** The addresses this call may reach. Almost always just the reader; a
   * reply or a forward may also reach the configured sender, because a
   * threading test needs a message to come BACK to us and there is no other
   * way to prove it. Never more than these two, and both are configured. */
  permitted: ReadonlySet<string>,
  /** For the refusal text, which must keep saying "reader mailbox" in the
   * common case rather than becoming vaguer for every caller. */
  describe = "the reader mailbox"
): SendCheck {
  for (const field of ["to", "cc", "bcc"] as const) {
    let parsed;
    try {
      parsed = parseAddressList(fields[field]);
    } catch (err) {
      const why = err instanceof AddressParseError ? err.message : String(err);
      return { ok: false, reason: `send refused: ${field} could not be parsed (${why})` };
    }
    for (const { address } of parsed) {
      if (!permitted.has(address)) {
        return {
          ok: false,
          reason: `send refused: ${field} holds an address that is not ${describe}`,
        };
      }
    }
  }
  const to = (() => {
    try {
      return parseAddressList(fields.to);
    } catch {
      return [];
    }
  })();
  if (to.length === 0) return { ok: false, reason: "send refused: no recipient in to" };
  return { ok: true };
}

/** The recipient fields a caller gave a reply (or a reply draft), each
 * parsed as an address list and held to `permitted`. A field left out is
 * skipped: the plugin works it out from the original, which is checked
 * separately. Unlike `checkRecipients` nothing here is required, since a
 * reply has its To whether or not one is given. */
function checkGivenRecipients(args: Record<string, unknown>, permitted: ReadonlySet<string>): SendCheck {
  for (const field of ["to", "cc", "bcc"] as const) {
    if (args[field] === undefined || args[field] === null) continue;
    let parsed;
    try {
      parsed = parseAddressList(args[field]);
    } catch (err) {
      const why = err instanceof AddressParseError ? err.message : String(err);
      return { ok: false, reason: `send refused: ${field} could not be parsed (${why})` };
    }
    if (parsed.some(({ address }) => !permitted.has(address))) {
      return { ok: false, reason: `send refused: ${field} holds an address that is not the reader or sender mailbox` };
    }
  }
  return { ok: true };
}

/** A thread a call reaches into, held to the rule the thread-moving tools
 * have: every message in it carries this run's stamp and the smoke prefix,
 * read at the moment of the call. */
async function checkOwnThread(name: string, id: string, lookups: GuardLookups, runStamp: string): Promise<SendCheck> {
  if (id.trim() === "" || id !== id.trim()) {
    return { ok: false, reason: `send refused: ${name} names no thread, or one with space around its id` };
  }
  if (runStamp === "") {
    return { ok: false, reason: `send refused: ${name} needs this run's stamp to check the thread against, and none was given` };
  }
  const subjects = lookups.readThreadSubjects ? await lookups.readThreadSubjects(id) : null;
  if (!subjects || subjects.length === 0) {
    return { ok: false, reason: `send refused: the thread ${name} names could not be read first` };
  }
  if (!subjects.every((subject) => subject.includes(SUBJECT_PREFIX) && subject.includes(runStamp))) {
    return {
      ok: false,
      reason: `send refused: ${name} may only move a thread whose every message this run sent, carrying this run's stamp and ${SUBJECT_PREFIX}`,
    };
  }
  return { ok: true };
}

/* A REPLY GOES WHEREVER THE ORIGINAL SAYS, so the original is what has to be
 * checked, and the header that decides is `From`. Shared by gmail_reply and a
 * reply draft (gmail_create_draft with reply_to_message_id), which the plugin
 * addresses by the same functions.
 *
 * THIS GUARD CHECKED THE WRONG HEADER AND IT WAS A REAL HOLE. It resolved
 * the recipient as `replyTo ?? from`, reasoning that a reply goes where
 * Reply-To points. The tool did not agree then: it composed `To:` from
 * the original's `From` alone. So a message with `From: <a stranger>`,
 * `Reply-To: <our configured sender>` and a `[smoke]` subject passed the
 * guard and would have been replied to at the stranger's address. The
 * reader mailbox receives outside mail, so both headers are things
 * somebody else can set. The old test pinned only the harmless direction
 * and recorded the false reasoning as if it were a fact.
 *
 * BOTH headers are now required to be permitted: `From`, and `Reply-To`
 * when present. That held when the tool changed: since SCRUM-368 it
 * addresses the way Gmail's Reply does (Reply-To when the original has
 * one, otherwise From; the original's To when the account sent it), and a
 * reply that follows either header still reaches a permitted mailbox. The
 * original's To and Cc are held below. If the tool changes again, this
 * refuses rather than permits.
 *
 * A to, cc, or bcc the caller gave is checked too (Gmail parity). The
 * original's headers are still checked when to or cc replaces the worked-out
 * field: stricter, never looser. */
async function checkReply(
  args: Record<string, unknown>,
  messageId: unknown,
  replyPermitted: ReadonlySet<string>,
  lookups: GuardLookups
): Promise<SendCheck> {
  const given = checkGivenRecipients(args, replyPermitted);
  if (!given.ok) return given;

  const original = await lookups.readMessage(String(messageId ?? ""));
  if (!original) return { ok: false, reason: "send refused: the message being replied to could not be read" };

  const headerOk = (raw: string | undefined, which: string): SendCheck => {
    let parsed;
    try {
      parsed = parseAddressList(raw);
    } catch (err) {
      const why = err instanceof AddressParseError ? err.message : String(err);
      return { ok: false, reason: `send refused: the original's ${which} could not be parsed (${why})` };
    }
    if (parsed.length !== 1 || !replyPermitted.has(parsed[0].address)) {
      return { ok: false, reason: "send refused: a reply would not go to the reader mailbox" };
    }
    return { ok: true };
  };

  const fromOk = headerOk(original.from, "From");
  if (!fromOk.ok) return fromOk;

  // AND the same header as the TOOL reads it, which is not always the same
  // address. See `addressAsTheToolReadsIt`.
  if (!replyPermitted.has(addressAsTheToolReadsIt(original.from ?? ""))) {
    return {
      ok: false,
      reason: "send refused: the original's From reads as a different address to the tool than to this guard",
    };
  }
  if ((original.replyTo ?? "").trim() !== "") {
    const replyToOk = headerOk(original.replyTo, "Reply-To");
    if (!replyToOk.ok) return replyToOk;
  }
  /* THE ORIGINAL'S To AND Cc, held to the same rule as From.
   *
   * To, on every reply: when the account replying sent the original (Gmail
   * labels it SENT), the tool replies to the original's To instead of its
   * From, with or without reply_all (`replyRecipients`, selfSent). This guard
   * reads headers, not labels, so it cannot tell a sent message from a
   * received one, and From is already held to a fixture mailbox above; so
   * the To is held on every reply. That refuses a received message whose To
   * names an outside address, which the tool would not have mailed: stricter,
   * never looser.
   *
   * Cc, under reply all: reply all also mails the original's other To
   * recipients and its Cc, less the account's own addresses. Not subtracting
   * the acting account is stricter too: it is a fixture mailbox whenever the
   * call is one a case may make. Anything but an absent or false `reply_all`
   * is checked as a reply all, so a value the tool might read differently
   * cannot skip this. */
  const replyAll = args.reply_all !== undefined && args.reply_all !== false;
  const headers = replyAll ? ([["To", original.to], ["Cc", original.cc]] as const) : ([["To", original.to]] as const);
  const when = replyAll ? "under reply_all, " : "";
  for (const [which, raw] of headers) {
    let parsed;
    try {
      parsed = parseAddressList(raw);
    } catch (err) {
      const why = err instanceof AddressParseError ? err.message : String(err);
      return { ok: false, reason: `send refused: ${when}the original's ${which} could not be parsed (${why})` };
    }
    if (parsed.some(({ address }) => !replyPermitted.has(address))) {
      return {
        ok: false,
        reason: `send refused: ${when}the original's ${which} holds an address that is not the reader or sender mailbox`,
      };
    }
  }
  if (!subjectOk(original.subject)) {
    return { ok: false, reason: `send refused: the original's subject does not carry ${SUBJECT_PREFIX}` };
  }
  return { ok: true };
}

/** An argument the plugin reads as absent: left out, null, or an empty string. */
const absent = (value: unknown) => value === undefined || value === null || value === "";

/**
 * Refuse, or allow. `readerEmail` of null refuses every send: a run with no
 * reader mapping must not fall back to anything, and a case needing one
 * should have been skipped before it got here.
 */
export async function checkSend(
  tool: string,
  args: Record<string, unknown>,
  opts: {
    readerEmail: string | null;
    senderEmail?: string | null;
    lookups: GuardLookups;
    /** Message ids the trash helper has JUST stamp-verified. See the trash
     * branch below: the guard will not permit a trash for anything else. */
    trashable?: ReadonlySet<string>;
    /** This run's stamp. The dedicated trash tools are allowed only on a
     * message whose stored subject carries it, read at the moment of the
     * call. Absent means no message qualifies. */
    runStamp?: string;
    /** What a Notion write may reach (SCRUM-366). Absent refuses every
     * Notion write; Notion reads pass either way. */
    notion?: NotionScope;
    /** What a Brevo write may reach (SCRUM-468). Absent refuses every Brevo
     * write; Brevo reads pass either way. */
    brevo?: BrevoScope;
    /** What a Slack write may reach (SCRUM-454). Absent refuses every Slack
     * write; Slack reads pass either way. */
    slack?: SlackScope;
    /** What a calendar update, delete or attachment may reach (SCRUM-531).
     * Absent refuses every update and delete. */
    calendar?: CalendarScope;
    /** What a Drive delete for good may reach. Absent refuses every one. */
    drive?: DriveScope;
  }
): Promise<SendCheck> {
  const name = toolSuffix(tool);

  // SCRUM-510: a scrape is a paid run, and no case can scrape a page of our
  // own (the address guard refuses the gateway's host by name). Until a case
  // has a fixed input this rule allows and nothing else, a test run starts none.
  if (tool === "scrape_fetch") {
    return { ok: false, reason: "send refused: scrape_fetch starts a paid run, and no test case has a fixed input it may use" };
  }

  // Before anything keyed on the bare name: a vendor's own tools are known
  // by their whole name, and one with no rule is refused.
  if (vendorServed(toolPrefix(tool))) return checkVendorTool(tool, args);

  // Brevo's names carry no prefix either.
  if (tool.startsWith("brevo-mcp__")) return checkBrevo(name, args, opts.brevo, opts.readerEmail);

  if (name.startsWith("notion_")) return checkNotion(name, args, opts.notion, opts.runStamp ?? "");
  if (name.startsWith("slack_")) return checkSlack(name, args, opts.slack, opts.runStamp ?? "");
  const reader = opts.readerEmail?.trim().toLowerCase() ?? null;
  const sender = opts.senderEmail?.trim().toLowerCase() ?? null;

  const needsGuard =
    ARG_RECIPIENT_TOOLS.has(name) ||
    name === "gmail_reply" ||
    name === "gmail_send_draft" ||
    name === "gws_run" ||
    MAILBOX_MOVING_TOOLS.has(name) ||
    THREAD_MOVING_TOOLS.has(name) ||
    SHARING_TOOLS.has(name) ||
    name === DRIVE_PERMANENT_DELETE ||
    name === DRIVE_MOVE ||
    CALENDAR_NOTIFYING_TOOLS.has(name);

  if (!needsGuard) return { ok: true };

  if (name === DRIVE_PERMANENT_DELETE) return checkDriveDelete(args, opts.drive, opts.runStamp ?? "");
  if (name === DRIVE_MOVE) return checkDriveMove(args, opts.drive);

  /* THE DEDICATED TRASH TOOLS GET THE RULE THE RAW CALL ALREADY HAD
   * (SCRUM-419). `gws_run` may trash only an id the helper has just
   * stamp-verified. When `gmail_trash` and `gmail_untrash` became tools of
   * their own, nothing here knew their names, so a case could have moved
   * any message in a real mailbox by calling the tool instead of the raw
   * method. The check is the helper's own, made by the guard: the stored
   * subject, read now, carries the smoke prefix AND this run's stamp. The
   * standing fixture message carries the prefix and no run's stamp, so it
   * can be neither trashed nor restored from here. */
  if (MAILBOX_MOVING_TOOLS.has(name)) {
    /* SPAM ON A THREAD takes the thread rule: every message in it carries
     * this run's stamp, read now. A message id beside it is refused, as the
     * plugin refuses it, so the guard never checks one id while the tool acts
     * on the other. Anything but an absent or null thread_id is a thread. */
    if (THREAD_SPAM_TOOLS.has(name) && args.thread_id !== undefined && args.thread_id !== null) {
      if (args.message_id !== undefined && args.message_id !== null) {
        return { ok: false, reason: `send refused: ${name} names a message and a thread; it takes one of the two` };
      }
      return checkOwnThread(name, String(args.thread_id), opts.lookups, opts.runStamp ?? "");
    }
    const id = String(args.message_id ?? "");
    // The id checked is the id sent, character for character. A padded id
    // would be looked up trimmed here and sent untrimmed to the tool.
    if (id.trim() === "" || id !== id.trim()) {
      return { ok: false, reason: `send refused: ${name} names no message, or one with space around its id` };
    }
    if (opts.trashable?.has(id)) return { ok: true };
    const stamp = opts.runStamp ?? "";
    if (stamp === "") {
      return { ok: false, reason: `send refused: ${name} needs this run's stamp to check the message against, and none was given` };
    }
    const stored = await opts.lookups.readMessage(id);
    if (!stored) {
      return { ok: false, reason: `send refused: the message ${name} names could not be read first` };
    }
    const subject = typeof stored.subject === "string" ? stored.subject : "";
    if (!subject.includes(SUBJECT_PREFIX) || !subject.includes(stamp)) {
      return {
        ok: false,
        reason: `send refused: ${name} may only move a message this run sent, and that subject does not carry this run's stamp and ${SUBJECT_PREFIX}`,
      };
    }
    return { ok: true };
  }

  if (THREAD_MOVING_TOOLS.has(name)) {
    return checkOwnThread(name, String(args.thread_id ?? ""), opts.lookups, opts.runStamp ?? "");
  }

  if (name === "gws_run") {
    // Normalised before the lookup. An exact-string lookup against a value a
    // caller supplies is a guard that "Gmail" walks past, and the plugin
    // does not promise a case.
    const service = String(args.service ?? "").trim().toLowerCase();
    const verb = String(args.method ?? "").trim().toLowerCase();
    const path = `${String(args.resource ?? "").trim().toLowerCase()}.${verb}`;

    /* THE ONE READ PERMITTED UNDER `settings`, ruled by HQ 2026-09-20.
     *
     * The settings denylist exists because a forwarding address, or a
     * filter with a forward action, sends every future message to a
     * stranger without ever looking like a send. That hazard is about
     * WRITES. Reading which addresses the account can send as cannot send
     * anything, and E13 needs it to assert that the signature a message
     * carries is the account's own rather than merely present.
     *
     * TWO EXACT PATHS, not a pattern. `users.settings.sendas` with a
     * pattern would also admit `.update`, `.create`, `.patch` and
     * `.delete`, which are the writes that let an account send as somebody
     * else. Listing the two readable verbs by name means a new verb on
     * that resource is refused by default and has to be added
     * deliberately. Everything else under `settings` is untouched. */
    const SETTINGS_READS = new Set(["users.settings.sendas.list", "users.settings.sendas.get"]);
    if (service === "gmail" && SETTINGS_READS.has(path)) {
      return { ok: true };
    }

    // Object.hasOwn, not a bare lookup: `constructor` and `__proto__` are
    // truthy on an object literal and are not regexes, so `forbidden.test`
    // would throw a TypeError where a refusal belongs.
    const forbidden = Object.hasOwn(GWS_RUN_FORBIDDEN, service)
      ? GWS_RUN_FORBIDDEN[service]
      : undefined;
    if (forbidden?.test(path)) {
      // A specific refusal where we have one. The read rule below would
      // refuse this too; this just says why in words that name the hazard.
      return {
        ok: false,
        reason: `send refused: gws_run may not reach ${service} ${path} from a test run`,
      };
    }

    /* THE ONE WRITE `gws_run` MAY MAKE, and it is this narrow on purpose.
     *
     * We ship no tool that trashes a message, so without this every mail
     * case leaves its evidence in two mailboxes for ever: roughly ten
     * messages a run, which is why the smoke sheet runs them weekly and
     * asks for a residue count. HQ ruled the runner may clean up after
     * itself the same way the agent smoke does.
     *
     * It is ONE service, ONE resource and ONE verb. Everything else about
     * `gws_run` is unchanged, including the read allowlist that carries the
     * real guarantee. And it is only reachable through
     * `ctx.trashOwnMessage`, which refuses any message whose subject does
     * not carry this run's own stamp and the smoke prefix — so the blast
     * radius is mail this run sent. A test refuses any case that calls it
     * directly, because that check lives in the source, not here. */
    if (service === "gmail" && path === "users.messages.trash") {
      /* THE GUARD ENFORCES THIS, NOT A COMMENT ABOUT THE HELPER.
       *
       * The first version returned ok for ANY trash with ANY id, and the
       * stamp check that made it safe lived in `ctx.trashOwnMessage` —
       * which nothing obliged a case to use. A case could assemble the call
       * itself and trash arbitrary mail in a real mailbox, with a source
       * grep as the only thing in the way, and any spelling that grep did
       * not anticipate walked past it.
       *
       * So the helper hands the guard the id it has just verified, for that
       * one call. An id the helper did not verify is refused here, where
       * the decision is made, and the guard and the check can no longer
       * drift apart. The grep test stays as belt and braces. */
      const id = String((args.params as Record<string, unknown> | undefined)?.id ?? "").trim();
      if (id === "") return { ok: false, reason: "send refused: a trash call names no message" };
      if (!opts.trashable?.has(id)) {
        return {
          ok: false,
          reason:
            "send refused: a message may only be trashed through trashOwnMessage, which checks it carries this run's stamp",
        };
      }
      return { ok: true };
    }

    /* EVERY SEGMENT, NOT JUST THE LAST ONE.
     *
     * The client builds its argument vector as
     * `[service, ...resource.split("."), method]`, so the verb the CLI ends
     * up resolving does not have to be the one in `method`. Checking only
     * `method` let a write ride in the resource: `users.messages.send` with
     * method `get` read as a permitted read here, while the argv carried
     * `send`. Nothing in this suite does that, and the comment above
     * promising `gws_run` MAY ONLY READ was still wider than the code.
     *
     * A write verb anywhere in the path is now refused, whichever position
     * the CLI resolves. Real resources are nouns — `users.messages`,
     * `users.settings.sendAs` — so a segment that is a write verb has no
     * legitimate reason to be there. */
    const segments = String(args.resource ?? "")
      .toLowerCase()
      .split(".")
      /* PER SEGMENT, NOT THE WHOLE STRING. Trimming the resource before
       * splitting it leaves interior whitespace inside a segment, and
       * `users.messages. send` then read as a segment the set does not
       * hold. Probe-confirmed against this guard before the change. */
      .map((segment) => segment.trim())
      .filter(Boolean);
    const smuggled = segments.find((segment) => WRITE_VERBS.has(segment));
    if (smuggled) {
      return {
        ok: false,
        reason: `send refused: gws_run may only read, and ${smuggled} in the resource path is not a read`,
      };
    }

    if (!READ_METHODS.has(verb)) {
      return {
        ok: false,
        reason: `send refused: gws_run may only read, and ${verb || "that method"} through ${service || "an unnamed service"} is not a read`,
      };
    }
    return { ok: true };
  }

  if (reader === null) {
    return { ok: false, reason: "send refused: no reader mailbox is mapped for this run" };
  }

  if (SHARING_TOOLS.has(name)) {
    const email = String(args.email ?? "").trim().toLowerCase();
    const permitted = new Set([reader, ...(sender ? [sender] : [])]);
    if (!permitted.has(email)) {
      return { ok: false, reason: "send refused: a file may be shared only with the reader or sender mailbox" };
    }
    if (args.notify !== false) {
      return { ok: false, reason: "send refused: a share from a test run must pass notify false" };
    }
    return { ok: true };
  }

  if (CALENDAR_NOTIFYING_TOOLS.has(name)) {
    /**
     * AN INVITATION, AN UPDATE AND A CANCELLATION ARE ALL SENDS, and all
     * three default to notifying EVERY attendee.
     *
     * This block was briefly wrong in both halves and both mistakes are
     * worth recording, because each looked like diligence.
     *
     * I checked the plugin's schema for `send_updates`, did not find it, and
     * removed the rule that required it. It is there: it arrives through a
     * spread (`...sendUpdatesParam("invite")`), which the property listing I
     * grepped could not show. The handler defaults it to `"all"`. So the
     * rule I deleted was the only thing stopping Google mailing the
     * invitation, and the comment I left told the next person not to restore
     * it.
     *
     * And the attendee check itself was inert: the tool takes `attendees` as
     * a COMMA-SEPARATED STRING, while the guard tested `Array.isArray`. The
     * array shape existed only in my tests, so a real call skipped the loop
     * and returned ok. A guard that only its own tests can trigger is worse
     * than none, because it is believed.
     */
    return checkCalendar(name, args, reader, sender, opts.calendar);
  }

  /* AN ARGUMENT WITH NO RULE IS REFUSED (Gmail parity). The rules below read
   * the fields they know; a recipient-shaped field they do not know would pass
   * unread, which is how the calendar attendee check once went inert. */
  if (Object.hasOwn(GMAIL_ARGUMENTS, name)) {
    const known = new Set(GMAIL_ARGUMENTS[name]);
    for (const key of Object.keys(args)) {
      if (!known.has(key)) return { ok: false, reason: `send refused: ${name} carries ${key}, which the guard has no rule for` };
    }
  }

  /* A REPLY DRAFT IS CHECKED AS A REPLY. With reply_to_message_id the plugin
   * addresses the draft from the original, by gmail_reply's own functions, so
   * its to and subject may be absent and the original is what decides. It
   * may reach the sender as a reply may: a draft is not sent, and the send of
   * any draft (`gmail_send_draft`) reads the stored draft and allows the
   * reader alone. Anything but an absent or null id is checked this way. */
  if (name === "gmail_create_draft" && args.reply_to_message_id !== undefined && args.reply_to_message_id !== null) {
    return checkReply(args, args.reply_to_message_id, permittedFor("gmail_reply", reader, sender), opts.lookups);
  }

  /* A MERGE IS CHECKED ON THE DRAFT IT WRITES. With merge the plugin keeps
   * every field the call does not pass from the stored draft, so the
   * recipients and subject that matter are the stored ones with the call's
   * over them, read now, as the plugin reads them: a string argument wins, an
   * empty one clears the field. Reader only, as every draft is. Anything but
   * an absent or false merge is checked this way. */
  if (name === "gmail_update_draft" && args.merge !== undefined && args.merge !== false) {
    const stored = await opts.lookups.readDraft(String(args.draft_id ?? ""));
    if (!stored) return { ok: false, reason: "send refused: the draft to merge into could not be read first" };
    const pick = (key: "to" | "cc" | "bcc" | "subject") => (typeof args[key] === "string" ? (args[key] as string) : stored[key]);
    const merged = { to: pick("to"), cc: pick("cc"), bcc: pick("bcc") };
    const recipients = checkRecipients(merged, new Set([reader]));
    if (!recipients.ok) return recipients;
    if (!subjectOk(pick("subject"))) {
      return { ok: false, reason: `send refused: the merged draft's subject must carry ${SUBJECT_PREFIX}` };
    }
    return { ok: true };
  }

  /* FORWARD CARRIES NO SUBJECT OF ITS OWN. It derives one from the message
   * it forwards, so requiring `[smoke]` in `args.subject` asked for an
   * argument the tool does not accept and refused every forward there could
   * ever be. The subject that matters is the ORIGINAL's, which is the same
   * thing the reply branch checks and for the same reason. */
  if (name === "gmail_forward") {
    const permitted = permittedFor(name, reader, sender);
    const recipients = checkRecipients(args, permitted, "the reader or sender mailbox");
    if (!recipients.ok) return recipients;

    const original = await opts.lookups.readMessage(String(args.message_id ?? ""));
    if (!original) {
      return { ok: false, reason: "send refused: the message being forwarded could not be read" };
    }
    if (!subjectOk(original.subject)) {
      return {
        ok: false,
        reason: `send refused: the forwarded message's subject does not carry ${SUBJECT_PREFIX}`,
      };
    }
    return { ok: true };
  }

  if (ARG_RECIPIENT_TOOLS.has(name)) {
    // `gmail_forward` may also reach the configured sender; every other
    // tool in this set is reader-only and the refusal text says so.
    const permitted = permittedFor(name, reader, sender);
    const recipients = checkRecipients(
      args,
      permitted,
      permitted.size > 1 ? "the reader or sender mailbox" : "the reader mailbox"
    );
    if (!recipients.ok) return recipients;
    if (!subjectOk(args.subject)) {
      return { ok: false, reason: `send refused: the subject must carry ${SUBJECT_PREFIX}` };
    }
    /* A SEND INTO A THREAD (Gmail parity) reaches only a thread this run
     * made: every message in it carries this run's stamp, so a case cannot
     * drop mail into a real conversation in a fixture mailbox. An empty
     * thread_id is no thread to the plugin, and none here. */
    if (name === "gmail_send" && !absent(args.thread_id)) {
      if (typeof args.thread_id !== "string") return { ok: false, reason: "send refused: gmail_send's thread_id is not a string" };
      const thread = await checkOwnThread("gmail_send with thread_id", args.thread_id, opts.lookups, opts.runStamp ?? "");
      if (!thread.ok) return thread;
    }
    return { ok: true };
  }

  if (name === "gmail_send_draft") {
    const draftId = String(args.draft_id ?? "");
    const stored = await opts.lookups.readDraft(draftId);
    if (!stored) return { ok: false, reason: "send refused: the draft could not be read before sending" };
    // A STORED DRAFT IS READER-ONLY, whatever the tool that sends it. The
    // widening is for reply and forward, which is where the threading
    // evidence has to come back to us; a draft chooses its own recipients
    // at creation and has no such need.
    const recipients = checkRecipients(stored, new Set([reader]));
    if (!recipients.ok) return recipients;
    if (!subjectOk(stored.subject)) {
      return { ok: false, reason: `send refused: the stored draft's subject must carry ${SUBJECT_PREFIX}` };
    }
    return { ok: true };
  }

  /* gmail_reply: see checkReply. */
  return checkReply(args, args.message_id, permittedFor(name, reader, sender), opts.lookups);
}

/* ---------------------------------------------------------------------------
 * NOTION (SCRUM-366, stage 2)
 *
 * A Notion write puts nothing in an inbox, but it changes a workspace other
 * people read, and two of its shapes do reach a person: a comment or a page
 * that mentions someone notifies them, and a person property names them. So
 * the rule has the same shape as the mail rule, an allowlist of what a run
 * may touch, and is checked here before dispatch:
 *
 *  - the configured fixtures: the page `notionPage` (as a parent or a
 *    target), the data source `notionDataSource` and the database
 *    `notionDatabase`;
 *  - what THIS RUN created, recognised by id: the dispatch records the id
 *    each create returned (`recordNotionCreated`), so an object counts as
 *    the run's only when a create through this same guarded dispatch
 *    answered with it. Every create is also required to carry the smoke
 *    prefix and the run stamp in its title or name, so what a run leaves
 *    behind can be found by a search; the label is not what grants access,
 *    because anyone in the workspace can type a title;
 *  - comments: new ones only on the fixture page (or in a discussion the run
 *    started there), edited or deleted only when the run created them.
 *  - a file (`notion_attach_file`, SCRUM-501): only on a page this run
 *    created, and only a file the run supplies (a content or upload
 *    reference), because no tool takes a block back off a page.
 *
 * On the fixtures themselves the write is narrowed further: the fixture page
 * is never trashed, templated, moved, wholly replaced or stripped of child
 * pages, and the fixture data source is never trashed or renamed, and only
 * properties whose name carries the run stamp are added, changed or removed
 * on it. A mention of a user in markdown, an "@" in a comment, and a Notion
 * id outside the scope inside a property value or schema (people, relations,
 * templates) are refused.
 *
 * Ids are compared bare: 32 hex digits, dashed or not, any case. A URL is
 * refused rather than parsed, so the guard can never read a different id
 * out of an argument than the plugin does.
 *
 * WHAT IT CANNOT SEE: the content a duplicate copies (it reads the source
 * page at call time; the case checks the fixture page has no child page
 * first), and what Notion does with a filter or a view configuration, which
 * are passed through unread because they write to nothing but the view.
 * ------------------------------------------------------------------------- */

/** The reads. Every other `notion_` tool is a write and needs a rule below,
 * or it is refused: a new write tool fails closed until it has one. */
const NOTION_READS = new Set([
  "notion_search",
  "notion_get_page",
  "notion_get_database",
  "notion_query_data_source",
  "notion_get_comments",
  "notion_list_users",
  "notion_list_meeting_notes",
]);

/** Ids of what this run created, bare (undashed, lower case). One set per
 * kind, because a page id is not a data source id even where Notion would
 * resolve one to the other. */
export type NotionCreated = {
  pages: Set<string>;
  databases: Set<string>;
  dataSources: Set<string>;
  views: Set<string>;
  comments: Set<string>;
  discussions: Set<string>;
};

export function newNotionCreated(): NotionCreated {
  return {
    pages: new Set(),
    databases: new Set(),
    dataSources: new Set(),
    views: new Set(),
    comments: new Set(),
    discussions: new Set(),
  };
}

/** What a run may write to in Notion. A fixture of null is not configured,
 * and every Notion write is refused while the page is not. */
export type NotionScope = {
  page: string | null;
  dataSource: string | null;
  database: string | null;
  created: NotionCreated;
};

const BARE_NOTION_ID = /^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const NOTION_ID_ANYWHERE =
  /(?<![0-9a-f])(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?![0-9a-f])/gi;

/** A bare Notion id, undashed and lower case, or null for anything else. */
function notionKey(value: unknown): string | null {
  if (typeof value !== "string" || !BARE_NOTION_ID.test(value)) return null;
  return value.replace(/-/g, "").toLowerCase();
}

/**
 * Record what a Notion create answered with, so later writes in the run may
 * reach it. Reads the plugin's answer for the five tools that create, and
 * nothing else; an answer with no id (an async task, prose, an error) adds
 * nothing. Never throws: a create the guard cannot read is a create the run
 * cannot touch again, which leaves residue and is reported as such.
 */
export function recordNotionCreated(created: NotionCreated, tool: string, text: string): void {
  const name = toolSuffix(tool);
  let body: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    body = parsed as Record<string, unknown>;
  } catch {
    return;
  }
  const add = (set: Set<string>, value: unknown) => {
    const key = notionKey(value);
    if (key) set.add(key);
  };
  switch (name) {
    case "notion_create_page":
    case "notion_duplicate_page":
      add(created.pages, body.id);
      return;
    case "notion_create_database":
      add(created.databases, body.id);
      for (const ds of Array.isArray(body.data_sources) ? body.data_sources : []) {
        add(created.dataSources, (ds as Record<string, unknown> | null)?.id);
      }
      return;
    case "notion_create_view":
      add(created.views, body.id);
      return;
    case "notion_create_comment":
      add(created.comments, body.id);
      add(created.discussions, body.discussion_id);
      return;
  }
}

/** Set as the plugin reads it: present, and not null. */
const given = (args: Record<string, unknown>, key: string) => args[key] !== undefined && args[key] !== null;

/** A user mention in Notion's enhanced markdown notifies the person. */
const MARKDOWN_MENTION = /<mention-user|user:\/\//i;
/** A comment takes plain text today; "@" is refused as well, so a plugin
 * that starts reading mentions from the text cannot start notifying. */
const COMMENT_MENTION = /@|<mention|user:\/\//i;

function checkNotion(name: string, args: Record<string, unknown>, scope: NotionScope | undefined, runStamp: string): SendCheck {
  if (NOTION_READS.has(name)) return { ok: true };
  const refuse = (why: string): SendCheck => ({ ok: false, reason: `send refused: ${name} ${why}` });

  if (!scope) return refuse("is a Notion write, and this run was given no Notion scope");
  const fixturePage = notionKey(scope.page);
  if (!fixturePage) return refuse("is a Notion write, and no fixture page is configured for this run");
  if (runStamp === "") return refuse("needs this run's stamp to label what it creates, and none was given");
  const fixtureDs = notionKey(scope.dataSource);
  const fixtureDb = notionKey(scope.database);
  const { created } = scope;

  const labelled = (value: unknown) =>
    typeof value === "string" && value.includes(SUBJECT_PREFIX) && value.includes(runStamp);
  const isPage = (k: string | null) => k !== null && (k === fixturePage || created.pages.has(k));
  const isDs = (k: string | null) => k !== null && (k === fixtureDs || created.dataSources.has(k));
  const isDb = (k: string | null) => k !== null && (k === fixtureDb || created.databases.has(k));
  const inScope = new Set<string>([
    fixturePage,
    ...(fixtureDs ? [fixtureDs] : []),
    ...(fixtureDb ? [fixtureDb] : []),
    ...created.pages,
    ...created.dataSources,
    ...created.databases,
  ]);
  /** An id anywhere in a free-form value (a property value, a schema) that
   * the run may not point at: a person, a stranger's page or data source. */
  const strangerIdIn = (value: unknown): boolean => {
    if (value === undefined || value === null) return false;
    const found = JSON.stringify(value).match(NOTION_ID_ANYWHERE) ?? [];
    return found.some((id) => !inScope.has(id.replace(/-/g, "").toLowerCase()));
  };
  /** The parent of a page write: exactly one, and in scope. */
  const parentOk = (): SendCheck | null => {
    const page = given(args, "parent_page_id");
    const ds = given(args, "parent_data_source_id");
    if (page === ds) return refuse("must name exactly one parent");
    if (page && !isPage(notionKey(args.parent_page_id))) {
      return refuse("may only put a page under the fixture page or a page this run created, named by a bare id");
    }
    if (ds && !isDs(notionKey(args.parent_data_source_id))) {
      return refuse("may only put a page in the fixture data source or one this run created, named by a bare id");
    }
    return null;
  };
  const templateOk = (): SendCheck | null =>
    given(args, "template") && args.template !== "default"
      ? refuse("may only apply the data source's default template from a test run")
      : null;

  switch (name) {
    case "notion_create_page": {
      const parent = parentOk();
      if (parent) return parent;
      if (!labelled(args.title)) return refuse(`must title what it creates with ${SUBJECT_PREFIX} and this run's stamp`);
      if (typeof args.content === "string" && MARKDOWN_MENTION.test(args.content)) return refuse("may not mention a user");
      if (strangerIdIn(args.properties)) return refuse("may not set a property to a person or to an object outside the fixtures");
      return templateOk() ?? { ok: true };
    }

    case "notion_update_page": {
      const page = notionKey(args.page_id);
      if (!isPage(page)) return refuse("may only change the fixture page or a page this run created, named by a bare id");
      if (page === fixturePage) {
        if (args.in_trash === true) return refuse("may not move the fixture page to the trash");
        if (given(args, "template")) return refuse("may not apply a template to the fixture page");
      } else if (args.title !== undefined && !labelled(args.title)) {
        return refuse(`must keep ${SUBJECT_PREFIX} and this run's stamp in the title of what the run created`);
      }
      if (strangerIdIn(args.properties)) return refuse("may not set a property to a person or to an object outside the fixtures");
      return templateOk() ?? { ok: true };
    }

    case "notion_update_page_content": {
      const page = notionKey(args.page_id);
      if (!isPage(page)) return refuse("may only edit the fixture page or a page this run created, named by a bare id");
      const markdown = [
        args.replace_with,
        args.insert,
        ...(Array.isArray(args.edits) ? args.edits.map((e) => (e as Record<string, unknown> | null)?.new_str) : []),
      ];
      if (markdown.some((m) => typeof m === "string" && MARKDOWN_MENTION.test(m))) return refuse("may not mention a user");
      if (page === fixturePage) {
        if (given(args, "replace_with")) return refuse("may not replace the fixture page's whole content; an edit is undone by its inverse");
        if (args.allow_deleting_content === true) return refuse("may not remove child pages or databases from the fixture page");
      }
      return { ok: true };
    }

    case "notion_move_page": {
      if (!created.pages.has(notionKey(args.page_id) ?? "")) return refuse("may only move a page this run created");
      return parentOk() ?? { ok: true };
    }

    case "notion_duplicate_page": {
      if (!isPage(notionKey(args.page_id))) return refuse("may only copy the fixture page or a page this run created");
      const parent = parentOk();
      if (parent) return parent;
      if (!labelled(args.title)) return refuse(`must title the copy with ${SUBJECT_PREFIX} and this run's stamp`);
      return { ok: true };
    }

    case "notion_create_comment": {
      const targets = ["page_id", "block_id", "discussion_id"].filter((k) => given(args, k));
      if (targets.length !== 1) return refuse("must name exactly one of page_id, block_id and discussion_id");
      const target = targets[0];
      const key = notionKey(args[target]);
      const ok = target === "discussion_id" ? created.discussions.has(key ?? "") : key === fixturePage;
      if (!ok) return refuse("may only comment on the fixture page, or reply in a discussion this run started");
      if (typeof args.text !== "string" || COMMENT_MENTION.test(args.text)) return refuse("may not mention anyone");
      return { ok: true };
    }

    case "notion_update_comment":
    case "notion_delete_comment": {
      if (!created.comments.has(notionKey(args.comment_id) ?? "")) return refuse("may only reach a comment this run created");
      if (name === "notion_update_comment" && (typeof args.text !== "string" || COMMENT_MENTION.test(args.text))) {
        return refuse("may not mention anyone");
      }
      return { ok: true };
    }

    case "notion_create_database": {
      if (!isPage(notionKey(args.parent_page_id))) {
        return refuse("may only create a database under the fixture page or a page this run created");
      }
      if (!labelled(args.title)) return refuse(`must title what it creates with ${SUBJECT_PREFIX} and this run's stamp`);
      if (strangerIdIn(args.properties)) return refuse("may not relate a property to a data source outside the fixtures");
      return { ok: true };
    }

    case "notion_update_data_source": {
      const ds = notionKey(args.data_source_id);
      if (!isDs(ds)) return refuse("may only change the fixture data source or one this run created, named by a bare id");
      if (strangerIdIn(args.properties)) return refuse("may not relate a property to a data source outside the fixtures");
      if (ds === fixtureDs && !created.dataSources.has(ds ?? "")) {
        if (args.in_trash === true) return refuse("may not move the fixture data source to the trash");
        if (given(args, "title")) return refuse("may not rename the fixture data source");
        const props = args.properties;
        if (props !== undefined && props !== null) {
          if (typeof props !== "object" || Array.isArray(props)) return refuse("properties must be a map of property names");
          for (const [prop, change] of Object.entries(props as Record<string, unknown>)) {
            if (!prop.includes(runStamp)) return refuse("may only change properties of the fixture data source whose name carries this run's stamp");
            const rename = change && typeof change === "object" ? (change as Record<string, unknown>).name : undefined;
            if (rename !== undefined && !(typeof rename === "string" && rename.includes(runStamp))) {
              return refuse("may not rename a property of the fixture data source to a name without this run's stamp");
            }
          }
        }
      }
      return { ok: true };
    }

    case "notion_create_view": {
      if (!isDb(notionKey(args.database_id))) return refuse("may only add a view to the fixture database or one this run created");
      if (!isDs(notionKey(args.data_source_id))) return refuse("may only show the fixture data source or one this run created");
      if (!labelled(args.name)) return refuse(`must name the view with ${SUBJECT_PREFIX} and this run's stamp`);
      return { ok: true };
    }

    case "notion_attach_file": {
      // A block cannot be taken back off a page by any tool here, so the file
      // goes only on a page this run created, which its cleanup trashes. The
      // file is one the run supplies itself, never a reference that would
      // carry someone's mail or Drive file into Notion.
      if (!created.pages.has(notionKey(args.page_id) ?? "")) return refuse("may only put a file on a page this run created, named by a bare id");
      const ref = args.file as Record<string, unknown> | null | undefined;
      const type = ref && typeof ref === "object" ? ref.type : undefined;
      if (type !== "content" && type !== "upload") return refuse("may only put a file the run supplies (a content or upload reference)");
      return { ok: true };
    }

    case "notion_update_view": {
      if (!created.views.has(notionKey(args.view_id) ?? "")) return refuse("may only change a view this run created, named by a bare id");
      if (args.name !== undefined && !labelled(args.name)) return refuse(`must keep ${SUBJECT_PREFIX} and this run's stamp in the view's name`);
      return { ok: true };
    }

    default:
      return refuse("is a Notion write with no rule in the send guard, so a test run may not call it");
  }
}

/* ---------------------------------------------------------------------------
 * BREVO (SCRUM-468)
 *
 * A Brevo write can reach every contact on a list in one call, and a sent
 * email cannot be recalled. So the rule is the narrowest of any connector:
 *
 *  - the reads pass;
 *  - `campaign_send` and `email_send` are refused, always: a test run never
 *    sends a real campaign or a transactional email (both are uncovered on
 *    purpose, in scenarios.ts);
 *  - `campaign_send_test` only for the fixture draft campaign, and only to
 *    the reader mailbox;
 *  - `contact_update` only on the fixture contact; `list_members_update`
 *    only that contact, only on the fixture second list;
 *  - `campaign_update` and `campaign_set_status` only on the fixture draft
 *    campaign, and the status only one that sends nothing (draft, archive,
 *    darchive);
 *  - every other write is refused: a new write tool fails closed until it
 *    has a rule here.
 *
 * Keyed on the plugin's namespace, not the bare name: Brevo's tool names
 * carry no service prefix, and `campaign_send` must never fall through to
 * the mail rule above.
 * ------------------------------------------------------------------------- */

const BREVO_READS = new Set([
  "account_get",
  "contacts_search",
  "contact_get",
  "lists_get",
  "campaigns_list",
  "campaign_get",
  "campaign_export_recipients",
  "process_get",
  "email_stats",
  "templates_get",
  "email_log",
]);

/** The fixtures a Brevo write may reach, by key. Null when not configured,
 * which refuses every write that needs it. */
export type BrevoScope = {
  contact: string | null;
  secondList: string | null;
  draftCampaign: string | null;
};

const lc = (v: unknown) => (typeof v === "string" ? v.trim().toLowerCase() : null);
const sameId = (v: unknown, fixture: string | null) => fixture !== null && v !== undefined && String(v) === fixture;

export function checkBrevo(name: string, args: Record<string, unknown>, scope: BrevoScope | undefined, readerEmail: string | null): SendCheck {
  if (BREVO_READS.has(name)) return { ok: true };
  const no = (reason: string): SendCheck => ({ ok: false, reason: `brevo refused: ${reason}` });
  if (!scope) return no("no Brevo scope for this run");
  switch (name) {
    case "campaign_send":
    case "email_send":
      return no(`${name} sends real email, and a test run never does`);
    case "campaign_send_test": {
      if (!sameId(args.campaign_id, scope.draftCampaign)) return no("a test send only of the fixture draft campaign");
      const reader = lc(readerEmail);
      const emails = Array.isArray(args.emails) ? args.emails.map(lc) : [];
      if (reader === null || emails.length === 0 || emails.some((e) => e !== reader)) return no("a test send only to the reader mailbox");
      return { ok: true };
    }
    case "contact_update":
      return lc(args.identifier) !== null && lc(args.identifier) === lc(scope.contact) ? { ok: true } : no("contact_update only on the fixture contact");
    case "list_members_update": {
      if (!sameId(args.list_id, scope.secondList)) return no("list_members_update only on the fixture second list");
      const all = [...(Array.isArray(args.add) ? args.add : []), ...(Array.isArray(args.remove) ? args.remove : [])].map(lc);
      return all.length > 0 && all.every((e) => e !== null && e === lc(scope.contact)) ? { ok: true } : no("list_members_update only the fixture contact");
    }
    case "campaign_update":
      return sameId(args.campaign_id, scope.draftCampaign) ? { ok: true } : no("campaign_update only on the fixture draft campaign");
    case "campaign_set_status":
      if (!sameId(args.campaign_id, scope.draftCampaign)) return no("campaign_set_status only on the fixture draft campaign");
      return ["draft", "archive", "darchive"].includes(String(args.status)) ? { ok: true } : no("a status that sends nothing: draft, archive or darchive");
    default:
      return no(`${name} has no rule for a test run`);
  }
}

/* ---------------------------------------------------------------------------
 * SLACK (SCRUM-454)
 *
 * A Slack post or direct message notifies people the moment it lands, and
 * the connector has nothing that takes the notification back. So a test
 * run's Slack writes are held to two places, checked before dispatch:
 *
 *  - the fixture channel `slackChannel`, named by its bare id exactly as
 *    configured (a `#name` is refused rather than resolved, so the guard can
 *    never read a different channel out of an argument than the plugin does).
 *    A post may start a message there, or reply in a thread this run
 *    started; an edit or a reaction reaches only a message this run posted,
 *    known BY TS: the dispatch records the ts each post in the fixture
 *    channel answered with (`recordSlackPosted`);
 *  - the test user's own DM: `slack_dm_send` only to the address the `slack`
 *    role maps to, by that address (an id is refused, since the guard cannot
 *    compare one without a lookup), with the same address as the expectation.
 *
 * Every message carries the smoke prefix and the run stamp, and none may
 * hold "@" or a "<@", "<!" or "<#" token: a mention, @here, @channel or a
 * user group would notify people outside the run.
 *
 * WHAT IT CANNOT SEE: what Slack does with a reaction's emoji name (passed
 * through), and whether the configured channel has members besides the test
 * user. The fixture channel is meant to be one only the suite posts in.
 * ------------------------------------------------------------------------- */

/** The reads. Every other `slack_` tool is a write and needs a rule below,
 * or it is refused: a new write tool fails closed until it has one. */
const SLACK_READS = new Set([
  "slack_channels_list",
  "slack_messages_search",
  "slack_channel_history",
  "slack_thread_read",
  "slack_users_lookup",
  "slack_files_list",
]);

/** The ts of every message this run posted in the fixture channel. */
export type SlackPosted = Set<string>;

export function newSlackPosted(): SlackPosted {
  return new Set();
}

/** What a run may write to in Slack. A null channel or self is not
 * configured, and the writes that need it are refused. */
export type SlackScope = {
  /** The fixture channel's id (`slackChannel`). */
  channel: string | null;
  /** The address the `slack` role maps to: the only DM recipient. */
  self: string | null;
  posted: SlackPosted;
};

/**
 * Record the ts a post in the fixture channel answered with, so later writes
 * in the run may reach that message. Reads the plugin's answer for
 * `slack_message_post` only, and only when it names the fixture channel.
 * Never throws: a post the guard cannot read is one the run cannot touch
 * again.
 */
export function recordSlackPosted(posted: SlackPosted, fixtureChannel: string | null, tool: string, text: string): void {
  if (toolSuffix(tool) !== "slack_message_post" || !fixtureChannel) return;
  try {
    const body: unknown = JSON.parse(text);
    if (!body || typeof body !== "object" || Array.isArray(body)) return;
    const { channel, ts } = body as { channel?: { id?: unknown }; ts?: unknown };
    if (channel?.id === fixtureChannel && typeof ts === "string" && ts !== "") posted.add(ts);
  } catch {
    return;
  }
}

/** A mention, @here, @channel, @everyone, a user group or a channel link. */
const SLACK_NOTIFYING = /@|<[@!#]/;

function checkSlack(name: string, args: Record<string, unknown>, scope: SlackScope | undefined, runStamp: string): SendCheck {
  if (SLACK_READS.has(name)) return { ok: true };
  const refuse = (why: string): SendCheck => ({ ok: false, reason: `send refused: ${name} ${why}` });

  if (!scope) return refuse("is a Slack write, and this run was given no Slack scope");
  if (runStamp === "") return refuse("needs this run's stamp to label what it sends, and none was given");

  const textOk = (): SendCheck | null => {
    const text = args.text;
    if (typeof text !== "string" || !text.includes(SUBJECT_PREFIX) || !text.includes(runStamp)) {
      return refuse(`must carry ${SUBJECT_PREFIX} and this run's stamp in its text`);
    }
    if (SLACK_NOTIFYING.test(text)) return refuse("may not mention or notify anyone: no @ and no <@, <! or <# in a test run");
    return null;
  };
  const inFixture = (): SendCheck | null => {
    if (!scope.channel) return refuse("is a Slack write, and no fixture channel is configured for this run");
    return args.channel === scope.channel
      ? null
      : refuse("may only reach the fixture channel, named by its id exactly as configured");
  };
  const ownMessage = (key: string): SendCheck | null => {
    const ts = args[key];
    return typeof ts === "string" && scope.posted.has(ts) ? null : refuse(`may only reach a message this run posted (${key})`);
  };

  switch (name) {
    case "slack_message_post": {
      const thread = args.thread_ts !== undefined && args.thread_ts !== null && args.thread_ts !== "";
      return inFixture() ?? (thread ? ownMessage("thread_ts") : null) ?? textOk() ?? { ok: true };
    }
    case "slack_message_update":
      return inFixture() ?? ownMessage("ts") ?? textOk() ?? { ok: true };
    case "slack_reactions_add":
      return inFixture() ?? ownMessage("ts") ?? { ok: true };
    case "slack_dm_send": {
      if (!scope.self) return refuse("is a direct message, and no test user is mapped for this run");
      const self = scope.self.trim().toLowerCase();
      const user = typeof args.user === "string" ? args.user.trim().toLowerCase() : "";
      const expected = typeof args.expected_user_email === "string" ? args.expected_user_email.trim().toLowerCase() : "";
      if (user !== self || expected !== self) {
        return refuse("may only message the test user's own DM, named by the address the slack role maps to");
      }
      return textOk() ?? { ok: true };
    }
    default:
      return refuse("is a Slack tool the send guard has no rule for, so it is refused in a test run");
  }
}

/* ---------------------------------------------------------------------------
 * A VENDOR'S OWN TOOLS (SCRUM-511)
 *
 * A connector whose vendor serves the tools has no registry rows of ours, so
 * nothing here can know a vendor tool as a read by its name alone. Each one
 * a test run may call has a rule below, keyed on its whole name; any other
 * tool under a vendor's prefix is refused, so a tool the vendor adds fails
 * closed until it has a rule.
 *
 * PostHog serves ONE tool, `exec`, which runs every PostHog command, reads
 * and writes alike. So the rule reads the command, with the same parser the
 * gateway uses to name the call (`parseExecCommand`):
 *
 *  - the verbs that only describe PostHog's tools pass: help, tools, search,
 *    info, schema;
 *  - `call` passes only for the PostHog tools listed in
 *    `POSTHOG_CALLABLE`, each a read, and only with no flag but `--json`
 *    ahead of the tool's name: a flag that took a value would move where
 *    PostHog reads the name, and the guard would have checked another word;
 *  - a command holding `--confirm` anywhere is refused, whatever its verb:
 *    that flag is how PostHog is told to go ahead with a change;
 *  - a command of more than one line is refused, because only the first
 *    line is read here;
 *  - anything else is refused: a command that is not a string, an unknown
 *    verb, a call of any other tool.
 *
 * WHAT IT CANNOT SEE: what an allowed PostHog tool does with its input. The
 * two allowed today change nothing in PostHog; a tool joins the list only
 * once that is known of it. A refusal never repeats the command, which can
 * hold a query or a person's data.
 * ------------------------------------------------------------------------- */

/** The `exec` verbs that change nothing: they describe PostHog's tools. */
const POSTHOG_READ_VERBS: ReadonlySet<string> = new Set(["help", "tools", "search", "info", "schema"]);

/** The PostHog tools a test run may `call`. Every other one is refused. */
const POSTHOG_CALLABLE: ReadonlySet<string> = new Set(["project-get", "execute-sql"]);

const VENDOR_TOOL_RULES: Record<string, (args: Record<string, unknown>) => SendCheck> = {
  posthog__exec: checkPostHogExec,
};

function checkVendorTool(tool: string, args: Record<string, unknown>): SendCheck {
  const rule = Object.hasOwn(VENDOR_TOOL_RULES, tool) ? VENDOR_TOOL_RULES[tool] : undefined;
  if (!rule) {
    return { ok: false, reason: `send refused: ${tool} is a vendor's tool the send guard has no rule for, so a test run may not call it` };
  }
  return rule(args);
}

function checkPostHogExec(args: Record<string, unknown>): SendCheck {
  const refuse = (why: string): SendCheck => ({ ok: false, reason: `send refused: posthog__exec ${why}` });
  const allowed = `a test run may send only the verbs ${[...POSTHOG_READ_VERBS].join(", ")}, or a call of ${[...POSTHOG_CALLABLE].join(" or ")}`;

  const command = args.command;
  if (typeof command !== "string") return refuse(`needs its command as a string; ${allowed}`);
  if (command.includes("--confirm")) return refuse("may not carry --confirm in a test run, whatever the command");
  if (/[\r\n]/.test(command.trim())) return refuse("takes one command on one line in a test run");

  const { verb, tool } = parseExecCommand(command);
  if (POSTHOG_READ_VERBS.has(verb)) return { ok: true };
  if (verb !== "call") return refuse(`was sent a verb the send guard does not know; ${allowed}`);

  // The words between the verb and the tool's name, which the parser skips.
  const flags = command.trim().split(/\s+/).slice(1);
  const ahead = flags.slice(0, Math.max(flags.findIndex((w) => !w.startsWith("--")), 0));
  if (ahead.some((flag) => flag !== "--json")) return refuse("may carry no flag but --json ahead of the tool it calls");
  if (tool === undefined || !POSTHOG_CALLABLE.has(tool)) return refuse(`was sent a call of a PostHog tool that is not on its list; ${allowed}`);
  return { ok: true };
}
