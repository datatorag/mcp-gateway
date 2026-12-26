/**
 * The status page and a plugin tool that is everyone's: the delete for good
 * of a trashed Drive item. Its name is not on
 * `STAFF_PLUGIN_TOOLS_ADDED_LATER`, which is empty, and the restricted plugin
 * tool table does not hold it. So the cases that cover it are shown like any
 * other, by their public titles, and the tool is in the Drive list.
 *
 * Nothing here is a stand-in: the list and the table are the real ones. What
 * the page hides of a tool that is on the list is in `read-model.test.ts`.
 */

import { describe, expect, it } from "vitest";
import { CASES } from "@/gateway/tests/cases";
import { RESTRICTED_PLUGIN_TOOL_NAMES } from "@/gateway/access/restricted-tools";
import { STAFF_PLUGIN_TOOLS_ADDED_LATER } from "@/gateway/access/staff-plugin-tools-added-later";
import { buildStatusModel } from "./read-model";
import { PUBLIC_TITLES } from "./public-titles";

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

const DELETE = "gws-mcp__drive_delete_trashed_file";
const DELETE_CASES = ["DR14", "DR15", "DR16", "DR17"];
const drive = (model: ReturnType<typeof buildStatusModel>) => model.surfaces.find((s) => s.key === "drive")!;

describe("the cases that cover the delete for good of a trashed Drive item", () => {
  it("cover a tool that is not on the staff list and not in the restricted plugin tool table, and are the four with a public title each", () => {
    expect(STAFF_PLUGIN_TOOLS_ADDED_LATER).toEqual([]);
    expect(RESTRICTED_PLUGIN_TOOL_NAMES).not.toContain(DELETE);
    expect(
      CASES.filter((c) => c.covers.includes(DELETE))
        .map((c) => c.id)
        .sort()
    ).toEqual([...DELETE_CASES].sort());
    for (const id of DELETE_CASES) expect(PUBLIC_TITLES[id], id).toBeTruthy();
  });

  it("are shown under Drive by their public titles, with their states", () => {
    const model = buildStatusModel(
      RUN,
      [row("A0", "case", "pass"), row("DR14", "case", "pass"), row("DR15", "case", "pass"), row("DR16", "case", "fail"), row("DR17", "case", "skip")],
      [],
      NOW
    );
    expect(drive(model).cases.map((c) => [c.id, c.title, c.state]).sort()).toEqual(
      [
        ["DR14", PUBLIC_TITLES.DR14, "working"],
        ["DR15", PUBLIC_TITLES.DR15, "working"],
        ["DR16", PUBLIC_TITLES.DR16, "failing"],
        ["DR17", PUBLIC_TITLES.DR17, "not_run"],
      ].sort()
    );
    expect(drive(model).state).toBe("failing");
  });

  it("are counted, and the tool is in the Drive list beside its neighbor", () => {
    const model = buildStatusModel(
      RUN,
      [
        row("A0", "case", "pass"),
        ...DELETE_CASES.map((id) => row(id, "case", "pass")),
        row("contract:gws-mcp__drive_trash_file", "contract", "pass"),
        row(`contract:${DELETE}`, "contract", "pass"),
      ],
      [],
      NOW
    );
    expect(model.counts.cases).toEqual({ working: 5, failing: 0, notRun: 0 });
    expect(model.counts.retired).toBe(0);
    expect(
      drive(model)
        .tools.map((t) => t.name)
        .sort()
    ).toEqual(["drive_delete_trashed_file", "drive_trash_file"]);
  });

  it("color the strip: a day whose only Drive failure is one of them is a failed day", () => {
    const history = [{ startedAt: new Date("2026-10-20T09:00:00Z"), results: [{ caseId: "DR16", kind: "case", status: "fail" }] }];
    const model = buildStatusModel(RUN, [row("A0", "case", "pass"), row("DR4", "case", "pass")], history, NOW);
    expect(drive(model).strip.find((d) => d.day === "2026-10-20")!.state).toBe("fail");
  });
});
