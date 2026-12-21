/**
 * Error-message redaction for the PostHog path, and only that path.
 *
 * This used to feed every sink (SCRUM-176). Since SCRUM-200 our own
 * usage_events row keeps the message as the tool said it, because it is the
 * user's own data shown back only to them and they already received the whole
 * error live; only credential shapes are taken out of it (`usage/write.ts`).
 * The one consumer left is the tool_call capture in track.ts, where the rule
 * is real: PostHog is a third-party processor, and an error can quote the
 * text a tool choked on. Nothing here relaxes for that path.
 *
 * The constraint that does not move: user content must never leave our systems.
 * The old implementation enforced it with a blanket rule, "any quoted string
 * over 40 characters is content", which cannot tell an API's own diagnostic
 * from a user's data: a JSON error envelope quotes everything, so every
 * Google error message past 40 characters was destroyed by construction and
 * the stored rows were undiagnosable.
 *
 * The fix redacts by FIELD, not by shape. A recognised error envelope is
 * parsed, rebuilt from an ALLOWLIST of diagnostic fields, and every kept
 * string value is still scrubbed by the blanket rules, so an email, a long
 * id, or a quoted run of user content INSIDE a diagnostic still dies.
 * Unknown fields are dropped entirely, never passed through. Anything that
 * does not parse, or parses to a shape we do not recognise, takes the old
 * blanket path unchanged: ambiguity resolves to content, and fails closed.
 */

import { boundForScan, redactCredentials } from "../secret-patterns";

const EMAIL_RE = /[\w.+-]+@[\w-]+\.[\w.-]+/g;
const GOOGLE_ID_RE = /\b[A-Za-z0-9_-]{20,}\b/g;
const LONG_QUOTED_RE = /(["'])([^"'\n]{41,})\1/g;

const MAX_LEN = 500;

/** How much text the scrubbers see. Both outputs are capped well inside it
 * (500 characters for an error message, 4 KB for test evidence), and without
 * a bound a long input makes the email rule and some credential patterns
 * take seconds. A credential cut at the limit is dropped by `boundForScan`. */
const SCAN_LIMIT = 8_192;

/** The blanket scrubbers. This is both the fallback for unrecognised
 * messages and the per-value scrub inside kept diagnostic fields. */
function scrubText(text: string): string {
  let out = boundForScan(text, SCAN_LIMIT);
  // Credentials first, from the one list the stored message and the skill
  // secret check also read. The email rule would otherwise take the "@" of a
  // connection string and leave the start of its password behind.
  out = redactCredentials(out);
  out = out.replace(EMAIL_RE, "[redacted-email]");
  out = out.replace(LONG_QUOTED_RE, (_m, q) => `${q}[redacted-content]${q}`);
  out = out.replace(GOOGLE_ID_RE, "[redacted-id]");
  return out;
}

/**
 * The pattern scrub ALONE, without the 500-character cap or the envelope
 * rebuilding that `redactErrorMessage` layers on top (SCRUM-303).
 *
 * Exported for test-run evidence, which is a different shape of text from an
 * upstream error message: it is multi-line, it is meant to be read by a
 * person deciding whether to believe a result, and it has its own 4 KB cap.
 * Running it through `redactErrorMessage` truncated it to 500 characters and
 * collapsed a long run into `[redacted-id]`, which is correct for an error
 * message and destroys evidence.
 *
 * What must NOT be duplicated is the pattern list, so evidence and the usage
 * sink cannot come to disagree about what looks like a credential. Hence one
 * exported function rather than a second copy of the regexes.
 */
export { scrubText as scrubSensitiveText };

/** Diagnostic fields we keep, by name. Everything else in an envelope is
 * dropped — not masked, dropped — because an unknown key is exactly where
 * content hides, and a key name itself can carry it. */
const KEEP_STRING_FIELDS = new Set([
  "message",
  "reason",
  "status",
  "domain",
  "location",
  "locationType",
  "field",
  "description",
  "@type",
]);
const KEEP_NUMBER_FIELDS = new Set(["code"]);
/** Nested collections Google uses for per-item diagnostics. Recursed with
 * the same allowlist, capped so an adversarial envelope cannot balloon. */
const KEEP_ARRAY_FIELDS = new Set(["errors", "details", "fieldViolations"]);
const MAX_ARRAY_ITEMS = 3;
const MAX_DEPTH = 3;

type Sanitized = Record<string, unknown>;

function sanitizeEnvelopeObject(obj: unknown, depth: number): Sanitized | null {
  if (depth > MAX_DEPTH) return null;
  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return null;
  const out: Sanitized = {};
  for (const [key, value] of Object.entries(obj)) {
    if (KEEP_NUMBER_FIELDS.has(key) && typeof value === "number") {
      out[key] = value;
    } else if (KEEP_STRING_FIELDS.has(key) && typeof value === "string") {
      out[key] = scrubText(value);
    } else if (KEEP_ARRAY_FIELDS.has(key) && Array.isArray(value)) {
      const items = value
        .slice(0, MAX_ARRAY_ITEMS)
        .map((item) => sanitizeEnvelopeObject(item, depth + 1))
        .filter((item): item is Sanitized => item !== null);
      if (items.length > 0) out[key] = items;
    }
    // Anything else: dropped. Fail closed.
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** A Notion error code: a snake_case word from Notion's own vocabulary
 * ("object_not_found", "internal_server_error"). Kept whole rather than
 * scrubbed, because the id pattern would mask any code of twenty characters
 * or more; anything not of this shape is dropped. */
const NOTION_CODE_RE = /^[a-z][a-z_]{0,63}$/;

/** Notion's envelope, `{object: "error", status: <number>, code: <string>,
 * message}` (SCRUM-366). Its own case because its typing is the reverse of
 * Google's (numeric status, string code), which the shared allowlist would
 * drop. Recognised only on that exact shape, so Google's handling and the
 * bare-object path are untouched. */
function sanitizeNotionEnvelope(asRecord: Record<string, unknown>): Sanitized | null {
  if (asRecord.object !== "error" || typeof asRecord.status !== "number") {
    return null;
  }
  const out: Sanitized = { object: "error", status: asRecord.status };
  if (typeof asRecord.code === "string" && NOTION_CODE_RE.test(asRecord.code)) {
    out.code = asRecord.code;
  }
  if (typeof asRecord.message === "string") {
    out.message = scrubText(asRecord.message);
  }
  return out;
}

/** A Slack error code: a snake_case word from Slack's own vocabulary
 * ("missing_scope", "not_in_channel"). Kept whole, like Notion's. */
const SLACK_CODE_RE = /^[a-z][a-z0-9_]{0,63}$/;

/** Slack's envelope, `{ok: false, error: "<code>"}` (SCRUM-454). Everything
 * else in it (`needed`, `provided`, `warning`, `response_metadata`) can echo
 * the request and is dropped: the code is the whole diagnostic. Recognised
 * only on `ok: false` with a string `error`, so no other shape changes. */
function sanitizeSlackEnvelope(asRecord: Record<string, unknown>): Sanitized | null {
  if (asRecord.ok !== false || typeof asRecord.error !== "string") return null;
  return SLACK_CODE_RE.test(asRecord.error) ? { ok: false, error: asRecord.error } : { ok: false };
}

/** True when the parsed object looks like an error envelope we understand:
 * either `{ error: {...} }`, Notion's `{ object: "error", ... }`, Slack's
 * `{ ok: false, error: "<code>" }`, or a bare
 * object carrying diagnostic fields. */
function sanitizeRecognisedEnvelope(parsed: unknown): Sanitized | null {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const asRecord = parsed as Record<string, unknown>;
  const notion = sanitizeNotionEnvelope(asRecord);
  if (notion) return notion;
  const slack = sanitizeSlackEnvelope(asRecord);
  if (slack) return slack;
  if (typeof asRecord.error === "object" && asRecord.error !== null) {
    const inner = sanitizeEnvelopeObject(asRecord.error, 1);
    return inner ? { error: inner } : null;
  }
  const hasDiagnosticShape =
    "code" in asRecord || "message" in asRecord || "reason" in asRecord || "status" in asRecord;
  return hasDiagnosticShape ? sanitizeEnvelopeObject(asRecord, 1) : null;
}

export function redactErrorMessage(input: string | null): string | null {
  if (input === null) return null;
  if (input === "") return "";

  // Field-aware path: if the message embeds a JSON object we can parse and
  // recognise as an error envelope, rebuild it from the allowlist. The prose
  // around the envelope still gets the blanket scrub.
  const start = input.indexOf("{");
  const end = input.lastIndexOf("}");
  if (start !== -1 && end > start) {
    try {
      const parsed: unknown = JSON.parse(input.slice(start, end + 1));
      const sanitized = sanitizeRecognisedEnvelope(parsed);
      if (sanitized !== null) {
        let out =
          scrubText(input.slice(0, start)) +
          JSON.stringify(sanitized) +
          scrubText(input.slice(end + 1));
        if (out.length > MAX_LEN) out = out.slice(0, MAX_LEN);
        return out;
      }
    } catch {
      // Not JSON after all: fall through to the blanket path.
    }
  }

  // Blanket path, byte-for-byte the old behavior: unrecognised means content.
  let out = scrubText(input);
  if (out.length > MAX_LEN) out = out.slice(0, MAX_LEN);
  return out;
}
