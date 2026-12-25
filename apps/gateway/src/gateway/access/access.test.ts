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
// The restricted plugin tool table restricts no tool to staff, so the view's
// lookup is given one made-up tool that is. Every other name is answered by
// the real table, and the table itself is the real one.
const STAFF_ONLY_STAND_IN = vi.hoisted(() => "gws-mcp__staff_only_stand_in");
vi.mock("./restricted-tools", async (orig) => {
  const real = await orig<typeof import("./restricted-tools")>();
  return {
    ...real,
    pluginToolVisibility: (name: string) =>
      name === STAFF_ONLY_STAND_IN ? { visibility: "restricted" as const, entitledTo: ["staff" as const] } : real.pluginToolVisibility(name),
  };
});

import { accessFor, usableServices } from "./access";
import { GWS_RUN_TOOL, RESTRICTED_PLUGIN_TOOLS } from "./restricted-tools";
import { isRestricted } from "./visibility";
import { CONNECTABLE_SERVICES } from "@/app/dashboard/connections/service-registry";

const db = {} as Database;
const USER = "user-1";
const DELETE_TOOL = "gws-mcp__drive_delete_trashed_file";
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

  it("declares the raw call and nothing else in the table: the delete for good of a trashed Drive item is everyone's", () => {
    expect([...RESTRICTED_PLUGIN_TOOLS.keys()]).toEqual([GWS_RUN_TOOL]);
    expect(RESTRICTED_PLUGIN_TOOLS.get(DELETE_TOOL)).toBeUndefined();
    expect(RESTRICTED_PLUGIN_TOOLS.get(STAFF_ONLY_STAND_IN)).toBeUndefined();
  });

  it("allows the delete for good of a trashed Drive item for a user who is not staff, without reading anything", async () => {
    expect(await accessFor(db, USER).tool(DELETE_TOOL)).toEqual({ state: "allowed" });
    expect(isAdmin).not.toHaveBeenCalled();
    expect(resolveUserEmail).not.toHaveBeenCalled();
  });

  it("resolves a staff-only plugin tool by the role alone: off for a user who is not staff, though on the raw call's list", async () => {
    process.env.GWS_RUN_ALLOWED_ACCOUNTS = "listed@example.com";
    expect(await accessFor(db, USER).tool(STAFF_ONLY_STAND_IN)).toEqual({ state: "off" });
    expect(resolveUserEmail).not.toHaveBeenCalled();
    expect(isAdmin).toHaveBeenCalledTimes(1);
    isAdmin.mockResolvedValue(true);
    expect(await accessFor(db, USER).tool(STAFF_ONLY_STAND_IN)).toEqual({ state: "allowed" });
    // Its neighbors on the same plugin are everyone's, and read nothing.
    isAdmin.mockClear();
    expect(await accessFor(db, USER).tool("gws-mcp__drive_trash_file")).toEqual({ state: "allowed" });
    expect(isAdmin).not.toHaveBeenCalled();
  });

  it("lets a failed role read fail that tool's decision", async () => {
    isAdmin.mockRejectedValue(new Error("db down"));
    await expect(accessFor(db, USER).tool(STAFF_ONLY_STAND_IN)).rejects.toThrow("db down");
  });

  it("leaves the raw call to its allowlist: staff who are not on the list do not get it", async () => {
    isAdmin.mockResolvedValue(true);
    expect(await accessFor(db, USER).tool(GWS_RUN_TOOL)).toEqual({ state: "off" });
    process.env.GWS_RUN_ALLOWED_ACCOUNTS = "listed@example.com";
    expect(await accessFor(db, USER).tool(GWS_RUN_TOOL)).toEqual({ state: "allowed" });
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
    launchedServiceIds.mockResolvedValue(new Set(CONNECTABLE_SERVICES.map((s) => s.id)));
  });

  it("are off for every user who is not staff, plugin and vendor tools alike", async () => {
    const view = accessFor(db, USER);
    for (const name of [SLACK_TOOL, BREVO_TOOL, VENDOR_TOOL, "posthog-mcp__insights_list", "slack-mcp__not_a_real_tool"]) {
      expect(await view.tool(name), name).toEqual({ state: "off" });
    }
  });

  it("are allowed for staff", async () => {
    isAdmin.mockResolvedValue(true);
    const view = accessFor(db, USER);
    for (const name of [SLACK_TOOL, BREVO_TOOL, VENDOR_TOOL]) expect(await view.tool(name), name).toEqual({ state: "allowed" });
  });

  it("decide a connector by id and a server by slug the same way, with no launch read", async () => {
    const view = accessFor(db, USER);
    for (const id of ["slack", "brevo", "posthog"]) expect(await view.service(id), id).toEqual({ state: "off" });
    for (const slug of ["slack-mcp", "brevo-mcp", "posthog-mcp", "posthog"]) expect(await view.server(slug), slug).toEqual({ state: "off" });
    expect(await view.service("google-workspace")).toEqual({ state: "allowed" });
    expect(await view.server("gws-mcp")).toEqual({ state: "allowed" });
    expect(await view.service("not-a-service")).toEqual({ state: "allowed" });
    expect(launchedServiceIds).not.toHaveBeenCalled();
  });

  it("match the server slug exactly, before the first separator, and nothing named like an Object property", async () => {
    const view = accessFor(db, USER);
    expect(await view.tool("Slack-mcp__x")).toEqual({ state: "allowed" });
    expect(await view.tool("constructor__x")).toEqual({ state: "allowed" });
    expect(await view.tool("toString__x")).toEqual({ state: "allowed" });
    expect(isAdmin).not.toHaveBeenCalled();
    expect(await view.tool("slack-mcp___x")).toEqual({ state: "off" });
    expect(await view.tool("slack-mcp__x__y")).toEqual({ state: "off" });
  });

  it("read nothing for a tool of a public connector", async () => {
    const view = accessFor(db, USER);
    expect(await view.tool("gws-mcp__gmail_search")).toEqual({ state: "allowed" });
    expect(await view.tool("notion-mcp__notion_search")).toEqual({ state: "allowed" });
    expect(isAdmin).not.toHaveBeenCalled();
  });

  it("read the role once per view, shared with the built-ins and the connector decisions", async () => {
    const view = accessFor(db, USER, { builtins });
    await view.tool("tests_run");
    for (const name of [SLACK_TOOL, BREVO_TOOL, VENDOR_TOOL]) await view.tool(name);
    await view.connector("slack");
    expect(isAdmin).toHaveBeenCalledTimes(1);
  });

  it("let a failed role read fail the decision, as the listing always has", async () => {
    isAdmin.mockRejectedValue(new Error("db down"));
    await expect(accessFor(db, USER).tool(SLACK_TOOL)).rejects.toThrow("db down");
  });
});

describe("usableServices", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    isAdmin.mockResolvedValue(false);
  });

  it("drops a restricted service for a user who is not staff, and keeps it for staff", async () => {
    const connected = new Set(["google-workspace", "slack", "posthog"]);
    expect([...(await usableServices(connected, accessFor(db, USER)))]).toEqual(["google-workspace"]);
    isAdmin.mockResolvedValue(true);
    expect([...(await usableServices(connected, accessFor(db, USER)))]).toEqual(["google-workspace", "slack", "posthog"]);
  });

  it("reads no role when no restricted service is connected", async () => {
    expect([...(await usableServices(new Set(["notion"]), accessFor(db, USER)))]).toEqual(["notion"]);
    expect(isAdmin).not.toHaveBeenCalled();
  });
});

/* Two filters over one decision. What RUNS or SCHEDULES (a skill run's
 * accounts, a schedule, a skill's run text) fails when an entitlement
 * cannot be read; what is only SHOWN hides that service and renders the
 * rest. */
describe("usable versus displayable, when an entitlement cannot be read", () => {
  const failing = {
    service: async (id: string) => {
      if (id === "slack") throw new Error("role read failed");
      return { state: "allowed" as const };
    },
  };
  const accounts = [{ connectorType: "google-workspace" }, { connectorType: "slack" }];

  it("usableServices and usableAccounts fail the operation", async () => {
    const { usableServices, usableAccounts } = await import("./access");
    await expect(usableServices(new Set(["google-workspace", "slack"]), failing)).rejects.toThrow("role read failed");
    await expect(usableAccounts(accounts, failing)).rejects.toThrow("role read failed");
  });

  it("displayableServices and displayableAccounts hide that service and keep the rest", async () => {
    const { displayableServices, displayableAccounts } = await import("./access");
    expect([...(await displayableServices(new Set(["google-workspace", "slack"]), failing))]).toEqual(["google-workspace"]);
    expect(await displayableAccounts(accounts, failing)).toEqual([{ connectorType: "google-workspace" }]);
  });
});
