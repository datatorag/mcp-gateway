import type { TestCase } from "../types";
import { firstArray, resultJson, resultText } from "../result-json";
import { cleanupAll, cleanupOk } from "../cleanup";

type Label = {
  id?: string;
  name?: string;
  labelListVisibility?: string;
  messageListVisibility?: string;
  color?: { textColor?: string; backgroundColor?: string };
  existed?: boolean;
  settings_applied?: boolean;
};

/**
 * GM22 (Gmail scenario, Gmail parity): a label is created with a color and
 * visibility, its color is changed, a second create of the same name returns
 * it unchanged and says nothing was applied, and a color off Gmail's palette
 * is refused before anything is created. Each state is read back from Gmail
 * itself (`users.labels.get`), not from the tool's own answer.
 *
 * The label is this case's own, named with the run stamp, and removed at the
 * end; the cleanup is registered before the create and deletes by name, so a
 * create that answered without an id is still cleaned up.
 */
export const gm22GmailLabelColor: TestCase = {
  id: "GM22",
  title: "a label takes a color and visibility, changes color, and an existing one is left as it is",
  covers: [
    "gws-mcp__gmail_create_label",
    "gws-mcp__gmail_update_label",
    "gws-mcp__gmail_list_labels",
    "gws-mcp__gmail_delete_label",
    "gws-mcp__gws_run",
  ],
  accounts: ["sender"],
  run: async (ctx) => {
    const name = `smoke-color-${ctx.stamp}`.slice(0, 40);
    const offName = `smoke-off-${ctx.stamp}`.slice(0, 40);

    const listing = async (): Promise<Label[]> =>
      (firstArray(resultJson("gmail_list_labels", await ctx.call("gws-mcp__gmail_list_labels", {}, { as: "sender" }))) ?? []) as Label[];

    ctx.defer("remove the label this step made, by name", async () => {
      await cleanupAll(await listing(), async (row) => {
        if (row.id && (row.name === name || row.name === offName)) {
          cleanupOk(ctx, "gws-mcp__gmail_delete_label", await ctx.call("gws-mcp__gmail_delete_label", { label_id: row.id }, { as: "sender" }));
        }
      });
    });

    /** The label as Gmail holds it now. */
    const stored = async (id: string): Promise<Label> =>
      resultJson<Label>(
        "gws_run",
        await ctx.call("gws-mcp__gws_run", { service: "gmail", resource: "users.labels", method: "get", params: { userId: "me", id } }, { as: "sender" })
      );

    const created = resultJson<Label>(
      "gmail_create_label",
      await ctx.call(
        "gws-mcp__gmail_create_label",
        { name, background_color: "#4a86e8", text_color: "#ffffff", label_list_visibility: "labelShowIfUnread", message_list_visibility: "hide" },
        { as: "sender" }
      )
    );
    if (!created.id) throw new Error("creating a label answered without an id");
    const first = await stored(created.id);
    ctx.evidence(
      `created: settings_applied=${String(created.settings_applied)}, Gmail holds background ${first.color?.backgroundColor}, text ${first.color?.textColor}, list ${first.labelListVisibility}, messages ${first.messageListVisibility}`
    );
    if (created.settings_applied !== true) throw new Error("the create answer does not say its settings were applied");
    if (first.color?.backgroundColor !== "#4a86e8" || first.color?.textColor !== "#ffffff") throw new Error("Gmail does not hold the color the label was created with");
    if (first.labelListVisibility !== "labelShowIfUnread" || first.messageListVisibility !== "hide") {
      throw new Error("Gmail does not hold the visibility the label was created with");
    }

    resultJson<Label>(
      "gmail_update_label",
      await ctx.call("gws-mcp__gmail_update_label", { label_id: created.id, background_color: "#fad165", text_color: "#000000" }, { as: "sender" })
    );
    const recolored = await stored(created.id);
    ctx.evidence(`after the update Gmail holds background ${recolored.color?.backgroundColor}, text ${recolored.color?.textColor}, name kept: ${recolored.name === name}`);
    if (recolored.color?.backgroundColor !== "#fad165" || recolored.color?.textColor !== "#000000") throw new Error("the color did not change");
    if (recolored.name !== name) throw new Error("changing the color changed the name");

    const again = resultJson<Label>(
      "gmail_create_label",
      await ctx.call("gws-mcp__gmail_create_label", { name, background_color: "#16a766", text_color: "#ffffff" }, { as: "sender" })
    );
    const unchanged = await stored(created.id);
    ctx.evidence(
      `second create: existed=${String(again.existed)}, settings_applied=${String(again.settings_applied)}, same id: ${again.id === created.id}, Gmail still holds ${unchanged.color?.backgroundColor}`
    );
    if (again.existed !== true || again.id !== created.id) throw new Error("a second create of the same name did not return the existing label");
    if (again.settings_applied !== false) throw new Error("a second create did not say its settings were not applied");
    if (unchanged.color?.backgroundColor !== "#fad165") throw new Error("a second create changed the existing label's color");

    const off = await ctx.call("gws-mcp__gmail_create_label", { name: offName, background_color: "#123456", text_color: "#ffffff" }, { as: "sender" });
    const why = resultText(off);
    const leftOut = !(await listing()).some((row) => row.name === offName);
    ctx.evidence(`off-palette: isError=${off.isError === true}, names the palette: ${why.includes("#4a86e8")}, no label made: ${leftOut}`);
    if (!off.isError) throw new Error("a color off Gmail's palette was accepted");
    if (!why.includes("#4a86e8")) throw new Error("the refusal does not list Gmail's palette");
    if (!leftOut) throw new Error("a refused color still created a label");
  },
};
