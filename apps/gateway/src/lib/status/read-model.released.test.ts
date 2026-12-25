/**
 * The status page once a plugin tool is no longer served to staff only: its
 * name is off `STAFF_PLUGIN_TOOLS_ADDED_LATER`, and nothing else changes
 * here. The cases that cover it are then shown like any other, by the public
 * titles they already carry. The list is the one thing that hid them.
 */

import { describe, expect, it, vi } from "vitest";

vi.mock("@/gateway/access/staff-plugin-tools-added-later", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/access/staff-plugin-tools-added-later")>()),
  STAFF_PLUGIN_TOOLS_ADDED_LATER: [],
}));

const { buildStatusModel } = await import("./read-model");
const { PUBLIC_TITLES } = await import("./public-titles");

type Row = Parameters<typeof buildStatusModel>[1][number];
const row = (caseId: string, kind: string, status: string): Row => ({ caseId, kind, status, durationMs: 1200, cleanup: "clean" }) as Row;

const NOW = new Date("2026-10-21T15:00:00Z");
const RUN = {
  id: "11111111-1111-4111-8111-111111111111",
  startedAt: new Date("2026-10-21T09:00:00Z"),
  finishedAt: new Date("2026-10-21T09:12:30Z"),
  gatewaySha: "abcdef0123456789",
  pluginShas: { "gws-mcp": "0123456789abcdef" },
};

describe("the cases of a plugin tool that is no longer on the staff list", () => {
  it("are shown under Drive by their public titles, with their states", () => {
    const model = buildStatusModel(
      RUN,
      [row("A0", "case", "pass"), row("DR14", "case", "pass"), row("DR15", "case", "pass"), row("DR16", "case", "fail"), row("DR17", "case", "skip")],
      [],
      NOW
    );
    const drive = model.surfaces.find((s) => s.key === "drive")!;
    expect(drive.cases.map((c) => [c.id, c.title, c.state]).sort()).toEqual(
      [
        ["DR14", PUBLIC_TITLES.DR14, "working"],
        ["DR15", PUBLIC_TITLES.DR15, "working"],
        ["DR16", PUBLIC_TITLES.DR16, "failing"],
        ["DR17", PUBLIC_TITLES.DR17, "not_run"],
      ].sort()
    );
    expect(drive.state).toBe("failing");
  });
});
