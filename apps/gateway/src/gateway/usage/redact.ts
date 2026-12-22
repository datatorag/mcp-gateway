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

import { REDACTED_KEY, boundForScan, credentialMask } from "../secret-patterns";

const EMAIL_RE = /[\w.+-]+@[\w-]+\.[\w.-]+/g;
const GOOGLE_ID_RE = /\b[A-Za-z0-9_-]{20,}\b/g;
/** An API key (SCRUM-245), masked wherever it appears. Kept as one of the
 * scrub's own rules, in its place, so the rules' output is unchanged; it is
 * also on the shared credential list. */
const API_KEY_RE = /sk-dtrmcp_[A-Za-z0-9_-]*/g;
/** The quoted rule, `(["'])([^"'\n]{41,})\1`, run by `maskQuoted` as a
 * scanner so it can also decide a run the scan cut left open. */
const QUOTED_MIN = 41;
const QUOTE_STOP = /["'\n]/g;

const MAX_LEN = 500;

/** How much text the scrubbers see. Both outputs are capped well inside it
 * (500 characters for an error message, 4 KB for test evidence), and without
 * a bound a long input makes the email rule and some credential patterns
 * take seconds. */
const SCAN_LIMIT = 8_192;
/** What the cut walks back over: every character a credential shape holds,
 * plus "@", so an address the cut lands in is dropped whole rather than
 * leaving a local part the email rule no longer matches. */
const SCAN_CUT_CHAR = /[A-Za-z0-9_.=+/@-]/;
/** Past this, the open quoted run's remainder is taken as long enough to be
 * masked without measuring it, so the look-ahead stays one linear scan.
 * Only a run made almost wholly of addresses longer than their replacement
 * could be shorter than the rule's minimum after them. */
const QUOTED_TAIL_EXACT_MAX = 4_096;

/** Text in the middle of the scrub: each character remembers the input
 * character it came from, or -1 for text a rule put in. */
interface Tracked {
  s: string;
  from: number[];
}

/** Replaces spans of `t` (sorted, not overlapping), keeping origins. */
function replaceSpans(t: Tracked, spans: Array<[number, number, string]>): Tracked {
  if (spans.length === 0) return t;
  let s = "";
  const from: number[] = [];
  let at = 0;
  for (const [a, b, r] of spans) {
    s += t.s.slice(at, a);
    for (let i = at; i < a; i++) from.push(t.from[i]!);
    s += r;
    for (let i = 0; i < r.length; i++) from.push(-1);
    at = b;
  }
  s += t.s.slice(at);
  for (let i = at; i < t.s.length; i++) from.push(t.from[i]!);
  return { s, from };
}

function replaceAll(t: Tracked, re: RegExp, replacement: string): Tracked {
  const spans: Array<[number, number, string]> = [];
  for (const m of t.s.matchAll(re)) spans.push([m.index, m.index + m[0].length, replacement]);
  return replaceSpans(t, spans);
}

/** Where the input continues past the scan cut, for a quoted run the cut
 * left open. */
interface CutTail {
  input: string;
  end: number;
}

/** Whether the quoted rule, run on the whole input, would mask a run opened
 * by `quote` whose part before the cut is `keptLength` characters (after the
 * address and key rules, as the quoted rule sees it). The run continues to
 * the first quote or newline past the cut; the rule masks it when that is the
 * same quote and the content reaches the minimum. */
function maskedAcrossCut(quote: string, keptLength: number, tail: CutTail): boolean {
  QUOTE_STOP.lastIndex = tail.end;
  const stop = QUOTE_STOP.exec(tail.input);
  if (!stop || stop[0] !== quote) return false;
  const rest = tail.input.slice(tail.end, stop.index);
  if (rest.length > QUOTED_TAIL_EXACT_MAX) return true;
  const restLength = rest.replace(EMAIL_RE, "[redacted-email]").replace(API_KEY_RE, "[redacted-key]").length;
  return keptLength + restLength >= QUOTED_MIN;
}

/** The quoted rule, with the regex's own left-to-right semantics: an opening
 * quote's run ends at the first quote or newline, and matches when that is
 * the same quote and the content is long enough; otherwise the scan resumes
 * one character on. A run still open at the end of cut text is decided
 * against the input past the cut (`maskedAcrossCut`) and, when the rule
 * would have masked it, masked to the end with the rule's replacement. */
function maskQuoted(t: Tracked, tail: CutTail | null): Tracked {
  const s = t.s;
  const spans: Array<[number, number, string]> = [];
  let p = 0;
  while (p < s.length) {
    let open = p;
    while (open < s.length && s[open] !== '"' && s[open] !== "'") open++;
    if (open >= s.length) break;
    const quote = s[open]!;
    let stop = open + 1;
    while (stop < s.length && s[stop] !== '"' && s[stop] !== "'" && s[stop] !== "\n") stop++;
    const replacement = `${quote}[redacted-content]${quote}`;
    if (stop >= s.length) {
      if (tail && maskedAcrossCut(quote, s.length - open - 1, tail)) spans.push([open, s.length, replacement]);
      break;
    }
    if (s[stop] === quote && stop - open - 1 >= QUOTED_MIN) {
      spans.push([open, stop + 1, replacement]);
      p = stop + 1;
    } else {
      p = open + 1;
    }
  }
  return replaceSpans(t, spans);
}

/**
 * The blanket scrubbers. This is both the fallback for unrecognised
 * messages and the per-value scrub inside kept diagnostic fields.
 *
 * Its own four rules (addresses, the retired key, long quoted runs, long
 * ids) run exactly as they always have, in their order, so their output is
 * unchanged. Two things sit around them:
 * - The text is cut at SCAN_LIMIT first, and no rule's match may span the
 *   cut: a run of credential characters or an address the cut lands in is
 *   dropped (`boundForScan` with SCAN_CUT_CHAR), and a quoted run the cut
 *   leaves open is masked when the rule would have masked it whole.
 * - Every character the rules left visible that lies inside a credential on
 *   the shared list is hidden, each such stretch becoming [redacted-key].
 *   Hiding only what the rules left visible, rather than redacting
 *   credentials first, keeps the rules' own decisions: a credential inside a
 *   quoted run no longer shortens the run under the rule's minimum.
 */
function scrubText(text: string): string {
  const input = boundForScan(text, SCAN_LIMIT, SCAN_CUT_CHAR);
  const tail = input.length < text.length ? { input: text, end: input.length } : null;
  let t: Tracked = { s: input, from: Array.from({ length: input.length }, (_, i) => i) };
  t = replaceAll(t, EMAIL_RE, "[redacted-email]");
  t = replaceAll(t, API_KEY_RE, "[redacted-key]");
  t = maskQuoted(t, tail);
  t = replaceAll(t, GOOGLE_ID_RE, "[redacted-id]");

  const credential = credentialMask(input);
  let out = "";
  let hiding = false;
  for (let i = 0; i < t.s.length; i++) {
    const origin = t.from[i]!;
    if (origin >= 0 && credential[origin]) {
      if (!hiding) out += REDACTED_KEY;
      hiding = true;
    } else {
      out += t.s[i];
      hiding = false;
    }
  }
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
