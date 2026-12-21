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
 * only, which changes no refusal. Two were narrowed so a long input stays
 * fast: a JWT glued to a preceding "-" and a connection string with a "/"
 * before its "@" no longer match. A marked entry may refuse less than its
 * older form, never more. `catalogue-store.test.ts` pins both directions.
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
  // A JSON web token, signature included. Anchored to the start of a run of
  // token characters, so a long run is tried once rather than from every
  // "eyJ" inside it (which took seconds on a long repeated input).
  {
    name: "jwt",
    re: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]*/,
    refuseInSkills: true,
  },
  // A database connection string carrying a password.
  // The user and password stop at a "/", where the host part has ended, so a
  // long run without an "@" is scanned only as far as the next "/" from each
  // start (the unbounded form took seconds on a long repeated scheme).
  {
    name: "connection-string-password",
    re: /\bpostgres(?:ql)?:\/\/[^\s:@/]+:[^\s@/]+@/,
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

/** The longest credential we expect to see cut in half by `boundForScan`.
 * Real tokens are a few hundred characters at most. */
const MAX_CUT_TOKEN = 512;

/**
 * Bounds text before a regex pass, so a long message cannot make a pattern
 * slow. A caller slices at a limit with margin past its own output cap, then
 * redacts, then caps.
 *
 * A credential cut at the slice point usually sits past the final cap and
 * is dropped by it, but not always: a long credential redacted earlier in the
 * text shrinks to fourteen characters and pulls everything after it forward.
 * So the cut also drops the run of non-whitespace it lands in, up to
 * MAX_CUT_TOKEN characters, and a fragment too short to match a pattern never
 * reaches the output. No shape spans whitespace except a PEM block, which
 * matches to the end of the text when its end is missing.
 */
export function boundForScan(text: string, limit: number): string {
  if (text.length <= limit) return text;
  if (/\s/.test(text[limit]!)) return text.slice(0, limit);
  let end = limit;
  const floor = Math.max(0, limit - MAX_CUT_TOKEN);
  while (end > floor && !/\s/.test(text[end - 1]!)) end--;
  return text.slice(0, end);
}

/** Replaces every credential-shaped run with `[redacted-key]` and changes
 * nothing else: prose, emails and ids pass through byte for byte. */
export function redactCredentials(text: string): string {
  let out = text;
  for (const re of GLOBAL_PATTERNS) out = out.replace(re, REDACTED_KEY);
  return out;
}
