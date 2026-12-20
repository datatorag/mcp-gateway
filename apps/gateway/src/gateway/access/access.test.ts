/**
 * The access view: what it answers, and that it reads only what an answer
 * needs.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "@datatorag-mcp/db";

const isAdmin = vi.fn();
vi.mock("../admin", () => ({ isAdmin: (...a: unknown[]) => isAdmin(...a) }));
const resolveUserEmail = vi.fn();
vi.mock("../user-email", () => ({ resolveUserEmail: (...a: unknown[]) => resolveUserEmail(...a) }));
const launchedServiceIds = vi.fn();
vi.mock("../service-launch", () => ({ launchedServiceIds: (...a: unknown[]) => launchedServiceIds(...a) }));
const listHeldServiceIds = vi.fn();
vi.mock("../connected-services", () => ({
  listHeldServiceIds: (...a: unknown[]) => listHeldServiceIds(...a),
}));

import { accessFor } from "./access";
import { GWS_RUN_TOOL, RESTRICTED_PLUGIN_TOOLS } from "./restricted-tools";
import { isRestricted } from "./visibility";
import { CONNECTABLE_SERVICES } from "@/app/dashboard/connections/service-registry";

const db = {} as Database;
const USER = "user-1";
const builtins = [
  { definition: { name: "echo" } },
  { definition: { name: "tests_run" }, visibility: "restricted" as const, entitledTo: ["staff" as const] },
];

const adminService = CONNECTABLE_SERVICES.find((s) => isRestricted(s))!;
const gatedPublicService = CONNECTABLE_SERVICES.find((s) => !isRestricted(s) && s.launchPluginSlug)!;
const ungatedService = CONNECTABLE_SERVICES.find((s) => !isRestricted(s) && !s.launchPluginSlug)!;

describe("accessFor", () => {
  const savedList = process.env.GWS_RUN_ALLOWED_ACCOUNTS;
  beforeEach(() => {
    vi.clearAllMocks();
    isAdmin.mockResolvedValue(false);
    resolveUserEmail.mockResolvedValue("someone@example.com");
    launchedServiceIds.mockResolvedValue(new Set(CONNECTABLE_SERVICES.map((s) => s.id)));
    delete process.env.GWS_RUN_ALLOWED_ACCOUNTS;
  });
  afterEach(() => {
    if (savedList === undefined) delete process.env.GWS_RUN_ALLOWED_ACCOUNTS;
    else process.env.GWS_RUN_ALLOWED_ACCOUNTS = savedList;
  });

  it("allows an ordinary plugin tool without reading anything", async () => {
    const view = accessFor(db, USER, { builtins });
    expect(await view.tool("gws-mcp__gmail_search")).toEqual({ state: "allowed" });
    expect(isAdmin).not.toHaveBeenCalled();
    expect(resolveUserEmail).not.toHaveBeenCalled();
  });

  it("hides gws_run from an account not on the list, and allows it for one on it", async () => {
    expect(await accessFor(db, USER).tool(GWS_RUN_TOOL)).toEqual({ state: "off" });
    process.env.GWS_RUN_ALLOWED_ACCOUNTS = "Someone@Example.com";
    expect(await accessFor(db, USER).tool(GWS_RUN_TOOL)).toEqual({ state: "allowed" });
  });

  it("hides a staff built-in from a non-staff user and allows it for staff, reading the role once", async () => {
    const view = accessFor(db, USER, { builtins });
    expect(await view.tool("echo")).toEqual({ state: "allowed" });
    expect(isAdmin).not.toHaveBeenCalled();
    expect((await view.tool("tests_run")).state).toBe("off");
    expect((await view.tool("tests_run")).state).toBe("off");
    expect(isAdmin).toHaveBeenCalledTimes(1);

    isAdmin.mockResolvedValue(true);
    expect(await accessFor(db, USER, { builtins }).tool("tests_run")).toEqual({ state: "allowed" });
  });

  it("decides a name that is not one of the session's built-ins as a plugin tool", async () => {
    const view = accessFor(db, USER);
    expect(await view.tool("tests_run")).toEqual({ state: "allowed" });
    expect(isAdmin).not.toHaveBeenCalled();
  });

  it("lets a failed role read fail the built-in decision, as the listing always has", async () => {
    isAdmin.mockRejectedValue(new Error("db down"));
    await expect(accessFor(db, USER, { builtins }).tool("tests_run")).rejects.toThrow("db down");
  });

  it("offers a staff connector to staff only, and fails closed when the role cannot be read", async () => {
    expect(await accessFor(db, USER).connector(adminService.id)).toEqual({ offered: false });
    isAdmin.mockResolvedValue(true);
    expect(await accessFor(db, USER).connector(adminService.id)).toEqual({ offered: true });
    isAdmin.mockRejectedValue(new Error("db down"));
    expect(await accessFor(db, USER).connector(adminService.id)).toEqual({ offered: false });
  });

  it("offers a launch-gated connector only once launched, reading the launch once per view", async () => {
    launchedServiceIds.mockResolvedValue(new Set([ungatedService.id]));
    const view = accessFor(db, USER);
    expect((await view.connector(gatedPublicService.id)).offered).toBe(false);
    expect((await view.connector(adminService.id)).offered).toBe(false);
    expect(launchedServiceIds).toHaveBeenCalledTimes(1);
    expect(isAdmin).not.toHaveBeenCalled();
  });

  it("offers an ungated public connector without a query, and nothing it does not know", async () => {
    const view = accessFor(db, USER);
    expect(await view.connector(ungatedService.id)).toEqual({ offered: true });
    expect(launchedServiceIds).not.toHaveBeenCalled();
    expect((await view.connector("not-a-service")).offered).toBe(false);
  });

  it("records the role and launch read times when given somewhere to put them", async () => {
    const timing: { adminMs?: number; launchMs?: number } = {};
    const view = accessFor(db, USER, { builtins, timing });
    await view.connector(gatedPublicService.id);
    await view.tool("tests_run");
    expect(typeof timing.launchMs).toBe("number");
    expect(typeof timing.adminMs).toBe("number");
  });
});

describe("entitlements", () => {
  const savedList = process.env.GWS_RUN_ALLOWED_ACCOUNTS;
  beforeEach(() => {
    vi.clearAllMocks();
    isAdmin.mockResolvedValue(false);
    resolveUserEmail.mockResolvedValue("listed@example.com");
    launchedServiceIds.mockResolvedValue(new Set(CONNECTABLE_SERVICES.map((s) => s.id)));
    delete process.env.GWS_RUN_ALLOWED_ACCOUNTS;
  });
  afterEach(() => {
    if (savedList === undefined) delete process.env.GWS_RUN_ALLOWED_ACCOUNTS;
    else process.env.GWS_RUN_ALLOWED_ACCOUNTS = savedList;
  });

  it("declares Brevo, Slack, and PostHog restricted to staff, and every other connector public", () => {
    const restricted = CONNECTABLE_SERVICES.filter((s) => isRestricted(s));
    expect(restricted.map((s) => s.id)).toEqual(["brevo", "slack", "posthog"]);
    for (const s of restricted) expect(s.entitledTo).toEqual(["staff"]);
    for (const s of CONNECTABLE_SERVICES.filter((s) => !isRestricted(s))) expect(s.entitledTo).toBeUndefined();
  });

  it("declares gws_run restricted to the environment allowlist, in the plugin tool table", () => {
    expect(RESTRICTED_PLUGIN_TOOLS.get(GWS_RUN_TOOL)).toEqual({ visibility: "restricted", entitledTo: ["env_allowlist"] });
    expect(RESTRICTED_PLUGIN_TOOLS.get("constructor")).toBeUndefined();
  });

  it("resolves a staff-only built-in by the role alone, never the allowlist", async () => {
    process.env.GWS_RUN_ALLOWED_ACCOUNTS = "listed@example.com";
    const staffOnly = [{ definition: { name: "staff_tool" }, visibility: "restricted" as const, entitledTo: ["staff" as const] }];
    expect(await accessFor(db, USER, { builtins: staffOnly }).tool("staff_tool")).toEqual({ state: "off" });
    expect(resolveUserEmail).not.toHaveBeenCalled();
    isAdmin.mockResolvedValue(true);
    expect(await accessFor(db, USER, { builtins: staffOnly }).tool("staff_tool")).toEqual({ state: "allowed" });
  });

  it("resolves a staff-only connector by the role, after the launch gate", async () => {
    const slack = CONNECTABLE_SERVICES.find((s) => s.id === "slack")!;
    expect(await accessFor(db, USER).connector(slack.id)).toEqual({ offered: false });
    isAdmin.mockResolvedValue(true);
    expect(await accessFor(db, USER).connector(slack.id)).toEqual({ offered: true });
    launchedServiceIds.mockResolvedValue(new Set());
    expect(await accessFor(db, USER).connector(slack.id)).toEqual({ offered: false });
  });

  it("resolves an env-allowlist tool by the login email alone, never the role", async () => {
    expect(await accessFor(db, USER).tool(GWS_RUN_TOOL)).toEqual({ state: "off" });
    process.env.GWS_RUN_ALLOWED_ACCOUNTS = "LISTED@example.com";
    expect(await accessFor(db, USER).tool(GWS_RUN_TOOL)).toEqual({ state: "allowed" });
    isAdmin.mockResolvedValue(true);
    resolveUserEmail.mockResolvedValue("someone-else@example.com");
    expect(await accessFor(db, USER).tool(GWS_RUN_TOOL)).toEqual({ state: "off" });
    expect(isAdmin).not.toHaveBeenCalled();
  });

  it("applies an env-allowlist declaration on a built-in the same way, so nothing is special-cased by name", async () => {
    const listedOnly = [{ definition: { name: "listed_tool" }, visibility: "restricted" as const, entitledTo: ["env_allowlist" as const] }];
    expect(await accessFor(db, USER, { builtins: listedOnly }).tool("listed_tool")).toEqual({ state: "off" });
    process.env.GWS_RUN_ALLOWED_ACCOUNTS = "listed@example.com";
    expect(await accessFor(db, USER, { builtins: listedOnly }).tool("listed_tool")).toEqual({ state: "allowed" });
  });

  it("allows a restricted item when any one of its entitlements matches, reading each at most once", async () => {
    const either = [{ definition: { name: "either_tool" }, visibility: "restricted" as const, entitledTo: ["staff" as const, "env_allowlist" as const] }];
    process.env.GWS_RUN_ALLOWED_ACCOUNTS = "listed@example.com";
    const view = accessFor(db, USER, { builtins: either });
    expect(await view.tool("either_tool")).toEqual({ state: "allowed" });
    expect(await view.tool("either_tool")).toEqual({ state: "allowed" });
    expect(isAdmin).toHaveBeenCalledTimes(1);
    expect(resolveUserEmail).toHaveBeenCalledTimes(1);
  });

  it("closes a restricted item that names no entitlement to everyone", async () => {
    isAdmin.mockResolvedValue(true);
    process.env.GWS_RUN_ALLOWED_ACCOUNTS = "listed@example.com";
    const nobody = [{ definition: { name: "nobody_tool" }, visibility: "restricted" as const }];
    expect(await accessFor(db, USER, { builtins: nobody }).tool("nobody_tool")).toEqual({ state: "off" });
  });

  it("allows a public item, declared or by default, without reading anything", async () => {
    const pub = [
      { definition: { name: "declared_public" }, visibility: "public" as const },
      { definition: { name: "default_public" } },
    ];
    const view = accessFor(db, USER, { builtins: pub });
    expect(await view.tool("declared_public")).toEqual({ state: "allowed" });
    expect(await view.tool("default_public")).toEqual({ state: "allowed" });
    expect(await view.tool("gws-mcp__gmail_search")).toEqual({ state: "allowed" });
    expect(await view.connector(ungatedService.id)).toEqual({ offered: true });
    expect(isAdmin).not.toHaveBeenCalled();
    expect(resolveUserEmail).not.toHaveBeenCalled();
    expect(launchedServiceIds).not.toHaveBeenCalled();
  });
});

describe("a restricted connector's plugin tools", () => {
  const SLACK_TOOL = "slack-mcp__slack_channels_list";
  const BREVO_TOOL = "brevo-mcp__account_get";
  const VENDOR_TOOL = "posthog__exec";

  beforeEach(() => {
    vi.clearAllMocks();
    isAdmin.mockResolvedValue(false);
    listHeldServiceIds.mockResolvedValue(new Set());
  });

  it("are off for a holder who is not staff, and only for the connector held", async () => {
    listHeldServiceIds.mockResolvedValue(new Set(["slack"]));
    const view = accessFor(db, USER);
    expect(await view.tool(SLACK_TOOL)).toEqual({ state: "off" });
    expect(await view.tool("slack-mcp__not_a_real_tool")).toEqual({ state: "off" });
    expect(await view.tool(BREVO_TOOL)).toEqual({ state: "allowed" });
  });

  it("are off for a holder who is not staff when the vendor's own server serves them", async () => {
    listHeldServiceIds.mockResolvedValue(new Set(["posthog"]));
    expect(await accessFor(db, USER).tool(VENDOR_TOOL)).toEqual({ state: "off" });
    expect(await accessFor(db, USER).tool("posthog-mcp__insights_list")).toEqual({ state: "off" });
  });

  it("are allowed for a staff holder", async () => {
    isAdmin.mockResolvedValue(true);
    listHeldServiceIds.mockResolvedValue(new Set(["slack", "posthog"]));
    const view = accessFor(db, USER);
    expect(await view.tool(SLACK_TOOL)).toEqual({ state: "allowed" });
    expect(await view.tool(VENDOR_TOOL)).toEqual({ state: "allowed" });
  });

  it("leave a user who holds no such connection as they were, with no role read", async () => {
    const view = accessFor(db, USER);
    expect(await view.tool(SLACK_TOOL)).toEqual({ state: "allowed" });
    expect(await view.tool(VENDOR_TOOL)).toEqual({ state: "allowed" });
    expect(isAdmin).not.toHaveBeenCalled();
  });

  it("read nothing for a tool of a public connector", async () => {
    const view = accessFor(db, USER);
    expect(await view.tool("gws-mcp__gmail_search")).toEqual({ state: "allowed" });
    expect(await view.tool("notion-mcp__notion_search")).toEqual({ state: "allowed" });
    expect(listHeldServiceIds).not.toHaveBeenCalled();
    expect(isAdmin).not.toHaveBeenCalled();
  });

  it("read the connections and the role once per view, and only when a restricted connector's tool is asked", async () => {
    listHeldServiceIds.mockResolvedValue(new Set(["slack"]));
    const view = accessFor(db, USER);
    await view.tool("gws-mcp__gmail_search");
    expect(listHeldServiceIds).not.toHaveBeenCalled();
    expect(isAdmin).not.toHaveBeenCalled();
    for (const name of [SLACK_TOOL, "slack-mcp__slack_dm_send", "slack-mcp__slack_search"]) await view.tool(name);
    expect(listHeldServiceIds).toHaveBeenCalledTimes(1);
    expect(isAdmin).toHaveBeenCalledTimes(1);
  });

  it("take the connections the caller already read, and read none of their own", async () => {
    const view = accessFor(db, USER, { connected: new Set(["slack"]) });
    expect(await view.tool(SLACK_TOOL)).toEqual({ state: "off" });
    expect(listHeldServiceIds).not.toHaveBeenCalled();
    expect(isAdmin).toHaveBeenCalledTimes(1);
  });

  it("look up a restricted connector missing from the caller's set, because it may be held through a legacy row", async () => {
    listHeldServiceIds.mockResolvedValue(new Set(["slack"]));
    const view = accessFor(db, USER, { connected: new Set(["google-workspace"]) });
    expect(await view.tool(SLACK_TOOL)).toEqual({ state: "off" });
    expect(listHeldServiceIds).toHaveBeenCalledTimes(1);
  });

  it("match the server slug exactly, before the first separator, and nothing named like an Object property", async () => {
    listHeldServiceIds.mockResolvedValue(new Set(["slack"]));
    const view = accessFor(db, USER);
    expect(await view.tool("Slack-mcp__x")).toEqual({ state: "allowed" });
    expect(await view.tool("constructor__x")).toEqual({ state: "allowed" });
    expect(await view.tool("toString__x")).toEqual({ state: "allowed" });
    expect(listHeldServiceIds).not.toHaveBeenCalled();
    expect(await view.tool("slack-mcp___x")).toEqual({ state: "off" });
    expect(await view.tool("slack-mcp__x__y")).toEqual({ state: "off" });
  });

  it("decide a server slug the same way, with no launch read", async () => {
    listHeldServiceIds.mockResolvedValue(new Set(["posthog"]));
    const view = accessFor(db, USER);
    expect(await view.server("posthog")).toEqual({ state: "off" });
    expect(await view.server("posthog-mcp")).toEqual({ state: "off" });
    expect(await view.server("slack-mcp")).toEqual({ state: "allowed" });
    expect(await view.server("gws-mcp")).toEqual({ state: "allowed" });
    expect(launchedServiceIds).not.toHaveBeenCalled();
  });

  it("ask the held read about the restricted connectors only", async () => {
    await accessFor(db, USER).tool(SLACK_TOOL);
    expect(listHeldServiceIds).toHaveBeenCalledWith(db, USER, ["brevo", "slack", "posthog"]);
  });

  it("let a failed role read fail the decision, as the listing always has", async () => {
    listHeldServiceIds.mockResolvedValue(new Set(["slack"]));
    isAdmin.mockRejectedValue(new Error("db down"));
    await expect(accessFor(db, USER).tool(SLACK_TOOL)).rejects.toThrow("db down");
  });
});
