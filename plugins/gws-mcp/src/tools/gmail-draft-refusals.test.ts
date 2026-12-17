import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../create-server.js";
import { fakeClient } from "./fake-client.test-helper.js";

/* A draft call made the old way, missing to or subject, is refused in the
 * words it was refused in before. Until now the gateway refused it, against
 * a schema that required to and subject; those two became conditional (a
 * reply draft, a merge), so the gateway no longer refuses and the plugin
 * does. An agent reading "Nothing was sent." must still read it. The
 * expected words are main's gateway refusal, captured by running that code
 * on main's schemas, in gmail-draft-refusals.fixtures.json. Nothing reaches
 * Google: the fake client has no planned answer. */

const here = path.dirname(fileURLToPath(import.meta.url));
type Pinned = { tool: string; args: Record<string, unknown>; text: string };
const PINNED = JSON.parse(readFileSync(path.join(here, "gmail-draft-refusals.fixtures.json"), "utf8")) as Record<string, Pinned>;

async function call(name: string, args: Record<string, unknown>) {
  const { client, calls } = fakeClient([]);
  const server = createMcpServer(client);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(a), mcp.connect(b)]);
  const res = (await mcp.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
  return { res, calls };
}

describe("a draft missing to or subject, called the old way, is refused in the gateway's old words", () => {
  const keys = Object.keys(PINNED).filter((k) => k !== "_note");

  it("covers missing to, missing subject, and both, for each tool", () => {
    expect(keys.sort()).toEqual(
      ["create_missing_both", "create_missing_subject", "create_missing_to", "update_missing_both", "update_missing_subject", "update_missing_to"]
    );
  });

  for (const key of keys) {
    it(`${key}: ${PINNED[key].text}`, async () => {
      const { res, calls } = await call(PINNED[key].tool, PINNED[key].args);
      expect(res.isError).toBe(true);
      expect(res.content).toHaveLength(1);
      expect(res.content[0].text).toBe(PINNED[key].text);
      expect(calls).toHaveLength(0);
    });
  }
});
