/**
 * A file reference's source is read only through a source the caller may
 * use: the source type's read tool must not be off in the caller's access
 * view. `sourceResolversFor` is where the three readers converge (the
 * plugin crossing, `file_download_link`, and the download route's
 * redemption), so the check is made there, once, before any token is
 * resolved, and a source that is off answers exactly as a source that is not
 * connected.
 *
 * The token lookup is stubbed; the access view is the real one unless a test
 * switches it for a stub.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "@datatorag-mcp/db";

const resolveServiceToken = vi.fn();
vi.mock("./service-token", () => ({
  resolveServiceToken: (...args: unknown[]) => resolveServiceToken(...args),
}));

type StubView = { tool: (name: string) => Promise<{ state: "allowed" | "off" }> };
const viewStub: { current: StubView | null } = { current: null };
const accessForCalls = vi.fn();
vi.mock("./access/access", async (orig) => {
  const actual = await orig<typeof import("./access/access")>();
  return {
    ...actual,
    accessFor: (...args: Parameters<typeof actual.accessFor>) => {
      accessForCalls(...args);
      return (viewStub.current as unknown as ReturnType<typeof actual.accessFor>) ?? actual.accessFor(...args);
    },
  };
});

const { sourceResolversFor } = await import("./file-source");
const { crossFile, FILE_REFERENCE_TYPES, sourceReadTool } = await import("./file-crossing");
const { createDownloadLink, redeemDownloadLink, resetDownloadLinks, DOWNLOAD_PATH } = await import("./file-download");

const BASE = "https://gw.example.test";
const CONNECTIONS = `${BASE}/dashboard/connections`;
const GRANT = "openid https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/drive";
const FILE = Buffer.from("From: a@example.com\r\nSubject: fixture\r\n\r\nbody\r\n");
const REF = { type: "gmail_message", message_id: "msg-fixture-1" };
const USER = "user-1";

/** A database the resolvers' token half must never touch: the token lookup
 * is stubbed, and the real view decides a public source tool with no read.
 * The plugin address lookup is the one query it answers. */
function database() {
  const reads = { select: 0 };
  const db = {
    select: () => {
      reads.select += 1;
      return {
        from: () => ({
          where: () => ({ limit: async () => [{ slug: "gws-mcp", containerPort: 40001, githubRepoUrl: "local" }] }),
        }),
      };
    },
  } as unknown as Database;
  return { db, reads };
}

const fetches: string[] = [];
const fetchFn = (async (url: string | URL) => {
  fetches.push(String(url));
  return String(url).endsWith("/internal/file-bytes")
    ? new Response(new Uint8Array(FILE), {
        status: 200,
        headers: { "Content-Type": "message/rfc822", "X-File-Name": encodeURIComponent("Fixture.eml") },
      })
    : Response.json({ content: [{ type: "text", text: "Attached (fixture receipt)" }], isError: false });
}) as unknown as typeof fetch;

const textOf = (r: { content: Array<{ text?: string }> }) => r.content.map((c) => c.text).join(" ");

/** Switches the source's read tool off, and nothing else. */
function sourceToolOff(tool = sourceReadTool("gmail_message")) {
  const seen: string[] = [];
  viewStub.current = {
    tool: async (name) => {
      seen.push(name);
      return { state: name === tool ? "off" : "allowed" };
    },
  };
  return seen;
}

beforeEach(() => {
  vi.clearAllMocks();
  viewStub.current = null;
  fetches.length = 0;
  resetDownloadLinks();
  resolveServiceToken.mockResolvedValue({ token: "source-token-fixture", accountEmail: "a@example.com", scopes: GRANT });
});

function crossing(db: Database) {
  return crossFile({
    userId: USER,
    tool: "atlassian-mcp__jira_add_attachment",
    toolName: "jira_add_attachment",
    args: { issue_key: "FIX-1", file: REF },
    destinationUrl: "http://localhost:40002/mcp",
    destinationToken: "destination-token-fixture",
    ...sourceResolversFor(db, USER),
    surface: "mcp",
    connectionsUrl: CONNECTIONS,
    fetchFn,
  });
}

function mint(db: Database) {
  return createDownloadLink({
    userId: USER,
    args: { file: REF },
    baseUrl: BASE,
    deps: { ...sourceResolversFor(db, USER), surface: "mcp", connectionsUrl: CONNECTIONS, fetchFn },
  });
}

describe("the source's read tool", () => {
  it("is the reference type's plugin and its read tool, namespaced", () => {
    for (const [type, t] of Object.entries(FILE_REFERENCE_TYPES)) {
      expect(sourceReadTool(type)).toBe(`${t.plugin}__${t.scopeTool}`);
    }
  });
});

describe("a source whose read tool is off for the caller", () => {
  it("refuses the crossing as a source that is not connected, before any token is resolved", async () => {
    const { db } = database();
    resolveServiceToken.mockResolvedValueOnce(null);
    const notConnected = await crossing(db);
    expect(notConnected.isError).toBe(true);

    vi.clearAllMocks();
    const seen = sourceToolOff();
    const off = await crossing(db);
    expect(off).toEqual(notConnected);
    expect(seen).toEqual([sourceReadTool("gmail_message")]);
    expect(resolveServiceToken).not.toHaveBeenCalled();
    expect(fetches).toEqual([]);
  });

  it("refuses file_download_link as a source that is not connected, before any token is resolved", async () => {
    const { db } = database();
    resolveServiceToken.mockResolvedValueOnce(null);
    const notConnected = await mint(db);
    expect(notConnected.isError).toBe(true);

    vi.clearAllMocks();
    sourceToolOff();
    const off = await mint(db);
    expect(textOf(off)).toBe(textOf(notConnected));
    expect(resolveServiceToken).not.toHaveBeenCalled();
    expect(fetches).toEqual([]);
  });

  it("refuses the download redemption as a source that is not connected, before any token is resolved", async () => {
    const { db } = database();
    const minted = await mint(db);
    expect(minted.isError).toBeUndefined();
    const token = String(JSON.parse(textOf(minted)).link.url).split(DOWNLOAD_PATH)[1];
    const send = vi.fn(async () => {});
    const deps = () => ({ ...sourceResolversFor(db, USER), surface: "mcp" as const, connectionsUrl: CONNECTIONS, fetchFn });

    // Not connected at the click: the link stays open, nothing is sent.
    resolveServiceToken.mockResolvedValueOnce(null);
    expect(await redeemDownloadLink(token, deps, send)).toEqual({ kind: "source" });

    vi.clearAllMocks();
    fetches.length = 0;
    sourceToolOff();
    expect(await redeemDownloadLink(token, deps, send)).toEqual({ kind: "source" });
    expect(resolveServiceToken).not.toHaveBeenCalled();
    expect(fetches).toEqual([]);
    expect(send).not.toHaveBeenCalled();
  });
});

describe("the real access view", () => {
  it("lets every current source through, with one view and no read of its own", async () => {
    const { db, reads } = database();
    const resolvers = sourceResolversFor(db, USER);
    for (const [type, t] of Object.entries(FILE_REFERENCE_TYPES)) {
      const resolved = await resolvers.resolveToken(t.service, undefined, sourceReadTool(type));
      expect(resolved, type).toEqual({ token: "source-token-fixture", accountEmail: "a@example.com", scopes: GRANT });
    }
    expect(resolveServiceToken).toHaveBeenCalledTimes(Object.keys(FILE_REFERENCE_TYPES).length);
    expect(accessForCalls).toHaveBeenCalledTimes(1);
    expect(reads.select).toBe(0);
  });

  it("crosses and mints exactly as before", async () => {
    const { db } = database();
    const crossed = await crossing(db);
    expect(crossed.isError).toBe(false);
    expect(textOf(crossed)).toContain("fixture receipt");
    const minted = await mint(db);
    expect(minted.isError).toBeUndefined();
  });
});
