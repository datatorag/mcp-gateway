import { GwsApiError } from "../google-api/errors.js";

/**
 * SCRUM-536. A Docs batchUpdate request with a field one level too high
 * (`matchCase` directly under `replaceAllText`) is refused by Google with
 * "Invalid JSON payload received. Unknown name "matchCase" at
 * 'requests[0].replace_all_text': Cannot find field." That names the field
 * and not where it goes. Google's message is kept as it is; for each pair in
 * the map below, one line follows naming the field's place.
 *
 * An explicit map, not a guess and not a schema walk: the plugin carries no
 * Docs request schema (its method table holds methods only). Each entry was
 * checked against the Docs API's Discovery document when it was written: the
 * field is not a property of the request kind, and is a property of the
 * object its place names. The kinds are the four the docs_batch_update
 * description shows.
 *
 * Keyed by the request kind as Google reports it in the path (snake case),
 * then by the field name as the caller sent it, which is what Google quotes.
 * A name with two possible places is left out: `text` directly under
 * replaceAllText may be the text to find (containsText.text) or the
 * replacement (replaceText), and the error cannot tell which was meant.
 */
export const MISPLACED_FIELDS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  replace_all_text: {
    matchCase: "replaceAllText.containsText.matchCase",
  },
  insert_text: {
    index: "insertText.location.index",
  },
  delete_content_range: {
    startIndex: "deleteContentRange.range.startIndex",
    endIndex: "deleteContentRange.range.endIndex",
  },
  update_text_style: {
    startIndex: "updateTextStyle.range.startIndex",
    endIndex: "updateTextStyle.range.endIndex",
    bold: "updateTextStyle.textStyle.bold",
    italic: "updateTextStyle.textStyle.italic",
    underline: "updateTextStyle.textStyle.underline",
  },
};

/** Google's words for one unknown field, as they appear in the plugin's error
 * text (where the quotes around the name are JSON-escaped) or in Google's
 * message itself. Only a path that ends at the request kind matches: a field
 * reported deeper is not one of these misplacements. */
const UNKNOWN_NAME = /Unknown name \\?"([A-Za-z_]+)\\?" at '(requests\[\d+\])\.([a-z_]+)'/g;

/** What follows Google's message for a Docs 400 naming misplaced fields:
 * a newline and one line per field, once each. Empty for any other error,
 * service, or status, and for any pair the map lacks. */
export function misplacedFieldLines(err: unknown): string {
  if (!(err instanceof GwsApiError) || err.status !== 400 || err.request?.service !== "docs") return "";
  const lines = new Set<string>();
  for (const [, field, request, kind] of err.message.matchAll(UNKNOWN_NAME)) {
    if (!Object.hasOwn(MISPLACED_FIELDS, kind)) continue;
    const fields = MISPLACED_FIELDS[kind];
    if (!Object.hasOwn(fields, field)) continue;
    const place = fields[field];
    const parent = place.split(".").at(-2);
    lines.add(`In ${request}, ${field} belongs at ${place}, inside ${parent}.`);
  }
  return lines.size > 0 ? `\n${[...lines].join("\n")}` : "";
}
