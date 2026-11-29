import net from "node:net";

/**
 * The guard on a scrape's address (SCRUM-510), run before any run starts.
 *
 * With `scrape_fetch` taking any public address, this is the tool's main
 * input control, so it is one function and every rule has a test. What it is
 * NOT: a network defence. The request leaves from Apify, not from us, and a
 * public name that resolves to a private address is the actor's to refuse
 * (it checks every hop). The guard keeps the tool to what it says it is, a
 * reader of public web pages, and refuses the obvious misuse before we pay
 * for a run. No name is resolved here.
 *
 * The refusal words are the actor's own (`not-a-public-address`, `port`,
 * ...), so a refusal reads the same whichever side made it. A refusal never
 * carries the address.
 */

/** The actor refuses anything longer, and so do we, before parsing it. */
export const MAX_SCRAPE_URL_LENGTH = 2000;

export type ScrapeAddressRefusal =
  | "not-a-url"
  | "url-too-long"
  | "scheme"
  | "credentials-in-url"
  | "port"
  | "not-a-public-address";

export type ScrapeAddressCheck =
  | { ok: true; url: string; host: string }
  | { ok: false; refused: ScrapeAddressRefusal };

/** Not the public web: unspecified, this-network, private, carrier-grade,
 * loopback, link-local (cloud metadata lives here), IETF assignments,
 * documentation, benchmarking, multicast and reserved. */
const CLOSED_V4 = new net.BlockList();
for (const [address, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const) {
  CLOSED_V4.addSubnet(address, bits, "ipv4");
}
/** Kept apart from the IPv4 list: a BlockList matches an IPv4 address
 * against its IPv4-mapped IPv6 rules, so one list holding `::ffff:0:0/96`
 * would refuse every IPv4 address. An IPv6 literal is checked here alone. */
const CLOSED_V6 = new net.BlockList();
for (const [address, bits] of [
  // IPv4-compatible, which takes in the unspecified and loopback addresses.
  ["::", 96],
  // IPv4-mapped, refused whole: an address literal in this form is never how
  // a public page is named.
  ["::ffff:0:0", 96],
  // NAT64, which can name any IPv4 address.
  ["64:ff9b::", 96],
  // 6to4 and Teredo, each of which carries an IPv4 address inside it.
  ["2002::", 16],
  ["2001::", 32],
  ["100::", 64],
  ["2001:db8::", 32],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const) {
  CLOSED_V6.addSubnet(address, bits, "ipv6");
}

/** Suffixes no public web host carries. */
const CLOSED_SUFFIXES = [".localhost", ".local", ".internal", ".test"];

/** Cloud providers' metadata services, refused by name as well as by range
 * (the ones under `.internal` are refused by suffix already). */
const METADATA_HOSTS = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "instance-data.ec2.internal",
  "metadata.tencentyun.com",
  "metadata.platformequinix.com",
]);

function closedName(host: string, ownHosts: readonly string[]): boolean {
  if (host === "localhost" || !host.includes(".")) return true;
  if (CLOSED_SUFFIXES.some((suffix) => host.endsWith(suffix))) return true;
  if (METADATA_HOSTS.has(host)) return true;
  return ownHosts.some((own) => host === own || host.endsWith(`.${own}`));
}

/** The host of an address, lowercased and without a trailing dot, or null. */
export function hostOf(raw: string): string | null {
  try {
    return new URL(raw).hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return null;
  }
}

/**
 * Whether `raw` names a public web page this service may fetch. `ownHosts`
 * are the gateway's own hosts (and their subdomains), refused by name.
 */
export function checkScrapeAddress(raw: string, opts: { ownHosts: readonly string[] }): ScrapeAddressCheck {
  if (raw.length > MAX_SCRAPE_URL_LENGTH) return { ok: false, refused: "url-too-long" };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, refused: "not-a-url" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return { ok: false, refused: "scheme" };
  if (url.username || url.password) return { ok: false, refused: "credentials-in-url" };
  // The parser drops a scheme's default port, so any port left is another.
  if (url.port && url.port !== "80" && url.port !== "443") return { ok: false, refused: "port" };

  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  const literal = host.replace(/^\[|\]$/g, "");
  const family = net.isIP(literal);
  if (family !== 0) {
    const closed = family === 6 ? CLOSED_V6.check(literal, "ipv6") : CLOSED_V4.check(literal, "ipv4");
    if (closed) return { ok: false, refused: "not-a-public-address" };
  } else if (closedName(host, opts.ownHosts.map((h) => h.toLowerCase().replace(/\.$/, "")).filter(Boolean))) {
    return { ok: false, refused: "not-a-public-address" };
  }
  return { ok: true, url: url.href, host };
}
