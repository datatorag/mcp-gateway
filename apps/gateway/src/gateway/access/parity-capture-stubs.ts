/**
 * The stand-ins the captured parity pin mocks in, in a module with no
 * imports, so a mock factory can read them without loading the code it
 * stands in for.
 */

export const PARITY_ALLOWANCE = "parity: the call reached the allowance";

export const PARITY_VENDOR_TOOLS = [
  { name: "vendor_probe", description: "A vendor tool.", inputSchema: { type: "object", properties: {} } },
];

/** Placeholder scrape settings, so the scrape built-ins (`scrape_fetch` and
 * the rest, and `scrape_result`), whose `available()` reads these two, are in
 * the captured world. Not secrets: neither value works anywhere, and no
 * capture calls a scrape handler. The key meets the schema's 32 characters. */
export const PARITY_SCRAPE_ENV = {
  APIFY_API_TOKEN: "parity-capture-placeholder-not-a-token",
  SCRAPE_HOST_HASH_KEY: "parity-capture-placeholder-host-hash-key",
} as const;

/** The capture users whose plugin calls pass the allowance, so their calls
 * by name show what the dispatch answers past it (the connect link, the
 * unknown-server answer). Fixed ids, matching `CAPTURE_FIXTURES`. */
export const PARITY_OPEN_ALLOWANCE_USERS: readonly string[] = [
  "00000000-0000-4000-8000-000000000007",
  "00000000-0000-4000-8000-000000000008",
];

/** The stand-in for the plan allowance: open for the users above, refusing
 * every other plugin call with `PARITY_ALLOWANCE`. */
export function parityAllowance(_db: unknown, userId: string): { allowed: true } | { allowed: false; message: string } {
  return PARITY_OPEN_ALLOWANCE_USERS.includes(userId) ? { allowed: true } : { allowed: false, message: PARITY_ALLOWANCE };
}

/** A connect link's token is random per call; the capture keeps the link's
 * place and drops the token, everything after `/connect/` up to the next
 * whitespace, quote, or the end, whatever its length, so two captures of
 * one world are equal. */
export function withoutLinkToken(text: string): string {
  return text.replace(/\/connect\/[^\s"']+/g, "/connect/<token>");
}
