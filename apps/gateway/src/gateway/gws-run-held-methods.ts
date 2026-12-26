/**
 * The `gws_run` methods a skill run never calls: the ones that destroy
 * something for good.
 *
 * `gws_run` sends one request to the Google API method it is given, so the
 * method says what a call does. In a skill run a raw call that is not a
 * read asks once, with the card on, and then runs. A method that deletes
 * mail, a file, a calendar, a contact, or a task for good would run on that
 * one yes, with none of the checks a dedicated tool makes. So a skill run
 * never makes such a call (`neverInSkillRun`). An ordinary conversation
 * asks about it, as it asks about every raw call.
 *
 * THE RULE IS BY NAME, AND IT FAILS CLOSED. A method whose last segment
 * starts with one of `HELD_NAME_STARTS` is held, in whatever service, unless
 * it is on `GWS_RUN_ALLOWED`. A method the plugin's table gains later under
 * such a name is therefore held from the day it arrives, and
 * `gws-run-held-methods.test.ts` fails until someone writes it down as held
 * or allowed. The same test fails for a method that is not a read and is
 * named in a way nobody has read yet, so one that destroys under another
 * name is seen when it arrives. `obliterate` is such a name: Gmail's one
 * method that destroys a client-side encryption key pair.
 *
 * The allow list is short on purpose. A method is on it only when its name
 * matches and what it removes can be put back: it ends access that can be
 * given again, takes a calendar off the user's own list, or clears cells
 * that the file's version history still holds. Such a call is not run
 * unasked either: it is a raw call that is not a read, so a skill run still
 * needs a person for it. Where it was unclear, the method is held.
 */

/** How the last segment of a held method's name starts, in lower case. */
export const HELD_NAME_STARTS: readonly string[] = ["delete", "batchdelete", "clear", "emptytrash", "obliterate"];

/**
 * The methods whose names match and which are not held, each with why.
 * `method` is the key the plugin's table knows it by.
 */
export const GWS_RUN_ALLOWED: ReadonlyArray<{ readonly service: string; readonly method: string; readonly why: string }> = [
  { service: "drive", method: "permissions.delete", why: "ends one share of a file; the file is untouched and can be shared again" },
  { service: "gmail", method: "users.settings.delegates.delete", why: "ends one delegate's access to the mailbox; no mail is touched and access can be given again" },
  { service: "calendar", method: "acl.delete", why: "ends one share of a calendar; the calendar and its events are untouched" },
  { service: "calendar", method: "calendarList.delete", why: "takes a calendar off the user's own list; the calendar and its events stay, and it can be added back" },
  { service: "sheets", method: "spreadsheets.values.clear", why: "clears cell values, which the spreadsheet's version history still holds" },
];

/** The name the gateway lists the raw call under. */
export const GWS_RUN_NAME = "gws-mcp__gws_run";

const ALLOWED_KEYS: ReadonlySet<string> = new Set(GWS_RUN_ALLOWED.map(({ service, method }) => `${service} ${method}`.toLowerCase()));

/** A string argument with its space taken out and in lower case, or null
 * for anything that is not a string. */
const squeezed = (value: unknown): string | null => (typeof value === "string" ? value.replace(/\s+/g, "").toLowerCase() : null);

/** A version segment, as it may be written before or after a name. */
const VERSION = /^v\d+$/;

/**
 * Whether a `gws_run` call's arguments name a method that destroys for good.
 *
 * The plugin resolves the three arguments exactly: the service is a key of
 * its method table, and the method is the key `<resource>.<method>`, with no
 * trimming, no case folding, no version, and no alias. So a call that
 * resolves there carries exactly the table's names, in any split of the
 * dotted key between `resource` and `method`.
 *
 * This reads the same two things, the service and the composed key, and
 * reads them LOOSELY: space and case are ignored, and a version or the
 * service's own name written ahead of the resource is dropped. The name
 * rule looks only at the key's last segment, so it holds a matching method
 * in any service, one the plugin would refuse as unknown included. The
 * allow list is the one narrow part: a call is let off only when its
 * service and its whole key, read that way, are an entry's, with nothing
 * added. So every spelling the plugin accepts as a held method is held, and
 * the only spelling of an allowed method the plugin accepts is the entry
 * itself.
 *
 * Arguments that are not three strings name no method: the plugin refuses
 * them before any request.
 */
export function gwsRunDestroysForGood(args: unknown): boolean {
  if (typeof args !== "object" || args === null || Array.isArray(args)) return false;
  const own = (field: string): unknown => (Object.hasOwn(args, field) ? (args as Record<string, unknown>)[field] : undefined);
  const service = squeezed(own("service"));
  const resource = squeezed(own("resource"));
  const method = squeezed(own("method"));
  if (service === null || resource === null || method === null) return false;

  const serviceParts = service.split(/[/.]/).filter((part) => part !== "" && !VERSION.test(part));
  const serviceName = serviceParts.length === 1 ? serviceParts[0] : null;

  const parts = `${resource}.${method}`.split(".").filter((part) => part !== "");
  while (parts.length > 0 && (parts[0] === serviceName || VERSION.test(parts[0]))) parts.shift();
  const last = parts.at(-1);
  if (last === undefined || !HELD_NAME_STARTS.some((start) => last.startsWith(start))) return false;
  return !(serviceName !== null && ALLOWED_KEYS.has(`${serviceName} ${parts.join(".")}`));
}
