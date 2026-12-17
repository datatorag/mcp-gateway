import type { TestCase } from "../types";
import { cleanupOk } from "../cleanup";
import { resultJson } from "../result-json";
import type { ReadMessage } from "../mail-arrival";

type Draft = { id?: string; message?: { id?: string }; merged?: boolean; kept?: string[]; signature?: string };
type Held = { cc?: string; subject?: string; body?: string; attachments?: Array<{ filename?: string; size?: number }> };

/**
 * GM20 (Gmail scenario, Gmail parity): `gmail_update_draft` with merge keeps
 * what the call does not pass, an empty cc clears the Cc, and without merge
 * the update still replaces the draft whole.
 *
 * The sender writes a draft to the reader with a Cc and a small text file
 * sent in the call. A merge that changes only the subject must keep the Cc,
 * the body, and the file, and say so in kept. A merge with cc "" must drop
 * the Cc and keep the file. An update without merge must leave neither the
 * Cc nor the file, as it always has.
 *
 * NOTHING IS SENT. Every draft of a test run is to the reader, the send
 * guard checks a merge on the stored draft with the call's fields over it,
 * and the draft is deleted in the same run.
 */
export const gm20GmailMergeDraft: TestCase = {
  id: "GM20",
  title: "a draft update can keep the fields it is not given, and still replaces when asked",
  covers: ["gws-mcp__gmail_create_draft", "gws-mcp__gmail_update_draft", "gws-mcp__gmail_read", "gws-mcp__gmail_delete_draft"],
  accounts: ["sender", "reader"],
  crossesFiles: true,
  timeoutMs: 120_000,
  run: async (ctx) => {
    const readText = async (id: string): Promise<ReadMessage> =>
      resultJson<ReadMessage>("gmail_read", await ctx.call("gws-mcp__gmail_read", { message_id: id, text_only: true }, { as: "sender" }));
    const reader = ctx.address("reader");
    const subject = `[smoke] GM20 ${ctx.stamp}`;
    const file = Buffer.from(`Kept by a merge, run ${ctx.stamp}.\n`);
    const created = resultJson<Draft>(
      "gmail_create_draft",
      await ctx.call(
        "gws-mcp__gmail_create_draft",
        {
          to: reader,
          cc: reader,
          subject,
          body: `The body a merge keeps. ${ctx.stamp}`,
          attachments: [{ type: "content", name: `gm20-${ctx.stamp}.txt`, mime_type: "text/plain", base64: file.toString("base64") }],
        },
        { as: "sender" }
      )
    );
    const draftId = created.id;
    if (!draftId) throw new Error("gmail_create_draft returned no id, so the draft cannot be deleted");
    ctx.defer("delete the draft", async () => {
      cleanupOk(ctx, "gws-mcp__gmail_delete_draft", await ctx.call("gws-mcp__gmail_delete_draft", { draft_id: draftId }, { as: "sender" }));
    });
    const held = async (answer: Draft) => {
      if (!answer.message?.id) throw new Error("the draft answered no message id to read it back by");
      return (await readText(answer.message.id)) as Held;
    };

    const merged = resultJson<Draft>(
      "gmail_update_draft",
      await ctx.call("gws-mcp__gmail_update_draft", { draft_id: draftId, merge: true, subject: `${subject} v2` }, { as: "sender" })
    );
    const one = await held(merged);
    ctx.evidence(`merge, subject only: merged ${String(merged.merged)}, kept ${JSON.stringify(merged.kept ?? null)}, signature ${String(merged.signature)}, files ${one.attachments?.length ?? 0}`);
    if (merged.merged !== true) throw new Error("the merge's answer does not say merged");
    for (const k of ["to", "cc", "body", "attachments"]) {
      if (!merged.kept?.includes(k)) throw new Error(`the merge's answer does not name ${k} as kept`);
    }
    if (one.subject !== `${subject} v2`) throw new Error("the merge did not change the subject");
    if (!(one.cc ?? "").toLowerCase().includes(reader.toLowerCase())) throw new Error("the merge dropped the Cc");
    if (!(one.body ?? "").includes(ctx.stamp)) throw new Error("the merge dropped the body");
    if (one.attachments?.length !== 1 || one.attachments[0].size !== file.length) throw new Error("the merge did not keep the file at its size");

    const cleared = resultJson<Draft>(
      "gmail_update_draft",
      await ctx.call("gws-mcp__gmail_update_draft", { draft_id: draftId, merge: true, cc: "" }, { as: "sender" })
    );
    const two = await held(cleared);
    ctx.evidence(`merge, cc "": Cc left ${two.cc ? "yes" : "no"}, files ${two.attachments?.length ?? 0}`);
    if (two.cc) throw new Error('cc "" did not clear the Cc');
    if (two.attachments?.length !== 1) throw new Error("clearing the Cc dropped the file");

    const replaced = resultJson<Draft>(
      "gmail_update_draft",
      await ctx.call("gws-mcp__gmail_update_draft", { draft_id: draftId, to: reader, subject, body: "Replaced whole." }, { as: "sender" })
    );
    const three = await held(replaced);
    ctx.evidence(`update without merge: merged key ${"merged" in replaced}, Cc ${three.cc ? "yes" : "no"}, files ${three.attachments?.length ?? 0}`);
    if ("merged" in replaced) throw new Error("an update without merge answered as a merge");
    if ((three.attachments?.length ?? 0) !== 0) throw new Error("an update without merge kept the file, so it no longer replaces");
  },
};
