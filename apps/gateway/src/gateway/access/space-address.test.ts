/**
 * Which space a request is addressed to, and the addresses of an
 * organization.
 *
 * The last two blocks read the gateway's own source: one function decides
 * the space, so nothing else may parse the organization prefix of a path or
 * read which host a request was sent to.
 */

import { describe, expect, it } from "vitest";
import { ORGANIZATION_CODE_ALPHABET, ORGANIZATION_CODE_PATTERN, generateOrganizationCode } from "./organization-code";
import {
  organizationAuthorizationServerMetadataUrl,
  organizationBaseUrl,
  organizationMcpUrl,
  organizationProtectedResourceMetadataUrl,
  spaceFromRequest,
} from "./space-address";
import { createMetadataRouter } from "../oauth/metadata";
import { PROTECTED_RESOURCE_PATH } from "../oauth/protected-resource";
import { appRouteDirectories, applicationSources, hostReadsIn, literalsIn } from "../../test-utils/source-scan";

const CODE = ORGANIZATION_CODE_ALPHABET.slice(0, 12);
const BASE = "https://gateway.example.test";
const PERSONAL = { kind: "personal" };
const ORGANIZATION = { kind: "organization", code: CODE };

const at = (originalUrl: string) => spaceFromRequest({ originalUrl });

describe("spaceFromRequest", () => {
  it.each([
    ["/"],
    ["/mcp"],
    ["/dashboard"],
    ["/oauth/authorize?client_id=abc"],
    ["/.well-known/oauth-protected-resource"],
    ["/.well-known/oauth-authorization-server"],
    [""],
  ])("reads %j as the personal space", (url) => {
    expect(at(url)).toEqual(PERSONAL);
  });

  it.each([
    [`/o/${CODE}/mcp`],
    [`/o/${CODE}`],
    [`/o/${CODE}/`],
    [`/o/${CODE}/oauth/authorize?client_id=abc&state=/o/other`],
    [`/o/${CODE}?x=1`],
    [`/o/${CODE}/.well-known/oauth-protected-resource`],
    [`/.well-known/oauth-protected-resource/o/${CODE}/mcp`],
    [`/.well-known/oauth-authorization-server/o/${CODE}`],
    [`/.well-known/oauth-authorization-server/o/${CODE}?x=1`],
  ])("reads the code from %j", (url) => {
    expect(at(url)).toEqual(ORGANIZATION);
  });

  it("returns a generated code as generated", () => {
    for (let i = 0; i < 200; i++) {
      const code = generateOrganizationCode();
      expect(at(`/o/${code}/mcp`)).toEqual({ kind: "organization", code });
    }
  });

  it.each([
    ["11 characters", `/o/${CODE.slice(0, 11)}/mcp`],
    ["13 characters", `/o/${CODE}b/mcp`],
    ["an uppercase letter", `/o/B${CODE.slice(1)}/mcp`],
    ["a vowel", `/o/a${CODE.slice(1)}/mcp`],
    ["a digit outside the alphabet", `/o/1${CODE.slice(1)}/mcp`],
    ["a percent escape", `/o/%62${CODE.slice(1)}/mcp`],
    ["an escaped newline after the code", `/o/${CODE}%0a/mcp`],
    ["a space after the code", `/o/${CODE} /mcp`],
    ["an empty code", "/o//mcp"],
    ["no code", "/o/"],
    ["the prefix alone", "/o"],
    ["an uppercase prefix", `/O/${CODE}/mcp`],
    ["a doubled leading slash", `//o/${CODE}/mcp`],
    ["a doubled slash before the code", `/o//${CODE}/mcp`],
    ["the prefix further down the path", `/x/o/${CODE}/mcp`],
    ["a dot segment before the prefix", `/x/../o/${CODE}/mcp`],
    ["no leading slash", `o/${CODE}/mcp`],
    ["the address in a query string", `/mcp?next=/o/${CODE}/mcp`],
    ["the address in a fragment", `/mcp#/o/${CODE}/mcp`],
    ["an absolute request target", `${BASE}/o/${CODE}/mcp`],
    ["another well-known name", `/.well-known/openid-configuration/o/${CODE}`],
    ["a well-known name with a malformed code", `/.well-known/oauth-protected-resource/o/${CODE}b/mcp`],
    ["a well-known name further down the path", `/x/.well-known/oauth-protected-resource/o/${CODE}/mcp`],
    ["a well-known name that only starts the same", `/.well-known/oauth-protected-resource-x/o/${CODE}/mcp`],
    ["a letter in place of the well-known dot", `/Xwell-known/oauth-protected-resource/o/${CODE}/mcp`],
    ["an underscore in place of the well-known dot", `/_well-known/oauth-authorization-server/o/${CODE}`],
    ["a slash in place of the well-known dot", `//well-known/oauth-protected-resource/o/${CODE}/mcp`],
    ["a hyphen in place of the well-known dot", `/-well-known/oauth-authorization-server/o/${CODE}/`],
    ["a space in place of the well-known dot", `/ well-known/oauth-protected-resource/o/${CODE}/mcp`],
    ["an escaped well-known dot", `/%2ewell-known/oauth-protected-resource/o/${CODE}/mcp`],
    ["an uppercase well-known name", `/.WELL-KNOWN/oauth-protected-resource/o/${CODE}/mcp`],
    ["a well-known name with no slash before the prefix", `/.well-known/oauth-protected-resourceo/${CODE}/mcp`],
  ])("reads %s as the personal space", (_name, url) => {
    expect(at(url)).toEqual(PERSONAL);
  });

  it("never throws on a request with no readable address", () => {
    for (const req of [{}, { originalUrl: undefined }, { originalUrl: null }, { originalUrl: 12 }, null, undefined]) {
      expect(spaceFromRequest(req as unknown as { originalUrl: string })).toEqual(PERSONAL);
    }
  });

  it("gives a code that passes the one shape pattern, and nothing else from the request", () => {
    const space = at(`/o/${CODE}/mcp?token=secret`);
    expect(space).toEqual(ORGANIZATION);
    expect(Object.keys(space).sort()).toEqual(["code", "kind"]);
    expect(space.kind === "organization" && ORGANIZATION_CODE_PATTERN.test(space.code)).toBe(true);
  });
});

describe("an organization's addresses", () => {
  it("are built from the base URL and the code", () => {
    expect(organizationBaseUrl(BASE, CODE)).toBe(`${BASE}/o/${CODE}`);
    expect(organizationMcpUrl(BASE, CODE)).toBe(`${BASE}/o/${CODE}/mcp`);
    expect(organizationProtectedResourceMetadataUrl(BASE, CODE)).toBe(
      `${BASE}/.well-known/oauth-protected-resource/o/${CODE}/mcp`
    );
    expect(organizationAuthorizationServerMetadataUrl(BASE, CODE)).toBe(
      `${BASE}/.well-known/oauth-authorization-server/o/${CODE}`
    );
  });

  it("are paths when the base is empty", () => {
    expect(organizationMcpUrl("", CODE)).toBe(`/o/${CODE}/mcp`);
  });

  it("use the well-known names the personal space serves", () => {
    const metadataPaths = createMetadataRouter(BASE).stack.map((layer) => layer.route?.path);
    const authorizationServer = organizationAuthorizationServerMetadataUrl("", CODE).split(`/o/${CODE}`)[0];
    const protectedResource = organizationProtectedResourceMetadataUrl("", CODE).split(`/o/${CODE}`)[0];
    expect(metadataPaths).toContain(authorizationServer);
    expect(protectedResource).toBe(PROTECTED_RESOURCE_PATH);
  });

  it("every one resolves back to its code", () => {
    for (const build of [
      organizationBaseUrl,
      organizationMcpUrl,
      organizationProtectedResourceMetadataUrl,
      organizationAuthorizationServerMetadataUrl,
    ]) {
      expect(at(build("", CODE)), build.name).toEqual(ORGANIZATION);
      expect(at(new URL(build(BASE, CODE)).pathname), build.name).toEqual(ORGANIZATION);
    }
  });

  it.each([
    ["13 characters", `${CODE}b`],
    ["a path", `${CODE.slice(0, 9)}/..`],
    ["an uppercase letter", `B${CODE.slice(1)}`],
    ["a trailing newline", `${CODE}\n`],
    ["empty", ""],
  ])("refuse a code that is not well shaped (%s), without repeating it", (_name, code) => {
    for (const build of [
      organizationBaseUrl,
      organizationMcpUrl,
      organizationProtectedResourceMetadataUrl,
      organizationAuthorizationServerMetadataUrl,
    ]) {
      let message = "";
      try {
        build(BASE, code);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).not.toBe("");
      if (code !== "") expect(message).not.toContain(code);
    }
  });
});

/** The one file that may parse the organization prefix or read the host. */
const RESOLVER = "src/gateway/access/space-address.ts";

/** Another site's address that has `/o/` in it and is not ours. */
const FOREIGN_ADDRESSES = ["https://accounts.google.com/o/oauth2/v2/auth"];

/**
 * Literal text that spells the organization prefix: `/o/` anywhere, or a
 * literal that is `/o` and nothing else (a mount path, a `startsWith`, the
 * end of a template). A regular expression is read as its source with `\/`
 * as `/`, and its `^` and `$` are set aside for the second form.
 */
function spellsOrganizationPrefix(literal: string): boolean {
  const text = FOREIGN_ADDRESSES.reduce((rest, address) => rest.split(address).join(""), literal);
  return text.includes("/o/") || text.replace(/^\^|\$$/g, "") === "/o";
}

const prefixUsesIn = (text: string) => literalsIn(text).filter((literal) => spellsOrganizationPrefix(literal.text));

describe("the scan for the organization prefix, on planted code", () => {
  it.each([
    ["an Express route", `app.all("/o/:code/mcp", handler);`],
    ["a mount", `app.use("/o", router);`],
    ["a prefix test", `if (req.path.startsWith('/o/')) next();`],
    ["a regular expression", String.raw`const m = /^\/o\/([a-z0-9]+)/.exec(req.path);`],
    ["a regular expression for the prefix alone", String.raw`const m = /^\/o$/.test(req.path);`],
    ["a built regular expression", `const re = new RegExp("^/o/" + shape);`],
    ["a template", "const url = `${base}/o/${code}/mcp`;"],
    ["a template that ends at the prefix", "const url = `${base}/o`;"],
    ["a well-known route", `router.get("/.well-known/oauth-protected-resource/o/:code/mcp", handler);`],
    ["a rewrite", `const rewrites = [{ source: "/o/:code/:path*", destination: "/api/o" }];`],
    ["text in a page", `const el = <a href="x">open /o/abc now</a>;`],
  ])("finds %s", (_name, code) => {
    expect(prefixUsesIn(code)).not.toEqual([]);
  });

  it.each([
    ["a comment", `// The organization's address is /o/<code>/mcp.\nconst a = 1;`],
    ["a block comment", `/** Mounted at "/o/:code". */\nconst a = 1;`],
    ["the Google authorize address", `const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");`],
    ["another path", `app.get("/oauth/authorize", handler); app.get("/open", handler); app.get("/docs/o", handler);`],
    ["a word with a slash", `const label = "and/or"; const io = "I/O";`],
  ])("leaves %s alone", (_name, code) => {
    expect(prefixUsesIn(code)).toEqual([]);
  });
});

describe("the scan for a read of the request's host, on planted code", () => {
  it.each([
    ["req.hostname", `const host = req.hostname;`],
    ["request.host", `const host = request.host;`],
    ["a request held by something else", `const host = ctx.req.hostname;`],
    ["subdomains", `const [sub] = req.subdomains;`],
    ["a destructured hostname", `const { hostname } = req;`],
    ["a renamed destructured host", `const { host: h } = request;`],
    ["the Host header by name", `const host = req.get("host");`],
    ["the Host header in another case", `const host = req.header("Host");`],
    ["the headers object", `const host = req.headers.host;`],
    ["the headers object by key", `const host = req.headers["host"];`],
    ["fetch headers", `const host = request.headers.get("host");`],
    ["the forwarded host", `const host = (await headers()).get("x-forwarded-host");`],
    ["the URL Next parsed", `const host = req.nextUrl.hostname;`],
  ])("finds %s", (_name, code) => {
    expect(hostReadsIn(code)).not.toEqual([]);
  });

  it.each([
    ["a parsed URL's hostname", `const host = new URL(redirectUri).hostname; const other = url.hostname;`],
    ["another header", `const origin = req.get("origin"); const ua = req.headers["user-agent"];`],
    ["a comment", `// reads req.hostname\nconst a = 1;`],
    ["an option named hostname", `request({ hostname, port, path });`],
  ])("leaves %s alone", (_name, code) => {
    expect(hostReadsIn(code)).toEqual([]);
  });
});

describe("one function decides the space", () => {
  const sources = applicationSources();

  it("reads the whole gateway: server.ts, the resolver, and several hundred more", () => {
    const files = sources.map((source) => source.file);
    expect(files).toContain("server.ts");
    expect(files).toContain("next.config.ts");
    expect(files).toContain("src/proxy.ts");
    expect(files).toContain(RESOLVER);
    expect(files.length).toBeGreaterThan(500);
    expect(files.filter((file) => /\.test\.|test-utils/.test(file))).toEqual([]);
  });

  it("no file but the resolver spells the organization prefix of a path", () => {
    const hits = sources
      .filter((source) => source.file !== RESOLVER)
      .flatMap((source) => prefixUsesIn(source.text).map((hit) => `${source.file}:${hit.line}`));
    expect(hits).toEqual([]);
    // The rule is live: the resolver itself is found by it.
    expect(prefixUsesIn(sources.find((source) => source.file === RESOLVER)!.text)).not.toEqual([]);
  });

  it("no page or route of the app lives under a directory named o", () => {
    expect(appRouteDirectories().filter((dir) => dir.split("/").includes("o"))).toEqual([]);
  });

  /**
   * The files that read the request's host today, with how many reads each
   * has and why. None chooses a space. A new read anywhere, these files
   * included, fails here until it is written down.
   */
  const HOST_READERS: Record<string, { reads: number; why: string }> = {
    "src/gateway/attribution.ts": {
      reads: 5,
      why: "Tells a referrer on our own site from an outside one, and rebuilds the landing URL for the record of where a visitor came from.",
    },
    "src/gateway/connectors/google/oauth.ts": {
      reads: 1,
      why: "Passes our own host to the same attribution parser on a connect start.",
    },
  };

  it("no file reads which host a request was sent to, but the listed ones", () => {
    const counts: Record<string, number> = {};
    for (const source of sources) {
      const reads = hostReadsIn(source.text).length;
      if (reads > 0) counts[source.file] = reads;
    }
    expect(counts).toEqual(Object.fromEntries(Object.entries(HOST_READERS).map(([file, entry]) => [file, entry.reads])));
  });
});
