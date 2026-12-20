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
