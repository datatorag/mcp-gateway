import { describe, expect, it } from "vitest";
import { checkScrapeAddress, MAX_SCRAPE_URL_LENGTH } from "./address-guard";

/* SCRUM-510: the guard on the address is the main input control of
 * scrape_fetch, so every rule has a case. The refusal words are the actor's
 * own, so a refusal reads the same whichever side made it. */

const OWN = ["gateway.example.com"];
const check = (url: string) => checkScrapeAddress(url, { ownHosts: OWN });
const refused = (url: string) => {
  const result = check(url);
  return result.ok ? null : result.refused;
};

describe("checkScrapeAddress: what passes", () => {
  it.each([
    "https://example.com/",
    "http://example.com/a/b?c=d#e",
    "https://www.example.org:443/page",
    "http://example.org:80/",
    "https://sub.domain.example.co.uk/x",
    "https://8.8.8.8/",
    "https://[2606:4700:4700::1111]/",
    "https://example.com./trailing-dot",
  ])("%s", (url) => {
    const result = check(url);
    expect(result.ok).toBe(true);
  });

  it("answers the lowercased host without a trailing dot, for the hash", () => {
    expect(check("https://WWW.Example.COM./x")).toMatchObject({ ok: true, host: "www.example.com" });
  });
});

describe("checkScrapeAddress: what it refuses", () => {
  it("something that is not an address", () => {
    expect(refused("not a url")).toBe("not-a-url");
    expect(refused("")).toBe("not-a-url");
  });

  it.each(["ftp://example.com/", "file:///etc/passwd", "javascript:alert(1)", "data:text/html,hi", "gopher://example.com/"])(
    "a scheme other than http and https: %s",
    (url) => expect(refused(url)).toBe("scheme")
  );

  it("credentials in the address", () => {
    expect(refused("https://user:pass@example.com/")).toBe("credentials-in-url");
    expect(refused("https://user@example.com/")).toBe("credentials-in-url");
  });

  it.each(["https://example.com:8443/", "http://example.com:22/", "http://example.com:3000/"])("a port other than 80 and 443: %s", (url) =>
    expect(refused(url)).toBe("port")
  );

  it("an address longer than the bound, before it is parsed", () => {
    const long = `https://example.com/${"a".repeat(MAX_SCRAPE_URL_LENGTH)}`;
    expect(refused(long)).toBe("url-too-long");
  });

  it.each([
    ["loopback", "http://127.0.0.1/"],
    ["loopback, elsewhere in the range", "http://127.8.9.10/"],
    ["private 10/8", "http://10.1.2.3/"],
    ["private 172.16/12", "http://172.20.0.1/"],
    ["private 192.168/16", "http://192.168.1.1/"],
    ["link-local and cloud metadata", "http://169.254.169.254/latest/meta-data/"],
    ["carrier-grade 100.64/10", "http://100.100.100.200/"],
    ["multicast", "http://224.0.0.1/"],
    ["reserved and broadcast", "http://255.255.255.255/"],
    ["unspecified", "http://0.0.0.0/"],
    ["this network", "http://0.1.2.3/"],
    ["IETF protocol assignments", "http://192.0.0.8/"],
    ["benchmarking", "http://198.18.0.1/"],
    ["a decimal form of loopback", "http://2130706433/"],
    ["a hex form of loopback", "http://0x7f.0.0.1/"],
    ["a short form of loopback", "http://127.1/"],
    ["IPv6 loopback", "http://[::1]/"],
    ["6to4, carrying 127.0.0.1", "http://[2002:7f00:1::]/"],
    ["Teredo", "http://[2001::1]/"],
    ["IPv6 unspecified", "http://[::]/"],
    ["IPv6 unique local", "http://[fd00:ec2::254]/"],
    ["IPv6 link-local", "http://[fe80::1]/"],
    ["IPv6 multicast", "http://[ff02::1]/"],
    ["IPv4-mapped IPv6 of loopback", "http://[::ffff:127.0.0.1]/"],
    ["IPv4-mapped IPv6 of metadata, in hex", "http://[::ffff:a9fe:a9fe]/"],
    ["IPv4-compatible IPv6 of a private address", "http://[::10.0.0.1]/"],
    ["NAT64 of a private address", "http://[64:ff9b::a00:1]/"],
  ])("an address literal that is not public: %s", (_why, url) => expect(refused(url)).toBe("not-a-public-address"));

  it.each([
    ["localhost", "http://localhost/"],
    ["localhost, with a trailing dot", "http://localhost./"],
    ["a name under localhost", "http://api.localhost/"],
    ["a single-label name", "http://intranet/"],
    ["a single-label name, in capitals", "http://INTRANET/"],
    [".local", "http://printer.local/"],
    [".internal", "http://service.internal/"],
    [".test", "http://site.test/"],
    ["a cloud metadata name", "http://metadata.google.internal/computeMetadata/v1/"],
    ["a cloud metadata name outside a reserved suffix", "http://metadata.goog/"],
    ["another cloud metadata name", "http://metadata.tencentyun.com/"],
    ["the gateway's own host", "https://gateway.example.com/dashboard"],
    ["the gateway's own host, in capitals", "https://GATEWAY.example.com/"],
    ["a name under the gateway's own host", "https://www.gateway.example.com/"],
  ])("a name that is not a public web host: %s", (_why, url) => expect(refused(url)).toBe("not-a-public-address"));

  it("does not take a public name that merely ends like the gateway's host for the gateway's", () => {
    expect(check("https://notgateway.example.com/").ok).toBe(true);
  });

  it("says nothing of the address in its refusal", () => {
    const result = check("http://secret-path.local/private?token=abc");
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain("secret-path");
    expect(JSON.stringify(result)).not.toContain("token=abc");
  });
});
