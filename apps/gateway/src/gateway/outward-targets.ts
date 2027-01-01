import { parseAddressList } from "./address-list";
import { GWS_RUN_READ_METHODS } from "./gws-run-read-methods";
import { GWS_RUN_NAME, gwsRunDestroysForGood } from "./gws-run-held-methods";

/**
 * Which tool calls reach someone other than the user.
 *
 * One table, one entry per write tool. An entry is keyed by the name the
 * gateway lists the tool under, `<plugin slug>__<tool>`, so two plugins that
 * each have a tool of the same name never share an entry. Each entry is one
 * of four kinds:
 *
 * - `own-work`: the call changes the user's own things and sends nothing.
 * - `own-address`: the call reaches the people its arguments name. It
 *   reaches nobody else only when every address in every target field is one
 *   of the user's own, and every condition of the entry holds.
 * - `always`: the call reaches other people whatever its arguments say, or
 *   who it reaches is not in its arguments. An entry may name the arguments
 *   that say what the call acts on (`shows`), and one fixed line (`note`),
 *   for the approval card.
 * - `never`: a skill run does not make the call at all. It is held back
 *   whether or not a person is watching the run, and no approval lets it
 *   through. An ordinary conversation asks about it as it asks about any
 *   write, and its card may carry the same `shows` and `note`.
 *
 * A write tool with no entry is not known here, and a caller treats it as
 * `always`. Reads have no entry: nobody asks about a read.
 *
 * The table is data. A new tool is one line, and so is a change of mind
 * about an old one. `outward-targets.test.ts` holds the table equal to the
 * write tools of the registry classification, so a new write tool fails
 * there until someone classes it, and holds every argument an `own-address`
 * entry names equal to what the plugin serves.
 *
 * This module is pure: it reads arguments and nothing else.
 */

type Args = Readonly<Record<string, unknown>>;

/** How one argument names the people a call reaches. */
export type TargetShape =
  /** One string, a recipient header: addresses, comma separated, display names allowed. */
  | "address-header"
  /** One string of bare addresses, comma separated. */
  | "plain-list"
  /** One string holding one bare address. */
  | "address"
  /** One string: an address, or an id, which names nobody this table can read. */
  | "address-or-id"
  /** A list of strings, each one bare address. */
  | "address-array"
  /** A list of objects, each with one bare address under `email`. */
  | "email-objects";

export type Target = {
  readonly field: string;
  readonly shape: TargetShape;
  /** The field must name at least one address. */
  readonly required?: true;
};

/** Something that must be true of a call beyond who its targets name. */
export type Condition = {
  readonly says: string;
  /** The arguments it looks at. The approval card shows each. */
  readonly reads: readonly string[];
  readonly holds: (args: Args) => boolean;
};

export type OwnAddressRule = {
  readonly kind: "own-address";
  readonly targets: readonly Target[];
  readonly when?: readonly Condition[];
  /** The tool's other arguments, none of which names a person. An argument
   * that is not a target, not read by a condition, and not listed here is one
   * this entry does not know, and the call cannot be read. */
  readonly inert: readonly string[];
};

/** What an entry may add to the approval card of an ordinary conversation.
 * It decides nothing about a skill run. */
type CardLines = {
  /** The arguments that say what the call acts on, when the approval is
   * about that and not about who is reached. The approval card shows each
   * whole. */
  readonly shows?: readonly string[];
  /** One fixed line the approval card shows for the tool, after the
   * arguments and whatever they hold: something true of the call that its
   * arguments cannot say. Text only, a constant, never built from a call. */
  readonly note?: string;
};

type AlwaysRule = { readonly kind: "always" } & CardLines;

/** A call a skill run does not make at all, whoever is watching and
 * whatever was approved. An ordinary conversation asks about it, with the
 * card lines the entry names. */
type NeverRule = { readonly kind: "never" } & CardLines;

/**
 * What the approval card says on every delete for good. The arguments do
 * not say whether the id names a folder, and the card is shown before
 * anything asks Drive, so the line covers the case that matters. It warns
 * of more, never less: a folder goes with what is inside it. The one thing
 * said to stay is said only of a folder outside a shared drive, where Drive
 * leaves an item someone else owns; in a shared drive nothing is said to
 * stay.
 */
export const DELETE_FOLDER_NOTE =
  "If this is a folder, what is inside it is deleted with it. Outside a shared drive, items in it that someone else owns are not deleted.";

export type OutwardRule = { readonly kind: "own-work" } | AlwaysRule | NeverRule | OwnAddressRule;

const OWN_WORK: OutwardRule = { kind: "own-work" };
const ALWAYS: OutwardRule = { kind: "always" };

/** The argument the gateway adds to every plugin tool: which of the user's
 * connected accounts the call runs as. */
const ACCOUNT_ARGUMENT = "account";

const arg = (args: Args, field: string): unknown => (Object.hasOwn(args, field) ? args[field] : undefined);
const absent = (value: unknown): boolean => value === undefined || value === null;
const blank = (value: unknown): boolean => absent(value) || value === "";

/** The event goes on the calendar every Google account has for itself. Any
 * other calendar may be one other people own or follow. */
const ON_PRIMARY_CALENDAR: Condition = {
  says: "the event goes on the user's primary calendar",
  reads: ["calendar_id"],
  holds: (args) => absent(arg(args, "calendar_id")) || arg(args, "calendar_id") === "primary",
};

/** A room is a guest, and a room is never the user. */
const NO_ROOMS: Condition = {
  says: "no room is booked",
  reads: ["rooms"],
  holds: (args) => blank(arg(args, "rooms")),
};

/** `gws_run` sends whatever request it is given. A method that reads reaches
 * nobody; any other method, or one not known, may. The method decides; the
 * service and resource are read with it because the three together say which
 * request the call sends. */
const GWS_RUN_READS: Condition = {
  says: "the method only reads",
  reads: ["service", "resource", "method"],
  holds: (args) => {
    const method = arg(args, "method");
    return typeof method === "string" && GWS_RUN_READ_METHODS.has(method.toLowerCase());
  },
};

/** A link or a worklog made with a comment posts that comment on the issue,
 * where the people watching it are told. */
const NO_COMMENT: Condition = {
  says: "no comment is posted on the issue",
  reads: ["comment"],
  holds: (args) => blank(arg(args, "comment")),
};

/** A contact put on a list joins that list's audience, and a campaign
 * already set to send goes to whoever is on its lists when it does. */
const ON_NO_LIST: Condition = {
  says: "the contact is put on no list",
  reads: ["list_ids"],
  holds: (args) => {
    const lists = arg(args, "list_ids");
    return absent(lists) || (Array.isArray(lists) && lists.length === 0);
  },
};

const header = (field: string): Target => ({ field, shape: "address-header" });
const guests = (field: string): Target => ({ field, shape: "plain-list" });
const required = (target: Target): Target => ({ ...target, required: true });

const GMAIL_COPIES = [header("cc"), header("bcc")];
const GMAIL_MESSAGE = ["body", "html_body", "attachments", "signature"];
const EVENT_DETAILS = [
  "summary",
  "start",
  "end",
  "time_zone",
  "recurrence",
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
  "attachments",
  "send_updates",
];

/** Ordered by name, as the registry classification is. */
export const OUTWARD_RULES: Readonly<Record<string, OutwardRule>> = {
  "atlassian-mcp__confluence_add_comment": ALWAYS,
  "atlassian-mcp__confluence_create_page": OWN_WORK,
  "atlassian-mcp__confluence_delete_page": OWN_WORK,
  "atlassian-mcp__confluence_edit_page": OWN_WORK,
  "atlassian-mcp__jira_add_attachment": OWN_WORK,
  "atlassian-mcp__jira_add_comment": ALWAYS,
  "atlassian-mcp__jira_add_worklog": { kind: "own-address", targets: [], when: [NO_COMMENT], inert: ["issue_key", "time_spent", "started"] },
  "atlassian-mcp__jira_create_issue": OWN_WORK,
  "atlassian-mcp__jira_delete_comment": OWN_WORK,
  // Gone for good, for everyone who could see the issue.
  "atlassian-mcp__jira_delete_issue": ALWAYS,
  "atlassian-mcp__jira_edit_comment": ALWAYS,
  "atlassian-mcp__jira_link_issues": { kind: "own-address", targets: [], when: [NO_COMMENT], inert: ["issue_key", "other_issue_key", "link_type"] },
  "atlassian-mcp__jira_transition_issue": OWN_WORK,
  "atlassian-mcp__jira_update_issue": OWN_WORK,
  "brevo-mcp__campaign_create": OWN_WORK,
  "brevo-mcp__campaign_send": ALWAYS,
  "brevo-mcp__campaign_send_test": { kind: "own-address", targets: [required({ field: "emails", shape: "address-array" })], inert: ["campaign_id"] },
  "brevo-mcp__campaign_set_status": OWN_WORK,
  // The campaign may already be set to send: this can change what goes out,
  // and to whom.
  "brevo-mcp__campaign_update": ALWAYS,
  // The contact's own address is who the contact is, not a recipient.
  "brevo-mcp__contact_create": { kind: "own-address", targets: [], when: [ON_NO_LIST], inert: ["email", "attributes", "update_enabled"] },
  "brevo-mcp__contact_update": { kind: "own-address", targets: [], when: [ON_NO_LIST], inert: ["identifier", "attributes", "unlink_list_ids"] },
  "brevo-mcp__email_send": { kind: "own-address", targets: [required({ field: "to", shape: "email-objects" })], inert: ["template_id", "params", "scheduled_at", "tags"] },
  // A list's members are the audience of every campaign set to send to it.
  "brevo-mcp__list_members_update": ALWAYS,
  "gws-mcp__calendar_create_event": { kind: "own-address", targets: [guests("attendees"), guests("optional_attendees")], when: [ON_PRIMARY_CALENDAR, NO_ROOMS], inert: EVENT_DETAILS },
  "gws-mcp__calendar_delete_event": ALWAYS,
  "gws-mcp__calendar_respond_to_event": ALWAYS,
  "gws-mcp__calendar_update_event": ALWAYS,
  "gws-mcp__contacts_create": OWN_WORK,
  "gws-mcp__contacts_delete": OWN_WORK,
  "gws-mcp__contacts_update": OWN_WORK,
  "gws-mcp__docs_batch_update": OWN_WORK,
  "gws-mcp__docs_create": OWN_WORK,
  "gws-mcp__docs_delete": OWN_WORK,
  "gws-mcp__docs_write": OWN_WORK,
  "gws-mcp__drive_copy_file": OWN_WORK,
  "gws-mcp__drive_create_folder": OWN_WORK,
  // It cannot be undone, and in a skill run the rename and the trash before it show no card, so the name on its card would be no person's confirmation.
  "gws-mcp__drive_delete_trashed_file": { kind: "never", shows: ["file_id", "expected_name"], note: DELETE_FOLDER_NOTE },
  "gws-mcp__drive_move_file": OWN_WORK,
  "gws-mcp__drive_rename_file": OWN_WORK,
  "gws-mcp__drive_share_file": { kind: "own-address", targets: [required({ field: "email", shape: "address" })], inert: ["file_id", "role", "message", "notify"] },
  "gws-mcp__drive_trash_file": OWN_WORK,
  "gws-mcp__drive_upload_file": OWN_WORK,
  "gws-mcp__gmail_create_draft": OWN_WORK,
  "gws-mcp__gmail_create_label": OWN_WORK,
  "gws-mcp__gmail_delete_draft": OWN_WORK,
  "gws-mcp__gmail_delete_label": OWN_WORK,
  "gws-mcp__gmail_forward": { kind: "own-address", targets: [required(header("to")), ...GMAIL_COPIES], inert: ["message_id", "include_original_attachments", ...GMAIL_MESSAGE] },
  "gws-mcp__gmail_label_message": OWN_WORK,
  "gws-mcp__gmail_mark_read": OWN_WORK,
  "gws-mcp__gmail_mark_spam": OWN_WORK,
  // The plugin sends nothing unless the reply goes to exactly the addresses
  // `expected_to` names, so that field decides, and without it the reply is
  // addressed from the original message, which is not in the arguments.
  "gws-mcp__gmail_reply": { kind: "own-address", targets: [required(header("expected_to")), header("to"), ...GMAIL_COPIES], inert: ["message_id", "reply_all", ...GMAIL_MESSAGE] },
  "gws-mcp__gmail_save_attachment_to_drive": OWN_WORK,
  "gws-mcp__gmail_send": { kind: "own-address", targets: [required(header("to")), ...GMAIL_COPIES], inert: ["subject", "thread_id", ...GMAIL_MESSAGE] },
  "gws-mcp__gmail_send_draft": ALWAYS,
  "gws-mcp__gmail_trash": OWN_WORK,
  "gws-mcp__gmail_trash_thread": OWN_WORK,
  "gws-mcp__gmail_unmark_spam": OWN_WORK,
  "gws-mcp__gmail_untrash": OWN_WORK,
  "gws-mcp__gmail_untrash_thread": OWN_WORK,
  "gws-mcp__gmail_update_draft": OWN_WORK,
  "gws-mcp__gmail_update_label": OWN_WORK,
  "gws-mcp__gws_run": { kind: "own-address", targets: [], when: [GWS_RUN_READS], inert: ["params", "json_body", "body", "page_all", "dry_run"] },
  "gws-mcp__sheets_add_tab": OWN_WORK,
  "gws-mcp__sheets_append": OWN_WORK,
  "gws-mcp__sheets_batch_update": OWN_WORK,
  "gws-mcp__sheets_clear": OWN_WORK,
  "gws-mcp__sheets_copy_tab_to": OWN_WORK,
  "gws-mcp__sheets_create": OWN_WORK,
  "gws-mcp__sheets_delete": OWN_WORK,
  "gws-mcp__sheets_delete_tab": OWN_WORK,
  "gws-mcp__sheets_format_range": OWN_WORK,
  "gws-mcp__sheets_format_table": OWN_WORK,
  "gws-mcp__sheets_rename_tab": OWN_WORK,
  "gws-mcp__sheets_update": OWN_WORK,
  "gws-mcp__slides_batch_update": OWN_WORK,
  "gws-mcp__slides_create": OWN_WORK,
  "gws-mcp__slides_delete": OWN_WORK,
  "gws-mcp__tasks_complete": OWN_WORK,
  "gws-mcp__tasks_create": OWN_WORK,
  "gws-mcp__tasks_create_tasklist": OWN_WORK,
  "gws-mcp__tasks_delete": OWN_WORK,
  "gws-mcp__tasks_update": OWN_WORK,
  "notion-mcp__notion_attach_file": OWN_WORK,
  "notion-mcp__notion_create_comment": ALWAYS,
  "notion-mcp__notion_create_database": OWN_WORK,
  "notion-mcp__notion_create_page": OWN_WORK,
  "notion-mcp__notion_create_view": OWN_WORK,
  "notion-mcp__notion_delete_comment": OWN_WORK,
  "notion-mcp__notion_duplicate_page": OWN_WORK,
  "notion-mcp__notion_move_page": OWN_WORK,
  "notion-mcp__notion_update_comment": ALWAYS,
  "notion-mcp__notion_update_data_source": OWN_WORK,
  "notion-mcp__notion_update_page": OWN_WORK,
  "notion-mcp__notion_update_page_content": OWN_WORK,
  "notion-mcp__notion_update_view": OWN_WORK,
  // The plugin refuses the message unless the person it resolves to has the
  // address `expected_user_email` names, so that field decides; `user` may be
  // an id, which names nobody readable.
  "slack-mcp__slack_dm_send": { kind: "own-address", targets: [{ field: "user", shape: "address-or-id" }, required({ field: "expected_user_email", shape: "address" })], inert: ["text"] },
  "slack-mcp__slack_message_post": ALWAYS,
  "slack-mcp__slack_message_update": ALWAYS,
  "slack-mcp__slack_reactions_add": ALWAYS,
};

/** The entry for a tool, by the name the gateway lists it under. Undefined
 * for a read, and for a write nobody has classed. */
export function outwardRuleFor(namespacedName: string): OutwardRule | undefined {
  return Object.hasOwn(OUTWARD_RULES, namespacedName) ? OUTWARD_RULES[namespacedName] : undefined;
}

/**
 * Whether a call is one no skill run makes. The one reading of that kind,
 * for the skill-run gate and for the words a held call is answered with.
 *
 * A tool the table classes `never` is one whatever its arguments. The raw
 * Google call is one only when its arguments name a method that destroys
 * something for good (`gwsRunDestroysForGood`, the name rule and its allow
 * list in `gws-run-held-methods.ts`): it would run on one yes, with none of
 * the checks a dedicated tool makes. With no arguments given, only the
 * table is read.
 */
export function neverInSkillRun(namespacedName: string, args?: unknown): boolean {
  return neverInSkillRunBy(namespacedName, args) !== null;
}

/**
 * Which rule makes a call one no skill run makes, or null when none does:
 * `table` for a tool classed `never`, `raw-call` for the raw Google call
 * naming a method that destroys for good.
 */
export function neverInSkillRunBy(namespacedName: string, args?: unknown): "table" | "raw-call" | null {
  if (outwardRuleFor(namespacedName)?.kind === "never") return "table";
  return namespacedName === GWS_RUN_NAME && gwsRunDestroysForGood(args) ? "raw-call" : null;
}

/**
 * Text the address parser reads past, or that a mail server may read another
 * way: a comment, an escape, the punctuation of a group, a control character.
 * Whoever delivers the message parses the same header with its own parser, so
 * a list holding any of it cannot be read here as naming only the user.
 */
function holdsUnreadText(value: string): boolean {
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f || "()\\:;".includes(ch)) return true;
  }
  return false;
}

const PRINTABLE_ASCII = /^[\x21-\x7e]+$/;

/**
 * An address in the form two addresses are compared in: lowercased, and
 * nothing else. No plus address is cut and no dot is dropped.
 *
 * Null for an empty string and for an address holding a character outside
 * printable ASCII: such a letter can lowercase to an ASCII one, which would
 * make a different mailbox compare equal to the user's.
 */
export function comparableAddress(written: string): string | null {
  return PRINTABLE_ASCII.test(written) ? written.toLowerCase() : null;
}

/** `Name <address>`: the name is one quoted string, or plain words. Neither
 * holds an address of its own, and a quoted name holds no comma: whoever
 * delivers the message reads the header with its own parser, and a name is
 * read here as a name only where no reader could take it for a recipient. */
const NAMED_MAILBOX = /^(?:"[^"@,]*"\s*|[^"<>@]*)<([^<>"\s]+)>$/;

/** Every address in a comma-separated string, lowercased. Null when the
 * string holds anything this table cannot account for. */
function listed(value: string, displayNames: boolean): string[] | null {
  if (holdsUnreadText(value)) return null;
  let parsed: ReturnType<typeof parseAddressList>;
  try {
    parsed = parseAddressList(value);
  } catch {
    return null;
  }
  const out: string[] = [];
  for (const { raw, address } of parsed) {
    const written = !raw.includes("<") ? raw : displayNames ? NAMED_MAILBOX.exec(raw)?.[1] : undefined;
    // The address as it was written, so a letter is judged before its case changes.
    if (written === undefined || comparableAddress(written) !== address) return null;
    out.push(address);
  }
  return out;
}

/** One bare address, or null. */
function one(value: unknown): string[] | null {
  if (typeof value !== "string") return null;
  const addresses = listed(value, false);
  return addresses !== null && addresses.length === 1 ? addresses : null;
}

function each(value: unknown, read: (item: unknown) => string[] | null): string[] | null {
  if (!Array.isArray(value)) return null;
  const out: string[] = [];
  for (const item of value) {
    const addresses = read(item);
    if (addresses === null) return null;
    out.push(...addresses);
  }
  return out;
}

const isRecord = (value: unknown): value is Args => typeof value === "object" && value !== null && !Array.isArray(value);

/** How each shape is read: the addresses it names, or null when it cannot be
 * read. The caller has already set aside a field that is not given. */
const READERS: Readonly<Record<TargetShape, (value: unknown) => string[] | null>> = {
  "address-header": (value) => (typeof value === "string" ? listed(value, true) : null),
  "plain-list": (value) => (typeof value === "string" ? listed(value, false) : null),
  address: one,
  "address-or-id": (value) => (typeof value !== "string" ? null : value.includes("@") ? one(value) : []),
  "address-array": (value) => each(value, one),
  "email-objects": (value) => each(value, (item) => (isRecord(item) ? one(arg(item, "email")) : null)),
};

/**
 * Every address a call names, lowercased, for an `own-address` entry.
 *
 * Null when the call cannot be read as naming only those addresses: it
 * carries an argument the entry does not know, a condition does not hold, a
 * target is not in its shape or does not parse, or a required target names
 * nobody. A target that is not given names nobody.
 */
export function addressesNamed(rule: OwnAddressRule, args: Args): readonly string[] | null {
  const conditions = rule.when ?? [];
  const known = new Set([
    ACCOUNT_ARGUMENT,
    ...rule.inert,
    ...rule.targets.map((target) => target.field),
    ...conditions.flatMap((condition) => condition.reads),
  ]);
  if (Object.keys(args).some((key) => !known.has(key))) return null;
  if (conditions.some((condition) => !condition.holds(args))) return null;

  const named: string[] = [];
  for (const target of rule.targets) {
    const value = arg(args, target.field);
    const addresses = absent(value) ? [] : READERS[target.shape](value);
    if (addresses === null) return null;
    if (target.required && addresses.length === 0) return null;
    named.push(...addresses);
  }
  return named;
}

/** The object of arguments a tool call carries, and nothing dressed as one. */
function isArguments(input: unknown): input is Readonly<Record<string, unknown>> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return false;
  const prototype = Object.getPrototypeOf(input);
  return prototype === Object.prototype || prototype === null;
}

/**
 * Whether a write may reach someone other than the user, whose own addresses
 * are `own` as `ownAddresses` builds them. It fails closed: a tool the table
 * does not know may, and so may a call whose arguments cannot be read as
 * naming only the user. A call the table classes `never` counts as one.
 */
export function mayReachOthers(namespacedName: string, input: unknown, own: ReadonlySet<string>): boolean {
  const rule = outwardRuleFor(namespacedName);
  if (rule === undefined) return true;
  if (rule.kind === "own-work") return false;
  if (rule.kind === "always" || rule.kind === "never") return true;
  if (!isArguments(input)) return true;
  try {
    const named = addressesNamed(rule, input);
    return named === null || named.some((address) => !own.has(address));
  } catch {
    return true;
  }
}

/**
 * The user's own addresses, in the form the rule compares: the addresses of
 * their connected accounts and their sign-in address, trimmed and
 * lowercased, without the empty ones. An address that cannot be compared
 * safely is left out, so nothing matches it.
 */
export function ownAddresses(
  accountAddresses: readonly (string | null | undefined)[],
  signInAddress: string | null | undefined
): ReadonlySet<string> {
  const own = new Set<string>();
  for (const value of [...accountAddresses, signInAddress]) {
    const address = typeof value === "string" ? comparableAddress(value.trim()) : null;
    if (address !== null) own.add(address);
  }
  return own;
}
