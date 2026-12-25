/**
 * The `gws_run` methods that delete a Drive file, a folder, or a whole
 * shared drive for good.
 *
 * `gws_run` sends one request to the Google API method it is given, so the
 * method says what a call does. A skill run never deletes for good
 * (`drive_delete_trashed_file` is classed `never` in `outward-targets.ts`),
 * and the raw call would do the same with no Trash check and no name check.
 * So a skill run never makes a raw call to one of these either
 * (`neverInSkillRun`). An ordinary conversation asks about it, as it asks
 * about every raw call that is not a read.
 *
 * A NAMED LIST, by the names Drive's method table gives them. What is here
 * destroys a file, a folder, or a shared drive. What is left out, on
 * purpose, deletes something that is not one of those:
 * `permissions.delete` (ends one share), `comments.delete` and
 * `replies.delete` (a comment, a reply), and `revisions.delete` (one stored
 * revision of a file that stays). `gws-run-held-methods.test.ts` holds the
 * two lists equal to every Drive method the plugin's table sends as a
 * DELETE, so a new one fails there until it is put on one of them.
 */
export const GWS_RUN_DELETES_FOR_GOOD: ReadonlyArray<{ readonly service: "drive"; readonly resource: string; readonly method: string }> = [
  // Deletes a file for good, and a folder with what the account owns in it.
  { service: "drive", resource: "files", method: "delete" },
  // Deletes for good everything in the account's Trash, or a shared drive's.
  { service: "drive", resource: "files", method: "emptyTrash" },
  // Deletes a shared drive.
  { service: "drive", resource: "drives", method: "delete" },
  // The same, by the name shared drives had before.
  { service: "drive", resource: "teamdrives", method: "delete" },
];

/** The name the gateway lists the raw call under. */
export const GWS_RUN_NAME = "gws-mcp__gws_run";

const HELD_KEYS: ReadonlySet<string> = new Set(GWS_RUN_DELETES_FOR_GOOD.map(({ resource, method }) => `${resource}.${method}`.toLowerCase()));

/** A string argument with its space taken out and in lower case, or null
 * for anything that is not a string. */
const squeezed = (value: unknown): string | null => (typeof value === "string" ? value.replace(/\s+/g, "").toLowerCase() : null);

/** A version segment, as it may be written before or after a name. */
const VERSION = /^v\d+$/;

/**
 * Whether a `gws_run` call's arguments name one of the methods above.
 *
 * The plugin resolves the three arguments exactly: the service is a key of
 * its method table, and the method is the key `<resource>.<method>`, with no
 * trimming, no case folding, no version, and no alias. So a call that
 * resolves there to one of these methods carries exactly these names, in
 * any split of the dotted key between `resource` and `method`.
 *
 * This reads the same two things, the service and the composed key, and
 * reads them LOOSELY: space and case are ignored, and a version written
 * with the service (`drive/v3`) or ahead of the resource (`v3.files`) is
 * dropped. A spelling the plugin would refuse as unknown is therefore held
 * here too, which costs nothing, and a spelling the plugin accepts is never
 * missed. The test holds both halves against the plugin's own table.
 *
 * Arguments that are not three strings name no method: the plugin refuses
 * them before any request.
 */
export function gwsRunDeletesForGood(args: unknown): boolean {
  if (typeof args !== "object" || args === null || Array.isArray(args)) return false;
  const own = (field: string): unknown => (Object.hasOwn(args, field) ? (args as Record<string, unknown>)[field] : undefined);
  const service = squeezed(own("service"));
  const resource = squeezed(own("resource"));
  const method = squeezed(own("method"));
  if (service === null || resource === null || method === null) return false;

  const serviceParts = service.split(/[/.]/).filter((part) => part !== "" && !VERSION.test(part));
  if (serviceParts.length !== 1 || serviceParts[0] !== "drive") return false;

  const parts = `${resource}.${method}`.split(".").filter((part) => part !== "");
  while (parts.length > 0 && (parts[0] === "drive" || VERSION.test(parts[0]))) parts.shift();
  return HELD_KEYS.has(parts.join("."));
}
