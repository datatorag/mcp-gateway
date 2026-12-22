/**
 * The one list of credential shapes. Every place that must not hold a
 * credential reads it: the stored error message (`usage/write.ts`, which
 * covers usage_events and skill_runs), the analytics scrub (`usage/redact.ts`)
 * and the secret check on a saved skill file (`skills/catalogue-store.ts`).
 *
 * Each pattern is a provider's real token prefix plus a minimum body length,
 * so a word in prose that happens to start the same way does not match. The
 * one exception is our own retired API key prefix, which is distinctive
 * enough on its own and has always been matched by prefix alone.
 *
 * Redaction uses every entry. The skill secret check refuses a save only on
 * the entries marked `refuseInSkills`, the set it refused before this list
 * existed: a skill that saves today must still save, so a new shape here
 * never turns into a refused save. Those entries' trailing parts (the PEM
 * block, the JWT signature, the webhook path) were widened for redaction
 * only, and the JWT header was reshaped to stay fast; none of it changes
 * which texts are refused. `catalogue-store.test.ts` pins that against the
 * older list, on named inputs and on generated ones.
 *
 * Callers bound the text first (`boundForScan`, or a size limit): a few
 * patterns cost more than linear time on a long run without whitespace.
 *
 * The regexes are neither global nor sticky, so `refusedInSkillFile` can
 * call `.test()` on them without carrying state between calls; the
 * replacement uses its own global copies.
 */

export interface SecretPattern {
  name: string;
  re: RegExp;
  /** True on the shapes the skill secret check refuses. */
  refuseInSkills?: true;
}

export const SECRET_PATTERNS: readonly SecretPattern[] = [
  // Our own API keys, retired; a value in that shape can still arrive in an error.
  { name: "datatorag-api-key", re: /sk-dtrmcp_[A-Za-z0-9_-]*/ },
  // The whole block when its end is present, else to the end of the text, so
  // the key body goes with the header.
  {
    name: "pem-private-key",
    re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/,
    refuseInSkills: true,
  },
  { name: "stripe-secret-key", re: /\bsk_(?:live|test)_[A-Za-z0-9]{8,}/, refuseInSkills: true },
  // Slack bot, user, app, legacy and workspace tokens.
  { name: "slack-token", re: /\bxox[abprs]-[A-Za-z0-9-]{8,}/, refuseInSkills: true },
  // Slack token rotation: refresh tokens and the rotating access tokens.
  { name: "slack-rotating-token", re: /\bxoxe(?:\.xox[abprs])?-[A-Za-z0-9-]{8,}/ },
  { name: "aws-access-key-id", re: /\bAKIA[0-9A-Z]{16}\b/, refuseInSkills: true },
  { name: "github-token", re: /\bgh[pousr]_[A-Za-z0-9]{20,}/, refuseInSkills: true },
  // A JSON web token, signature included. It matches exactly the texts the
  // plain form `\beyJ[A-Za-z0-9_-]{20,}\.` (and the rest) matches, without
  // its cost: the header may not cross a "-eyJ" followed by twenty token
  // characters. Such an "-eyJ" starts a header of its own that reaches the
  // same dot, so a match still exists from there, and no start rescans a run
  // another start already covers. The plain form rescanned the rest of a
  // long run from every "-eyJ" in it, which took seconds. No length bound,
  // so a long header is still matched to its end. After the signature it
  // takes every further dot-separated segment, so two tokens joined by a
  // "-" or "_", or a five-part token, go as one redaction rather than leaving
  // the second payload behind.
  {
    name: "jwt",
    re: /\beyJ(?:[A-Za-z0-9_]|-(?!eyJ[A-Za-z0-9_-]{20})){20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*/,
    refuseInSkills: true,
  },
  // A database connection string carrying a password: the skill check's
  // original form, unchanged, so a "/" or ":" in either part still matches
  // and a long password is redacted whole. Its cost grows with the square of
  // a long run without whitespace or "@", which every caller bounds: the
  // sinks at 8 KB (`boundForScan`), a skill file at its size limit.
  {
    name: "connection-string-password",
    re: /\bpostgres(?:ql)?:\/\/[^\s:]+:[^\s@]+@/,
    refuseInSkills: true,
  },
  // A Slack incoming webhook, path included.
  { name: "slack-webhook", re: /\bhooks\.slack\.com\/services\/[A-Za-z0-9/_-]*/, refuseInSkills: true },
  // Google OAuth access tokens.
  { name: "google-access-token", re: /\bya29\.[A-Za-z0-9._-]{20,}/ },
  // Notion integration tokens.
  { name: "notion-token", re: /\bntn_[A-Za-z0-9]{20,}/ },
  // Brevo API keys.
  { name: "brevo-api-key", re: /\bxkeysib-[A-Za-z0-9-]{20,}/ },
  // PostHog personal API keys. Project keys are public and not matched.
  { name: "posthog-personal-key", re: /\bphx_[A-Za-z0-9]{20,}/ },
  // Atlassian API tokens: "ATATT" and a body of about 190 characters ending in
  // "=" and a checksum. Forty is far under any real token and far over a word.
  { name: "atlassian-api-token", re: /\bATATT[A-Za-z0-9_=-]{40,}/ },
  // GitHub fine-grained personal access tokens: "github_pat_", 22 characters,
  // "_", 59 characters.
  { name: "github-fine-grained-token", re: /\bgithub_pat_[A-Za-z0-9_]{22,}/ },
  // Stripe restricted keys.
  { name: "stripe-restricted-key", re: /\brk_(?:live|test)_[A-Za-z0-9]{20,}/ },
  // Stripe webhook signing secrets.
  { name: "stripe-webhook-secret", re: /\bwhsec_[A-Za-z0-9+/=]{20,}/ },
  // Slack app-level tokens: the app prefix, then a version number, the app
  // id, a run of digits and a hex secret, joined by dashes.
  { name: "slack-app-token", re: /\bxapp-[A-Za-z0-9-]{20,}/ },
  // Brevo SMTP keys.
  { name: "brevo-smtp-key", re: /\bxsmtpsib-[A-Za-z0-9-]{20,}/ },
  // Legacy Notion internal-integration tokens: "secret_" and 43 letters and
  // digits, wherever they appear (after "NOTION_" or "%20" too). Forty keeps
  // out an identifier that merely starts with "secret_", and the body takes
  // no "_", so "client_secret_value" stays.
  { name: "notion-legacy-token", re: /secret_[A-Za-z0-9]{40,}/ },
  // Google API keys: "AIza" and 35 characters, wherever they appear, followed
  // by anything.
  { name: "google-api-key", re: /AIza[A-Za-z0-9_-]{35}/ },
  // Anthropic API keys.
  { name: "anthropic-api-key", re: /\bsk-ant-[A-Za-z0-9_-]{20,}/ },
];

const GLOBAL_PATTERNS: readonly RegExp[] = SECRET_PATTERNS.map(
  (p) => new RegExp(p.re.source, `${p.re.flags}g`)
);

export const REDACTED_KEY = "[redacted-key]";

const SKILL_REFUSED: readonly RegExp[] = SECRET_PATTERNS.filter((p) => p.refuseInSkills).map((p) => p.re);

/** True when a skill file holds a shape the skill secret check refuses. */
export function refusedInSkillFile(text: string): boolean {
  return SKILL_REFUSED.some((re) => re.test(text));
}

/** Every character a credential shape can hold, except in the two shapes
 * `boundForScan` handles apart (a PEM block and a connection string).
 * `secret-patterns.test.ts` checks every other pattern's match against it. */
export const TOKEN_CHAR = /[A-Za-z0-9_.=+/-]/;
const CONNECTION_SCHEME = /postgres(?:ql)?:\/\//;
const WHITESPACE = /\s/;

/**
 * Bounds text before a regex pass, so a long message cannot make a pattern
 * slow. A caller slices at a limit with margin past its own output cap, then
 * redacts, then caps.
 *
 * Cutting at the limit could leave the first part of a credential, too short
 * to match its pattern, and a credential redacted earlier in the text can
 * shrink it by thousands of characters and pull that fragment under the
 * final cap. So this guarantees that no credential straddles the cut:
 * - When the cut lands inside a run of token characters, the whole run goes.
 *   Every shape but two is made only of token characters (`TOKEN_CHAR`), so
 *   one cut in half is inside that run.
 * - A connection string can hold any character but whitespace in its user
 *   and password, so one cut before its "@" lies in the last run without
 *   whitespace; that run is cut from its first connection-string scheme.
 * - A PEM block whose end was cut matches to the end of the text.
 * What it keeps is whole: minified JSON keeps everything up to the last
 * delimiter before the cut. A run made only of token characters goes whole,
 * however long.
 *
 * `cutChar` is the class walked back over; a caller whose own rules match
 * more characters than a credential passes a wider one (the analytics scrub
 * adds "@", so an address the cut lands in goes whole too). It is also walked
 * back over before a connection-string scheme, so nothing glued to the
 * scheme is left as a fragment.
 */
export function boundForScan(text: string, limit: number, cutChar: RegExp = TOKEN_CHAR): string {
  if (text.length <= limit) return text;
  let end = limit;
  if (cutChar.test(text[limit]!)) {
    while (end > 0 && cutChar.test(text[end - 1]!)) end--;
  }
  if (!WHITESPACE.test(text[limit]!)) {
    let runStart = end;
    while (runStart > 0 && !WHITESPACE.test(text[runStart - 1]!)) runStart--;
    const scheme = text.slice(runStart, end).search(CONNECTION_SCHEME);
    if (scheme >= 0) {
      end = runStart + scheme;
      while (end > runStart && cutChar.test(text[end - 1]!)) end--;
    }
  }
  return text.slice(0, end);
}

/** Marks every character of `text` that some credential pattern matches.
 * Each pattern runs on the text as given, so overlapping shapes are all
 * marked and the list's order decides nothing. */
export function credentialMask(text: string): Uint8Array {
  const mask = new Uint8Array(text.length);
  for (const re of GLOBAL_PATTERNS) {
    for (const m of text.matchAll(re)) mask.fill(1, m.index, m.index + m[0].length);
  }
  return mask;
}

/** Replaces every credential-shaped run with `[redacted-key]` and changes
 * nothing else: prose, emails and ids pass through byte for byte. Works from
 * the mask, not pattern by pattern, so one shape inside another (a key whose
 * body happens to hold a shorter key's shape) is hidden whole. */
export function redactCredentials(text: string): string {
  const mask = credentialMask(text);
  let out = "";
  let i = 0;
  while (i < text.length) {
    const start = i;
    const hidden = mask[i];
    while (i < text.length && mask[i] === hidden) i++;
    out += hidden ? REDACTED_KEY : text.slice(start, i);
  }
  return out;
}
