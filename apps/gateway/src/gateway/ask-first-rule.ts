import { GWS_RUN_NAME } from "./gws-run-held-methods";
import { mayReachOthers } from "./outward-targets";

/**
 * Which calls wait for the user when "Ask me first" is on.
 *
 * It covers sending mail, sharing a file, inviting people, and deleting for
 * good, all in Google. The line is the one skill runs draw
 * (`mayReachOthers`), on the tools named here and no others: a comment in an
 * issue or a page, and an edit to a file that is already shared, do not wait.
 * A call that names only the user's own addresses does not wait either.
 *
 * Nor does one that puts a file where other people already have access: a
 * move, a copy, or an upload into a shared folder, and a tab copied into a
 * shared spreadsheet. Nothing in such a call says who can open the place.
 *
 * `ask-first-rule.test.ts` holds the two lists together equal to the Google
 * tools the outward table does not class as the user's own work, so a new one
 * fails there until somebody decides.
 */
export const ASKED_FIRST: ReadonlySet<string> = new Set([
  "gws-mcp__calendar_create_event",
  "gws-mcp__calendar_respond_to_event",
  // The guests are not in its arguments, and every guest is sent the change.
  "gws-mcp__calendar_update_event",
  "gws-mcp__drive_delete_trashed_file",
  "gws-mcp__drive_share_file",
  "gws-mcp__gmail_forward",
  "gws-mcp__gmail_reply",
  "gws-mcp__gmail_send",
  "gws-mcp__gmail_send_draft",
  // The raw Google call can do any of the above.
  GWS_RUN_NAME,
]);

/** Classed as reaching others, and not asked about: guests are told that the
 * event is gone, in Google's words, and it carries no text of the caller's. */
export const NOT_ASKED_FIRST: ReadonlySet<string> = new Set(["gws-mcp__calendar_delete_event"]);

const RESPOND = "gws-mcp__calendar_respond_to_event";

/** Whether this call waits. `own` is the user's own addresses, as
 * `ownAddresses` builds them. */
export function waitsForUser(name: string, args: Readonly<Record<string, unknown>>, own: ReadonlySet<string>): boolean {
  if (!ASKED_FIRST.has(name)) return false;
  // Yes, no, or maybe is an answer the organizer asked for. A note with it is
  // free text to somebody else.
  if (name === RESPOND) return args.comment !== undefined && args.comment !== null && args.comment !== "";
  return mayReachOthers(name, args, own);
}

const REPLY = "gws-mcp__gmail_reply";

/**
 * Why a call that waits cannot be put to the user as it is, or null.
 *
 * - `reply-recipients`: a reply with no `expected_to` is addressed from the
 *   original mail, which its sender wrote. The user would approve without
 *   seeing who it goes to. The plugin holds a reply to `expected_to`.
 * - `raw-send`: a raw Gmail send names a draft by its id, or carries the whole
 *   mail encoded. Neither can be read on a page, and the mail tools can.
 */
export function cannotBeShown(name: string, args: Readonly<Record<string, unknown>>): "reply-recipients" | "raw-send" | null {
  if (name === REPLY && (typeof args.expected_to !== "string" || args.expected_to.trim() === "")) return "reply-recipients";
  if (name !== GWS_RUN_NAME) return null;
  const [service, resource, method] = [args.service, args.resource, args.method].map((part) => String(part ?? "").replace(/\s+/g, "").toLowerCase());
  return service === "gmail" && `${resource}.${method}`.endsWith(".send") ? "raw-send" : null;
}
