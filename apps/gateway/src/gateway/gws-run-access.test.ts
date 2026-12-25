import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { Database } from "@datatorag-mcp/db";
import { PgDialect } from "drizzle-orm/pg-core";

const resolveUserEmail = vi.fn();
vi.mock("./user-email", () => ({
  resolveUserEmail: (...args: unknown[]) => resolveUserEmail(...args),
}));

import {
  GWS_RUN_REFUSAL,
  gwsRunAllowedFor,
  gwsRunAllowlistValue,
  onEnvAllowlist,
  publiclyListedTool,
} from "./gws-run-access";
import { accessFor } from "./access/access";
import { GWS_RUN_TOOL, RESTRICTED_PLUGIN_TOOLS, RESTRICTED_PLUGIN_TOOL_NAMES } from "./access/restricted-tools";

const db = {} as Database;

/* SCRUM-419, part 3: gws_run is listed and callable only for the login
 * emails in GWS_RUN_ALLOWED_ACCOUNTS. */
describe("gws_run allowlist", () => {
  beforeEach(() => {
    resolveUserEmail.mockReset();
    delete process.env.GWS_RUN_ALLOWED_ACCOUNTS;
  });
  afterEach(() => {
    delete process.env.GWS_RUN_ALLOWED_ACCOUNTS;
  });

  it("allows exactly the listed emails, without regard to case or spacing", () => {
    process.env.GWS_RUN_ALLOWED_ACCOUNTS = " One@Example.com, two@example.com ,";
    expect(gwsRunAllowedFor("one@example.com")).toBe(true);
    expect(gwsRunAllowedFor("TWO@example.com")).toBe(true);
    expect(gwsRunAllowedFor("three@example.com")).toBe(false);
    // A listed email inside a longer one is not that email.
    expect(gwsRunAllowedFor("xone@example.com")).toBe(false);
    expect(gwsRunAllowedFor("one@example.com.evil")).toBe(false);
  });

  it("reads the raw variable at call time, and an empty string when unset", () => {
    // The one reader the access view and the before rules both rely on.
    expect(gwsRunAllowlistValue()).toBe("");
    process.env.GWS_RUN_ALLOWED_ACCOUNTS = " One@Example.com,two@example.com ";
    expect(gwsRunAllowlistValue()).toBe(" One@Example.com,two@example.com ");
    process.env.GWS_RUN_ALLOWED_ACCOUNTS = "";
    expect(gwsRunAllowlistValue()).toBe("");
  });

  it("an empty or unset variable allows nobody", () => {
    expect(gwsRunAllowedFor("one@example.com")).toBe(false);
    process.env.GWS_RUN_ALLOWED_ACCOUNTS = "";
    expect(gwsRunAllowedFor("one@example.com")).toBe(false);
    process.env.GWS_RUN_ALLOWED_ACCOUNTS = " , ,";
    expect(gwsRunAllowedFor("one@example.com")).toBe(false);
    // An empty email never matches an empty entry.
    expect(gwsRunAllowedFor("")).toBe(false);
  });

  it("an unknown email is refused: a failed lookup hides the tool", () => {
    process.env.GWS_RUN_ALLOWED_ACCOUNTS = "one@example.com";
    expect(gwsRunAllowedFor(null)).toBe(false);
    expect(gwsRunAllowedFor(undefined)).toBe(false);
  });

  it("hides gws_run from an account that is not listed, and only gws_run", async () => {
    process.env.GWS_RUN_ALLOWED_ACCOUNTS = "one@example.com";
    resolveUserEmail.mockResolvedValue("other@example.com");
    expect(await onEnvAllowlist(db, "u")).toBe(false);
    expect(await accessFor(db, "u").tool(GWS_RUN_TOOL)).toEqual({ state: "off" });
    expect(await accessFor(db, "u").tool("gws-mcp__gmail_search")).toEqual({ state: "allowed" });

    resolveUserEmail.mockResolvedValue("one@example.com");
    expect(await onEnvAllowlist(db, "u")).toBe(true);
    expect(await accessFor(db, "u").tool(GWS_RUN_TOOL)).toEqual({ state: "allowed" });

    resolveUserEmail.mockResolvedValue(null);
    expect(await onEnvAllowlist(db, "u")).toBe(false);
    expect(await accessFor(db, "u").tool(GWS_RUN_TOOL)).toEqual({ state: "off" });
  });

  it("looks up no email for any other tool", async () => {
    await accessFor(db, "u").tool("gws-mcp__drive_search");
    expect(resolveUserEmail).not.toHaveBeenCalled();
  });

  it("the refusal names the dedicated tool families and nothing about the list", () => {
    expect(GWS_RUN_REFUSAL).toBe(
      "gws_run is not available on this account; use the gmail_, calendar_, drive_, sheets_, docs_ or tasks_ tools."
    );
    expect(GWS_RUN_REFUSAL).not.toMatch(/@|allow/i);
  });

  it("the public filter excludes every restricted plugin tool by its namespaced name, gws_run first", () => {
    const { sql, params } = new PgDialect().sqlToQuery(publiclyListedTool());
    // One placeholder per name in the restricted plugin tool table, in its
    // order; what follows is the admin-only plugins' prefixes, pinned in
    // public-tools.test.ts.
    const placeholders = RESTRICTED_PLUGIN_TOOL_NAMES.map((_, i) => `\\$${i + 1}`).join(", ");
    expect(sql).toMatch(new RegExp(`"namespaced_name" not in \\(${placeholders}\\)`));
    expect(params.slice(0, RESTRICTED_PLUGIN_TOOL_NAMES.length)).toEqual([...RESTRICTED_PLUGIN_TOOL_NAMES]);
    expect(params[0]).toBe(GWS_RUN_TOOL);
  });

  it("the public filter is built from the table: a tool restricted there is left out, and no other", () => {
    const { params } = new PgDialect().sqlToQuery(publiclyListedTool());
    expect(RESTRICTED_PLUGIN_TOOL_NAMES).toEqual([...RESTRICTED_PLUGIN_TOOLS.keys()]);
    expect(RESTRICTED_PLUGIN_TOOL_NAMES).toEqual([GWS_RUN_TOOL]);
    // The delete for good of a trashed Drive item is everyone's, so the filter does not name it.
    expect(params).not.toContain("gws-mcp__drive_delete_trashed_file");
    expect(params).not.toContain("gws-mcp__drive_trash_file");
  });

  it("the raw call's own entry is its allowlist, whatever else the table holds", () => {
    expect(RESTRICTED_PLUGIN_TOOLS.get(GWS_RUN_TOOL)).toEqual({ visibility: "restricted", entitledTo: ["env_allowlist"] });
  });
});
