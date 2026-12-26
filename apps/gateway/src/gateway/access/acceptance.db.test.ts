/**
 * Acceptance, through the real endpoint: a real Express app with
 * `mountMcpEndpoint` on it, a real Postgres, a real bearer row per user, and
 * an MCP client over HTTP. Each item is something a user can check from
 * their own client.
 *
 * The world is the captured parity pin's (`parity-capture.ts`), with the
 * same stand-ins for analytics, the plan allowance, and the vendor's
 * listing, so an answer here can be compared with what
 * `fixtures/parity-captured.json` holds for the same user.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { organizationMembers, type Database } from "@datatorag-mcp/db";
import { getTestDb, isDockerAvailable, stopTestDb } from "../../test-utils/db";
import { mcpClient, signIn, startMcpApp, type McpTestApp } from "../../test-utils/mcp-app";
import { seedOrganization } from "../../test-utils/seed-connection";

vi.mock("../../lib/posthog-server", () => ({ getPosthog: () => null, shutdownPosthog: vi.fn() }));
vi.mock("../../lib/slack", () => ({ sendSlack: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../lib/brevo", () => ({ isInternalEmail: () => false }));
vi.mock("../billing/enforce", async () => {
  const { parityAllowance } = await import("./parity-capture-stubs");
  return { checkCallAllowance: vi.fn(async (db: unknown, userId: string) => parityAllowance(db, userId)) };
});
vi.mock("../upstream-tools", async (orig) => {
  const { PARITY_VENDOR_TOOLS } = await import("./parity-capture-stubs");
  return { ...(await orig<typeof import("../upstream-tools")>()), listUpstreamTools: vi.fn(async () => PARITY_VENDOR_TOOLS) };
});

const { CAPTURE_ALLOWLIST, CAPTURE_FIXTURES, seedCaptureWorld } = await import("./parity-capture");
const { PARITY_ALLOWANCE, PARITY_SCRAPE_ENV, withoutLinkToken } = await import("./parity-capture-stubs");
const { MCP_SERVER_CAPABILITIES, MCP_SERVER_INFO } = await import("../mcp-server");
const { NAMESPACE_SEPARATOR } = await import("../plugin-manager");

type CapturedUser = {
  toolsList: { tools: { name: string }[] };
  instructions: string;
  gate: Record<string, string>;
};

/** The capture's two outcomes that are not a refusal's own words: a built-in
 * the user is served (never called by the capture), and a call that passed
 * the access gate and stopped at the stand-in allowance. */
const BUILT_IN_RUNS = "built-in runs";
const REACHED_ALLOWANCE = "reached the allowance";

/** The names to call for one user: every name the capture holds a refusal
 * for, and, of the calls that passed the gate, the first of each plugin and
 * each name that is not a plugin's. */
function namesToCall(gate: Record<string, string>): string[] {
  const passed = new Set<string>();
  return Object.keys(gate).filter((name) => {
    if (gate[name] === BUILT_IN_RUNS) return false;
    if (gate[name] !== REACHED_ALLOWANCE) return true;
    const at = name.indexOf(NAMESPACE_SEPARATOR);
    const group = at < 0 ? name : name.slice(0, at);
    if (passed.has(group)) return false;
    passed.add(group);
    return true;
  });
}

describe.skipIf(!isDockerAvailable())("acceptance, through the real endpoint", () => {
  let db: Database;
  let app: McpTestApp;
  const keys = ["GWS_RUN_ALLOWED_ACCOUNTS", ...Object.keys(PARITY_SCRAPE_ENV)] as const;
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  const captured = JSON.parse(
    readFileSync(join(__dirname, "fixtures", "parity-captured.json"), "utf8")
  ) as { users: Record<string, CapturedUser> };

  beforeAll(async () => {
    db = await getTestDb();
    await seedCaptureWorld(db);
    process.env.GWS_RUN_ALLOWED_ACCOUNTS = CAPTURE_ALLOWLIST;
    Object.assign(process.env, PARITY_SCRAPE_ENV);
    // The origin the capture was made with: it is in every connect link.
    app = await startMcpApp(db, { baseUrl: "https://gw.example.test" });
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    await stopTestDb();
  });

  // Being in a team changes nothing here, and neither does having left one.
  // The passes run in this order: first nobody is in a team, then everybody is
  // in one, as its owner, an admin, or a member, then nobody is again.
  describe.each([
    ["on their own", null],
    ["in a team", "join"],
    ["after leaving it", "leave"],
  ] as const)("a current user at /mcp, %s, gets the same initialize, tools/list, and tool calls as before", (_how, change) => {
    beforeAll(async () => {
      if (change === null) return;
      if (change === "leave") {
        const left = await db.delete(organizationMembers).returning({ userId: organizationMembers.userId });
        expect(left).toHaveLength(CAPTURE_FIXTURES.length);
        return;
      }
      const organizationId = await seedOrganization(db);
      const roles = ["owner", "admin", "member"] as const;
      await db.insert(organizationMembers).values(
        CAPTURE_FIXTURES.map((f, i) => ({ organizationId, userId: f.userId, role: roles[Math.min(i, 2)] }))
      );
    });

    it.each(CAPTURE_FIXTURES.map((f) => [f.key, f] as const))("%s", { timeout: 120_000 }, async (_key, fixture) => {
      const before = captured.users[fixture.key];
      const bearer = await signIn(db, fixture.userId);
      const { client, messages } = await mcpClient(app, "/mcp", bearer);
      try {
        // initialize
        expect(client.getInstructions()).toBe(before.instructions);
        expect(client.getServerVersion()).toEqual(MCP_SERVER_INFO);
        expect(client.getServerCapabilities()).toEqual(MCP_SERVER_CAPABILITIES);

        // tools/list, as it arrived, against the captured answer byte for byte
        await client.listTools();
        const answer = messages.find((m) => "result" in m && m.result && "tools" in m.result) as
          | { result: unknown }
          | undefined;
        expect(JSON.stringify(answer?.result ?? null, null, 2)).toBe(JSON.stringify(before.toolsList, null, 2));

        // tool calls: the gate's answer for each name, read as the capture reads it
        const names = namesToCall(before.gate);
        expect(names.length).toBeGreaterThan(0);
        for (const name of names) {
          const result = (await client.callTool({ name, arguments: {} })) as { content?: { text?: string }[] };
          const text = result.content?.[0]?.text ?? null;
          const outcome = text === PARITY_ALLOWANCE ? REACHED_ALLOWANCE : withoutLinkToken(String(text));
          expect(outcome, name).toBe(before.gate[name]);
        }

        // and one call that runs: a built-in the capture lists for every user
        expect(before.toolsList.tools.map((t) => t.name)).toContain("echo");
        const echo = await client.callTool({ name: "echo", arguments: { message: "acceptance" } });
        expect(echo).toEqual({ content: [{ type: "text", text: "[datatorag-mcp echo] acceptance" }] });
      } finally {
        await client.close();
      }
    });
  });
});
