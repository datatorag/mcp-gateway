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
const { notConnectedMarkOf } = await import("./not-connected");
const { KNOWN_READ_TOOLS } = await import("./playground/tools");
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
          leftJoin: () => ({
            where: () => ({ limit: async () => [{ slug: "gws-mcp", containerPort: 40001, githubRepoUrl: "local" }] }),
          }),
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

function crossing(db: Database, file: Record<string, unknown> = REF) {
  return crossFile({
    userId: USER,
    tool: "atlassian-mcp__jira_add_attachment",
    toolName: "jira_add_attachment",
    args: { issue_key: "FIX-1", file },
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

  it("is a real tool that reads the same content, so its switch stops the file too", () => {
    const readTools = Object.fromEntries(
      Object.keys(FILE_REFERENCE_TYPES).map((type) => [type, sourceReadTool(type)])
    );
    expect(readTools).toEqual({
      gmail_message: "gws-mcp__gmail_read",
      gmail_attachment: "gws-mcp__gmail_read",
      drive_file: "gws-mcp__drive_read_file",
      drive_export: "gws-mcp__drive_read_file",
    });
    // A name no tool has cannot be switched off: it has no registry row.
    for (const [type, tool] of Object.entries(readTools)) expect(KNOWN_READ_TOOLS.has(tool), type).toBe(true);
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
    // The same words. Only a source the gateway found not connected carries
    // the mark a scheduled run pauses on; an access view switching the read
    // tool off is not a missing connection.
    expect(textOf(off)).toBe(textOf(notConnected));
    expect(off.isError).toBe(true);
    expect(notConnectedMarkOf(notConnected)).toEqual({ service: "google-workspace", reason: "not_connected" });
    expect(notConnectedMarkOf(off)).toBeNull();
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

/*
 * The crossing pauses a scheduled run only on the gateway's own
 * not-connected outcome for the source: no connection, an account that is
 * not connected, or a grant the provider refused for good. Never for a
 * refresh the provider did not answer, an access view that switches the read
 * tool off, or an account value naming more than one account; those keep
 * their words and carry no mark. With or without an account on the
 * reference.
 */
describe("what the crossing's source refusal carries for a scheduled run", () => {
  const NAMED = { ...REF, account: "other@example.com" };
  const NOT_CONNECTED_WORDS = "google-workspace is not connected. The file is";
  const NO_SUCH_ACCOUNT_WORDS = "No connected account found for other@example.com. The file is";
  const dead = { refreshFailed: true, service: "google-workspace", accountEmail: "a@example.com", reconnectNeeded: true };
  const transient = { ...dead, reconnectNeeded: false };
  const ambiguous = {
    ambiguous: true,
    choices: [
      { email: "other@example.com", workspace: "One" },
      { email: "other@example.com", workspace: "Two" },
    ],
  };

  const CASES: Array<{
    name: string;
    file: Record<string, unknown>;
    resolution?: unknown;
    off?: true;
    words: string;
    mark: { service: string; reason: string } | null;
  }> = [
    { name: "not connected, no account named", file: REF, resolution: null, words: NOT_CONNECTED_WORDS, mark: { service: "google-workspace", reason: "not_connected" } },
    { name: "not connected, an account named", file: NAMED, resolution: null, words: NO_SUCH_ACCOUNT_WORDS, mark: { service: "google-workspace", reason: "no_such_account" } },
    { name: "a dead grant, no account named", file: REF, resolution: dead, words: NOT_CONNECTED_WORDS, mark: { service: "google-workspace", reason: "reconnect" } },
    { name: "a dead grant, an account named", file: NAMED, resolution: dead, words: NO_SUCH_ACCOUNT_WORDS, mark: { service: "google-workspace", reason: "reconnect" } },
    { name: "a refresh the provider did not answer, no account named", file: REF, resolution: transient, words: NOT_CONNECTED_WORDS, mark: null },
    { name: "a refresh the provider did not answer, an account named", file: NAMED, resolution: transient, words: NO_SUCH_ACCOUNT_WORDS, mark: null },
    { name: "an ambiguous account", file: NAMED, resolution: ambiguous, words: NO_SUCH_ACCOUNT_WORDS, mark: null },
    { name: "the read tool off, no account named", file: REF, off: true, words: NOT_CONNECTED_WORDS, mark: null },
    { name: "the read tool off, an account named", file: NAMED, off: true, words: NO_SUCH_ACCOUNT_WORDS, mark: null },
  ];

  for (const c of CASES) {
    it(`${c.name}: ${c.mark ? `marked ${c.mark.reason}` : "unmarked"}, today's words`, async () => {
      const { db } = database();
      if (c.off) sourceToolOff();
      else resolveServiceToken.mockResolvedValueOnce(c.resolution);
      const result = await crossing(db, c.file);
      expect(result.isError).toBe(true);
      expect(textOf(result).startsWith(c.words)).toBe(true);
      expect(notConnectedMarkOf(result)).toEqual(c.mark);
      expect(fetches).toEqual([]);
    });
  }
});
