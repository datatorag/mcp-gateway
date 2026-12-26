import { describe, expect, it } from "vitest";
import { SCENARIOS } from "@/gateway/tests/scenarios";
import { REGISTRY_CLASSIFICATION } from "@/gateway/playground/registry-snapshot";
import { RESTRICTED_PLUGIN_TOOL_NAMES } from "@/gateway/access/restricted-tools";
import { SURFACES, bareToolName, isPublicTool, surfaceOfTool } from "./surfaces";

describe("the status page's surfaces (SCRUM-431)", () => {
  it("name every scenario, and nothing that is not one", () => {
    expect(SURFACES.map((s) => s.key).sort()).toEqual(SCENARIOS.map((s) => s.key).sort());
  });

  it("show Platform last", () => {
    expect(SURFACES.at(-1)).toEqual({ key: "gateway", name: "Platform" });
  });

  it("place each registered tool under its own service, never under Platform", () => {
    for (const [name] of REGISTRY_CLASSIFICATION) {
      if (!isPublicTool(name)) continue;
      expect(surfaceOfTool(name), name).not.toBe("gateway");
      expect(bareToolName(name).startsWith(surfaceOfTool(name)), name).toBe(true);
    }
  });

  it("leave out the tools of a service offered to admins only (SCRUM-468)", () => {
    expect(isPublicTool("brevo-mcp__campaign_send")).toBe(false);
    expect(isPublicTool("notion-mcp__notion_search")).toBe(true);
  });

  it("place the gateway's own tools under Platform, and the skills tools under Skills", () => {
    for (const name of ["echo", "list_connected_accounts", "file_download_link"]) expect(surfaceOfTool(name)).toBe("gateway");
    expect(surfaceOfTool("skills_search")).toBe("skills");
  });

  it("leave out the runner's admin-only tools and gws_run, and keep everything else", () => {
    for (const name of ["tests_run", "tests_status", "tests_results", "gws-mcp__gws_run"]) expect(isPublicTool(name), name).toBe(false);
    for (const name of ["gws-mcp__gmail_send", "file_download_link", "skills_get"]) expect(isPublicTool(name), name).toBe(true);
  });

  it("leave out every plugin tool the restricted plugin tool table names, and keep its neighbors", () => {
    expect(RESTRICTED_PLUGIN_TOOL_NAMES.length).toBeGreaterThan(0);
    for (const name of RESTRICTED_PLUGIN_TOOL_NAMES) expect(isPublicTool(name), name).toBe(false);
    // The delete for good of a trashed Drive item is everyone's, so it is shown like its neighbors.
    for (const name of ["gws-mcp__drive_delete_trashed_file", "gws-mcp__drive_trash_file", "gws-mcp__drive_get_file"]) {
      expect(isPublicTool(name), name).toBe(true);
    }
  });

  it("leave out the tools of an admin-only service (SCRUM-454)", () => {
    for (const name of ["slack-mcp__slack_message_post", "slack-mcp__slack_channels_list"]) expect(isPublicTool(name), name).toBe(false);
    // A prefix match on the slug with its separator, not on the word.
    expect(isPublicTool("notion-mcp__notion_search")).toBe(true);
  });

  it("leave out an admin-only service's tools when the vendor's own server serves them (SCRUM-511)", () => {
    // Named by the vendor's prefix, with no plugin slug in the name.
    expect(isPublicTool("posthog__exec")).toBe(false);
    expect(isPublicTool("posthog-mcp__posthog_project_get")).toBe(false);
  });
});
