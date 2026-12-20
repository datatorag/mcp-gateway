/**
 * The tool tester's list of a service's tools: a restricted service (Slack,
 * Brevo, PostHog) answers a user who is not entitled to it exactly as a
 * service that does not exist, and staff are listed its tools.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/session", () => ({ getSessionUserId: vi.fn(async () => "user-1") }));
const ROWS = ["slack_channels_list", "slack_dm_send"].map((name) => ({
  name,
  namespacedName: `slack-mcp__${name}`,
  description: name,
  inputSchemaJson: {},
}));
const select = vi.fn(() => ({
  from: () => ({ innerJoin: () => ({ where: () => ({ orderBy: () => Promise.resolve(ROWS) }) }) }),
}));
vi.mock("@/lib/db", () => ({ db: { select: () => select() } }));
const isAdmin = vi.fn();
vi.mock("@/gateway/admin", () => ({ isAdmin: (...args: unknown[]) => isAdmin(...args) }));

import { GET } from "./route";

const get = (service: string) => GET(new NextRequest(`http://localhost/api/playground/tools?service=${service}`));
const answer = async (res: Response) => ({ status: res.status, body: await res.json() });

describe("GET /api/playground/tools and a restricted service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    isAdmin.mockResolvedValue(false);
  });

  it("answers a user who is not entitled exactly as a service that does not exist, with no registry read", async () => {
    for (const service of ["slack", "brevo", "posthog"]) {
      expect(await answer(await get(service))).toEqual({ status: 400, body: { error: `Unknown service: ${service}` } });
    }
    expect(await answer(await get("no-such-service"))).toEqual({
      status: 400,
      body: { error: "Unknown service: no-such-service" },
    });
    expect(select).not.toHaveBeenCalled();
  });

  it("lists its tools to staff", async () => {
    isAdmin.mockResolvedValue(true);
    const res = await get("slack");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { tools: { namespacedName: string }[] };
    expect(body.tools.map((t) => t.namespacedName)).toEqual(["slack-mcp__slack_channels_list", "slack-mcp__slack_dm_send"]);
  });
});
