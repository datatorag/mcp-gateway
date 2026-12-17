/**
 * A refusal of the call's arguments whose words are the whole answer.
 *
 * The CallTool catch answers any other error as `Error: <message>`; this one
 * is answered with its message alone, so words written to match another
 * layer's (the gateway's) reach the caller unchanged.
 */
export class ArgumentRefusal extends Error {
  override name = "ArgumentRefusal";
}

/**
 * The gateway's words for required arguments left out, by the gateway's own
 * rule (`argumentRefusalText` in apps/gateway/src/gateway/argument-validation.ts):
 * the missing names in schema order, "argument" or "arguments" by count, the
 * schema's whole required list, and "Nothing was sent.".
 *
 * For a field a schema stopped requiring because it became conditional: the
 * gateway used to refuse the old call in these words and no longer can, so
 * the plugin says them. Pinned against main's gateway refusal in
 * gmail-draft-refusals.fixtures.json.
 */
export function missingArgumentsText(tool: string, missing: readonly string[], required: readonly string[]): string {
  const req = required.length > 0 ? ` Required: ${required.join(", ")}.` : "";
  return `${tool}: missing required argument${missing.length > 1 ? "s" : ""}: ${missing.join(", ")}.${req} Nothing was sent.`;
}
