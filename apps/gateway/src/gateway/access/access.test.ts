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

import { accessFor } from "./access";
import { GWS_RUN_TOOL } from "../gws-run-access";
import { CONNECTABLE_SERVICES } from "@/app/dashboard/connections/service-registry";

const db = {} as Database;
const USER = "user-1";
const builtins = [
  { definition: { name: "echo" } },
  { definition: { name: "tests_run" }, audience: "admin" as const },
];

const adminService = CONNECTABLE_SERVICES.find((s) => s.audience === "admin")!;
const gatedPublicService = CONNECTABLE_SERVICES.find((s) => !s.audience && s.launchPluginSlug)!;
const ungatedService = CONNECTABLE_SERVICES.find((s) => !s.audience && !s.launchPluginSlug)!;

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
