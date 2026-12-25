import type { TestCase } from "../types";
import { resultJson, resultText } from "../result-json";
import { contentFile } from "../content-file";
import { meteringOf } from "../metering";
import { cleanupOk } from "../cleanup";

type Upload = { file?: { id?: string | null; name?: string | null } };

/**
 * DR15 (Drive scenario): `drive_delete_trashed_file` with an `expected_name`
 * that is not the file's name deletes nothing, even when the file is in the
 * Trash. The refusal gives the name the file really has, and a later read
 * from Drive still finds the file, trashed.
 *
 * The file is made by the case, sent as a content reference into the
 * fixture folder under a name carrying the smoke prefix and the run stamp,
 * and trashed here. The wrong name carries the same prefix and stamp, which
 * is what lets the call past the runner's guard and on to the plugin.
 *
 * How the refusal is recorded is written to the evidence and not asserted.
 */
export const dr15DeleteNeedsName: TestCase = {
  id: "DR15",
  title: "a trashed file is not deleted for good under a name that is not its own, and the refusal gives its real name",
  covers: [
    "gws-mcp__drive_upload_file",
    "gws-mcp__drive_trash_file",
    "gws-mcp__drive_delete_trashed_file",
    "gws-mcp__drive_get_file",
  ],
  accounts: ["sender"],
  fixtures: ["folder"],
  timeoutMs: 120_000,
  run: async (ctx) => {
    const name = `[smoke] DR15 ${ctx.stamp}.png`;
    const wrong = `[smoke] DR15 ${ctx.stamp} not this name.png`;
    const receipt = resultJson<Upload>(
      "drive_upload_file",
      await ctx.call(
        "gws-mcp__drive_upload_file",
        {
          file: { type: "content", name, mime_type: "image/png", base64: contentFile().base64 },
          folder_id: ctx.fixture("folder"),
        },
        { as: "sender" }
      )
    );
    const file_id = receipt.file?.id;
    if (typeof file_id !== "string") throw new Error("drive_upload_file answered no file id");
    let trashed = false;
    ctx.defer("trash the uploaded file", async () => {
      if (trashed) return;
      cleanupOk(ctx, "gws-mcp__drive_trash_file", await ctx.call("gws-mcp__drive_trash_file", { file_id }, { as: "sender" }));
    });
    if (receipt.file?.name !== name) throw new Error("Drive stored the file under a name other than the one it was sent with");

    const moved = resultJson<{ trashed?: boolean }>(
      "drive_trash_file",
      await ctx.call("gws-mcp__drive_trash_file", { file_id }, { as: "sender" })
    );
    if (moved.trashed !== true) throw new Error("the trash call did not report the file as trashed");
    trashed = true;

    const refused = await ctx.call("gws-mcp__drive_delete_trashed_file", { file_id, expected_name: wrong }, { as: "sender" });
    const said = resultText(refused);
    const metering = meteringOf("gws-mcp__drive_delete_trashed_file", refused);
    ctx.evidence(
      `the delete under a wrong name: isError ${refused.isError === true}, says the name does not match ${said.includes("expected_name does not match")}, ` +
        `gives the real name ${said.includes(JSON.stringify(name))}, recorded as ${metering.status}, metered ${metering.meter}`
    );
    if (refused.isError !== true) throw new Error("the delete under a wrong expected_name was not refused");
    if (!said.includes("expected_name does not match")) throw new Error("the refusal does not say expected_name does not match");
    if (!said.includes(JSON.stringify(name))) throw new Error("the refusal does not give the name the file really has");
    if (!said.includes("Nothing was deleted")) throw new Error("the refusal does not say nothing was deleted");

    // FROM A SECOND CALL, not from the refusal's own words.
    const after = resultJson<{ id?: string; trashed?: boolean }>(
      "drive_get_file",
      await ctx.call("gws-mcp__drive_get_file", { file_id }, { as: "sender" })
    );
    if (after.id !== file_id) throw new Error("a later read does not return the file the delete was refused for");
    if (after.trashed !== true) throw new Error("the file no longer reads back as trashed after the refused delete");
    ctx.evidence("Drive still holds the file in the Trash after the refused delete");
  },
};
