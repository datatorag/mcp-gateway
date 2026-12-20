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
 */
export const MISPLACED_FIELDS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  replace_all_text: {
    matchCase: "replaceAllText.containsText.matchCase",
    text: "replaceAllText.containsText.text",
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

/** The lines naming each misplaced field's place, once each, for a Docs
 * error's text; empty for any other service or any pair the map lacks. */
export function misplacedFieldLines(service: string | undefined, message: string): string[] {
  if (service !== "docs") return [];
  const lines = new Set<string>();
  for (const [, field, request, kind] of message.matchAll(UNKNOWN_NAME)) {
    if (!Object.hasOwn(MISPLACED_FIELDS, kind)) continue;
    const fields = MISPLACED_FIELDS[kind];
    if (!Object.hasOwn(fields, field)) continue;
    const place = fields[field];
    const parent = place.split(".").at(-2);
    lines.add(`In ${request}, ${field} belongs at ${place}, inside ${parent}.`);
  }
  return [...lines];
}
