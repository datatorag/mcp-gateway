import type { TestCase } from "../types";
import { resultJson, resultText } from "../result-json";
import { pdfFile } from "../content-file";
import { meteringOf } from "../metering";

type Upload = { file?: { id?: string | null } };

/**
 * DR9 (Drive scenario, GWS visible omissions): drive_read_file on a PDF is a
 * tool error that names file_download_link, the route that works, and the
 * call does not count against the plan.
 *
 * HOW THE METERING IS READ. The runner cannot see the usage table or the
 * analytics event a call writes. The gateway passes the plugin's error meta
 * through to the client untouched, so `meteringOf` reads it with the
 * gateway's own classifier, the functions the dispatch calls on the same
 * result: a plugin that reported this as the caller's own refusal would be
 * metered there, and here.
 *
 * THE PDF IS MADE BY THE CASE, EACH RUN (`pdfFile` in `content-file.ts`),
 * sent as a content reference into the fixture folder under a name carrying
 * the run stamp, and trashed at the end.
 */
export const dr9PdfUnreadable: TestCase = {
  id: "DR9",
  title: "reading a PDF is an error that names the download route, and it is not counted",
  covers: ["gws-mcp__drive_upload_file", "gws-mcp__drive_read_file", "gws-mcp__drive_trash_file"],
  accounts: ["sender"],
  fixtures: ["folder"],
  timeoutMs: 120_000,
  run: async (ctx) => {
    const receipt = resultJson<Upload>(
      "drive_upload_file",
      await ctx.call(
        "gws-mcp__drive_upload_file",
        {
          file: { type: "content", name: `dr9-${ctx.stamp}.pdf`, mime_type: "application/pdf", base64: pdfFile().base64 },
          folder_id: ctx.fixture("folder"),
        },
        { as: "sender" }
      )
    );
    const file_id = receipt.file?.id;
    if (typeof file_id !== "string") throw new Error("drive_upload_file answered no file id for the PDF");
    ctx.defer("trash the PDF", async () => {
      const res = await ctx.call("gws-mcp__drive_trash_file", { file_id }, { as: "sender" });
      if (res.isError) ctx.evidence("RESIDUE: the PDF could not be trashed");
    });

    const read = await ctx.call("gws-mcp__drive_read_file", { file_id }, { as: "sender" });
    const said = resultText(read);
    const metering = meteringOf("gws-mcp__drive_read_file", read);
    ctx.evidence(
      `drive_read_file on the PDF: isError ${read.isError === true}, names file_download_link ${said.includes("file_download_link")}, ` +
        `recorded as ${metering.status}, metered ${metering.meter}, reason ${metering.failureReason}`
    );
    if (read.isError !== true) throw new Error("drive_read_file answered a PDF as a success");
    if (!said.includes("file_download_link")) throw new Error("the error does not name file_download_link, the route that works");
    if (!said.includes('"type":"drive_file"')) throw new Error("the error does not give the drive_file reference to download it with");
    if (metering.meter !== false || metering.status !== "server_error") {
      throw new Error(`a file drive_read_file does not read is recorded as ${metering.status}, metered ${metering.meter}`);
    }
    if (metering.failureReason !== "unsupported_type") {
      throw new Error(`the failure reason is ${metering.failureReason}, not unsupported_type`);
    }
  },
};
