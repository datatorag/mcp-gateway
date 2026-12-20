import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../create-server.js";
import { GwsClient } from "../gws-client.js";
import { GwsApiError } from "../google-api/errors.js";
import { googleTail } from "./google-tail.js";

/* The "(Google: ...)" ending every worded Google refusal carries, from one
 * helper (SCRUM-536). The not-found answer is pinned whole here, as it read
 * before the helper existed, so moving its ending changed nothing. */

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

afterEach(() => {
  vi.restoreAllMocks();
});

describe("googleTail", () => {
  it("carries the status, the reason, and the error text", () => {
    expect(googleTail(new GwsApiError("API error: x", 404, "notFound"))).toBe("(Google: 404 notFound, API error: x)");
  });

  it("leaves out a reason Google did not give", () => {
    expect(googleTail(new GwsApiError("API error: x", 400))).toBe("(Google: 400, API error: x)");
  });
});

describe("the not-found answer ends as it did before the helper", () => {
  it("drive_get_file on a missing id reads exactly as before", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const p = new URL(String(input)).pathname;
      if (p === "/drive/v3/about") return json({ user: { emailAddress: "owner@example.com" } });
      return json({ error: { code: 404, message: "File not found: f-gone.", status: "NOT_FOUND" } }, 404);
    });
    const server = createMcpServer(new GwsClient({ accessToken: "fixture-bearer-not-a-real-token" }));
    const [a, b] = InMemoryTransport.createLinkedPair();
    const mcp = new Client({ name: "test", version: "1.0.0" });
    await Promise.all([server.connect(a), mcp.connect(b)]);
    const res = (await mcp.callTool({ name: "drive_get_file", arguments: { file_id: "f-gone" } })) as {
      content: Array<{ text: string }>;
    };
    expect(res.content[0].text).toBe(
      "Google Drive has no file or folder with the id f-gone in owner@example.com. " +
        "It may have been deleted for good, it may not be shared with this account, or it may belong to another connected Google account. " +
        "A file in the trash is still found. drive_search finds a file's current id. " +
        "The account argument reads from another connected account, and list_connected_accounts names the connected accounts. " +
        '(Google: 404 NOT_FOUND, API error: {"error":{"code":404,"message":"File not found: f-gone.","reason":"NOT_FOUND"}})'
    );
  });
});
