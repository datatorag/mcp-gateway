/**
 * The shared listing (MCP tools/list, the agent, a skill run, the runner)
 * leaves out a restricted connector's tools for every user who is not
 * entitled to it, plugin rows and the vendor's own tools alike, and never
 * asks the vendor for them. Staff holders see them, and a user who holds no
 * such connection reads no role.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Database } from "@datatorag-mcp/db";

const isAdmin = vi.fn();
vi.mock("./admin", () => ({ isAdmin: (...args: unknown[]) => isAdmin(...args) }));
const listConnectedServiceIds = vi.fn();
vi.mock("./connected-services", () => ({
  listConnectedServiceIds: (...args: unknown[]) => listConnectedServiceIds(...args),
}));
const resolveServiceToken = vi.fn();
vi.mock("./service-token", async (orig) => ({
  ...(await orig<typeof import("./service-token")>()),
  resolveServiceToken: (...args: unknown[]) => resolveServiceToken(...args),
}));
const listUpstreamTools = vi.fn();
vi.mock("./upstream-tools", async (orig) => ({
  ...(await orig<typeof import("./upstream-tools")>()),
  listUpstreamTools: (...args: unknown[]) => listUpstreamTools(...args),
}));

import { listUserToolRows } from "./user-tools";

const row = (slug: string, name: string) => ({
  namespacedName: `${slug}__${name}`,
  description: name,
  inputSchemaJson: { type: "object", properties: {} },
  readOnlyHint: null,
  destructiveHint: null,
  serverSlug: slug,
});
const ROWS = [row("gws-mcp", "gmail_search"), row("slack-mcp", "slack_channels_list"), row("slack-mcp", "slack_dm_send")];
const db = {
  select: () => ({ from: () => ({ innerJoin: () => ({ where: () => Promise.resolve(ROWS) }) }) }),
} as unknown as Database;

const names = async () => (await listUserToolRows(db, "user-1")).map((r) => r.namespacedName);

describe("listUserToolRows and a restricted connector", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    isAdmin.mockResolvedValue(false);
    resolveServiceToken.mockResolvedValue({ token: "tok", accountEmail: "a@example.com" });
    listUpstreamTools.mockResolvedValue([{ name: "exec", description: "A vendor tool.", inputSchema: { type: "object" } }]);
  });

  it("a PostHog holder who is not staff costs no token resolution and no call to PostHog", async () => {
    listConnectedServiceIds.mockResolvedValue(new Set(["google-workspace", "posthog"]));
    expect(await names()).toEqual(["gws-mcp__gmail_search"]);
    expect(resolveServiceToken).not.toHaveBeenCalled();
    expect(listUpstreamTools).not.toHaveBeenCalled();
  });

  it("a holder who is not staff is listed none of its tools, plugin or vendor", async () => {
    listConnectedServiceIds.mockResolvedValue(new Set(["google-workspace", "slack", "posthog"]));
    expect(await names()).toEqual(["gws-mcp__gmail_search"]);
    expect(isAdmin).toHaveBeenCalledTimes(1);
  });

  it("a staff holder is listed every one of them", async () => {
    isAdmin.mockResolvedValue(true);
    listConnectedServiceIds.mockResolvedValue(new Set(["google-workspace", "slack", "posthog"]));
    expect(await names()).toEqual([
      "gws-mcp__gmail_search",
      "slack-mcp__slack_channels_list",
      "slack-mcp__slack_dm_send",
      "posthog__exec",
    ]);
  });

  it("a user who holds no such connection is listed every tool of what they hold, with no role read", async () => {
    listConnectedServiceIds.mockResolvedValue(new Set(["google-workspace"]));
    expect(await names()).toEqual(["gws-mcp__gmail_search"]);
    expect(isAdmin).not.toHaveBeenCalled();
    expect(listConnectedServiceIds).toHaveBeenCalledTimes(1);
  });
});

describe("listUserToolRows with the request's view", () => {
  it("reads the role once when the view is shared with the built-ins", async () => {
    vi.clearAllMocks();
    isAdmin.mockResolvedValue(false);
    listConnectedServiceIds.mockResolvedValue(new Set(["slack", "posthog"]));
    const { accessFor } = await import("./access/access");
    const view = accessFor(db, "user-1", {
      builtins: [{ definition: { name: "tests_run" }, visibility: "restricted", entitledTo: ["staff"] }],
    });
    await Promise.all([listUserToolRows(db, "user-1", { view }), view.tool("tests_run")]);
    expect(isAdmin).toHaveBeenCalledTimes(1);
  });
});
