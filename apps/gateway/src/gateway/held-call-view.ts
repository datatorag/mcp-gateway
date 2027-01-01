import { createHash } from "node:crypto";
import type { HeldLine, HeldView } from "./held-calls";

/**
 * What the approval page shows of a held call, and what the yes is tied to
 * beyond its arguments.
 *
 * Every argument is shown, under its own name. Some calls only point at what
 * they send: a stored draft, a message to forward, a file, an event. For
 * those the thing itself is read first, with the user's own token, so the
 * page can say what it is.
 *
 * WHAT A CALL POINTS AT IS PART OF THE YES when the agent could change it: a
 * stored draft, and a Drive file that goes out with a mail. A yes holds only
 * while each is as it was when the page showed it, and a call whose draft or
 * file cannot be read cannot be approved. Each is read a moment before the
 * call is sent, not in the same step, so an edit in that moment is not seen.
 */

/** What each tool is called on the page. */
const TITLES: Readonly<Record<string, string>> = {
  "gws-mcp__calendar_create_event": "Create a calendar event with other people",
  "gws-mcp__calendar_respond_to_event": "Answer an invitation with a note",
  "gws-mcp__calendar_update_event": "Change a calendar event",
  "gws-mcp__drive_delete_trashed_file": "Delete a file for good",
  "gws-mcp__drive_share_file": "Share a file",
  "gws-mcp__gmail_forward": "Forward an email",
  "gws-mcp__gmail_reply": "Reply to an email",
  "gws-mcp__gmail_send": "Send an email",
  "gws-mcp__gmail_send_draft": "Send a draft",
  "gws-mcp__gws_run": "Run a Google API call that changes something",
};
export const titleOf = (tool: string): string => TITLES[tool] ?? tool;

/** Shown whole up to here. What is cut is said, never dropped in silence. */
const MAX_VALUE_CHARS = 20_000;

/** Characters that draw nothing or turn the text around: shown as a word, so
 * a page cannot read one way and the message another. The joiners emoji use
 * (U+200C and U+200D) are left alone. */
const UNSEEN = /[\u00ad\u061c\u115f\u1160\u17b4\u17b5\u2800\u3164\uffa0\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\ufeff]|[\u{e0000}-\u{e007f}]/gu;

export function shown(value: unknown): string {
  const text = typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? String(value));
  const seen = text.replace(UNSEEN, "[hidden character]");
  return seen.length <= MAX_VALUE_CHARS
    ? seen
    : `${seen.slice(0, MAX_VALUE_CHARS)}\n[${(seen.length - MAX_VALUE_CHARS).toLocaleString("en-US")} more characters are not shown]`;
}

/** `expected_to` reads as `Expected to`. */
const labelOf = (name: string): string => name.charAt(0).toUpperCase() + name.slice(1).replaceAll("_", " ");

/** An attachment whose bytes are in the call is shown by its name and size:
 * base64 says nothing to a reader. Only there. A long text anywhere else is
 * what the call says, and is shown. */
function withoutBytes(name: string, value: unknown): unknown {
  if (name !== "attachments" || !Array.isArray(value)) return value;
  return value.map((entry: unknown) =>
    isObject(entry) && entry.type === "content" && typeof entry.base64 === "string"
      ? { ...entry, base64: `[${entry.base64.length.toLocaleString("en-US")} characters, encoded]` }
      : entry
  );
}
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Calls a read tool of the same plugin, as the call's own account, or as
 * another connected account the call names for a file. */
export type ReadTool = (tool: string, args: Record<string, unknown>, account?: string) => Promise<unknown>;

type Args = Readonly<Record<string, unknown>>;
type Answer = Record<string, unknown>;
const only = (a: Args, ...names: string[]) => Object.fromEntries(names.filter((n) => a[n] !== undefined).map((n) => [n, a[n]]));

/** Something a call points at: how it is read, what of it is shown, and, when
 * the yes depends on it, what says that it has not changed. */
type Pointer = {
  about: string;
  tool: string;
  args: Record<string, unknown>;
  account?: string;
  show: readonly string[];
  unchanged?: (answer: Answer) => unknown;
};

/** The parts of an attachment that stay the same from one read to the next.
 * Gmail issues its id anew each time. */
const steadyAttachment = (a: unknown) => (isObject(a) ? Object.fromEntries(Object.entries(a).filter(([k]) => !/^attachment_?id$/i.test(k))) : a);
const FILE_SHOWN = ["name", "mimeType", "owners", "modifiedTime", "webViewLink"] as const;

/** The Drive files that go out with a mail. Null when the attachments are not
 * the list the mail tools take, which is a call nobody can judge. */
function attachedFiles(tool: string, args: Args): Pointer[] | null {
  const list = args.attachments;
  // An event's attachments are links; nothing of the file is sent.
  if (!tool.startsWith("gws-mcp__gmail_") || list === undefined || list === null) return [];
  if (!Array.isArray(list)) return null;
  return list.flatMap((entry: unknown): Pointer[] => {
    const file = typeof entry === "string" ? { file_id: entry } : isObject(entry) ? entry : {};
    if (typeof file.file_id !== "string") return [];
    return [
      {
        about: "An attached file",
        tool: "drive_get_file",
        args: { file_id: file.file_id },
        ...(typeof file.account === "string" ? { account: file.account } : {}),
        show: FILE_SHOWN,
        unchanged: (answer) => [answer.id, answer.name, answer.modifiedTime],
      },
    ];
  });
}

const POINTERS: Readonly<Record<string, (a: Args) => Pointer[]>> = {
  "gws-mcp__gmail_send_draft": (a) => [
    {
      about: "The draft",
      tool: "gmail_get_draft",
      args: { ...only(a, "draft_id"), format: "html" },
      show: ["to", "cc", "bcc", "subject", "body", "html_body", "attachments"],
      // Every save of a draft gives it a new message.
      unchanged: (d) => [d.message_id, d.to, d.cc, d.bcc, d.subject, d.body, d.html_body, Array.isArray(d.attachments) ? d.attachments.map(steadyAttachment) : d.attachments],
    },
  ],
  "gws-mcp__gmail_forward": (a) => [
    { about: "The email it forwards", tool: "gmail_read", args: { ...only(a, "message_id"), text_only: true, max_body_chars: 4_000 }, show: ["from", "subject", "date", "body", "attachments"] },
  ],
  "gws-mcp__drive_share_file": (a) => [{ about: "The file", tool: "drive_get_file", args: only(a, "file_id"), show: FILE_SHOWN }],
  "gws-mcp__calendar_update_event": (a) => [
    { about: "The event as it is now", tool: "calendar_get_event", args: only(a, "event_id", "calendar_id"), show: ["summary", "start", "end", "attendees"] },
  ],
  "gws-mcp__calendar_respond_to_event": (a) => [
    { about: "The event", tool: "calendar_get_event", args: only(a, "event_id", "calendar_id"), show: ["summary", "organizer", "start"] },
  ],
};

/** The object a read tool answered, or null. */
function answerOf(result: unknown): Answer | null {
  const r = result as { isError?: boolean; content?: { type: string; text?: string }[] } | null;
  const text = r?.content?.find((part) => part.type === "text")?.text;
  if (!r || r.isError || typeof text !== "string") return null;
  try {
    const value: unknown = JSON.parse(text);
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

/** What a call points at, read before the user is asked. `unreadable` is a
 * call nobody can approve, because what it would send cannot be read. */
export type Pointed = { lines: HeldLine[]; binding: string | null } | "unreadable";

export async function readPointedAt(tool: string, args: Args, read: ReadTool): Promise<Pointed> {
  const files = attachedFiles(tool, args);
  if (files === null) return "unreadable";
  const pointers = [...(Object.hasOwn(POINTERS, tool) ? POINTERS[tool](args) : []), ...files];
  const answers = await Promise.all(pointers.map(async (p) => answerOf(await read(p.tool, p.args, p.account).catch(() => null))));

  const lines: HeldLine[] = [];
  const unchanged: unknown[] = [];
  for (const [n, pointer] of pointers.entries()) {
    const answer = answers[n];
    if (!answer) {
      if (pointer.unchanged) return "unreadable";
      lines.push({ label: pointer.about, value: "It could not be read. Check it before you approve." });
      continue;
    }
    if (pointer.unchanged) unchanged.push(pointer.unchanged(answer));
    for (const field of pointer.show) {
      const value = answer[field];
      if (value === undefined || value === null || value === "") continue;
      const label = labelOf(field.replace(/([A-Z])/g, " $1")).toLowerCase();
      lines.push({ label: `${pointer.about}: ${label}`, value: shown(field === "attachments" && Array.isArray(value) ? value.map(steadyAttachment) : value) });
    }
  }
  return { lines, binding: unchanged.length > 0 ? createHash("sha256").update(JSON.stringify(unchanged)).digest("hex") : null };
}

export function viewOf(call: { tool: string; account: string | null; client: string | null; args: Args }, pointed: HeldLine[]): HeldView {
  return {
    tool: call.tool,
    account: call.account,
    client: call.client,
    lines: [
      ...Object.entries(call.args)
        .filter(([, value]) => value !== undefined && value !== null)
        .map(([name, value]) => ({ label: labelOf(name), value: shown(withoutBytes(name, value)) })),
      ...pointed,
    ],
  };
}
