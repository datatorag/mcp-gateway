import { describe, expect, it, vi } from "vitest";
import { makeContextParts } from "./execute";
import { parseFixtureMap } from "./fixtures";

/**
 * `ctx.trashOwnMessage`, the one cleanup that reaches a mailbox. It throws
 * when the message could not be trashed, with Gmail's words, so the runner
 * marks the run leaked; a message already gone or already in Trash is a
 * success that says which. Before, it returned false and every caller had
 * to remember to write a RESIDUE line, which left the run reported clean.
 */

const fixtures = parseFixtureMap(
  JSON.stringify({ accounts: { sender: "sender@example.test", reader: "reader@example.test" } })
);
const RUN = "run01234";
const answer = (text: string, isError = false) => ({ content: [{ type: "text", text }], isError });
const message = (labelIds: string[]) =>
  answer(JSON.stringify({ id: "m1", labelIds, payload: { headers: [{ name: "Subject", value: `[smoke] D10 ${RUN}-D10` }] } }));

type Tools = {
  read?: ReturnType<typeof answer>;
  trash?: ReturnType<typeof answer>;
  search?: ReturnType<typeof answer>;
};

function partsWith(tools: Tools) {
  const callTool = vi.fn(async (name: string) => {
    if (name === "gws-mcp__gmail_read") return tools.read ?? message(["INBOX"]);
    if (name === "gws-mcp__gws_run") return tools.trash ?? answer(JSON.stringify({ id: "m1", labelIds: ["TRASH"] }));
    if (name === "gws-mcp__gmail_search") return tools.search ?? answer("No messages found.");
    throw new Error(`unexpected ${name}`);
  });
  const parts = makeContextParts({ client: { listTools: vi.fn(), callTool, close: vi.fn() }, runStamp: RUN, fixtures, called: [] });
  const trashCalls = () => callTool.mock.calls.filter(([name]) => name === "gws-mcp__gws_run").length;
  return { parts, trashCalls };
}

describe("trashOwnMessage", () => {
  it("answers trashed when the trash worked and the message is no longer found", async () => {
    const { parts, trashCalls } = partsWith({});
    await expect(parts.trashOwnMessage("m1", { as: "reader" })).resolves.toBe("trashed");
    expect(trashCalls()).toBe(1);
  });

  it("throws with Gmail's words when the trash is refused", async () => {
    const { parts } = partsWith({ trash: answer('Error: API error: {"error":{"code":403,"message":"Insufficient Permission"}}', true) });
    await expect(parts.trashOwnMessage("m1", { as: "reader" })).rejects.toThrow(
      /trashOwnMessage: Gmail refused the trash: Error: API error: .*Insufficient Permission/
    );
  });

  it("throws when the message is still found after the trash answered success", async () => {
    const { parts } = partsWith({ search: answer(JSON.stringify({ messages: [{ id: "m1" }] })) });
    await expect(parts.trashOwnMessage("m1", { as: "reader" })).rejects.toThrow(/still found/);
  });

  it("throws with the words when the search that confirms the trash fails", async () => {
    const { parts } = partsWith({ search: answer("Error: search failed upstream", true) });
    await expect(parts.trashOwnMessage("m1", { as: "reader" })).rejects.toThrow(/could not search to confirm the trash: Error: search failed upstream/);
  });

  it("answers already_in_trash, and trashes nothing, for a message already in Trash", async () => {
    const { parts, trashCalls } = partsWith({ read: message(["TRASH"]) });
    await expect(parts.trashOwnMessage("m1", { as: "reader" })).resolves.toBe("already_in_trash");
    expect(trashCalls()).toBe(0);
  });

  it("answers already_gone, and trashes nothing, when Gmail has no message by that id", async () => {
    const { parts, trashCalls } = partsWith({
      read: answer(
        "Gmail has no message with the id m1 in reader@example.test. It may have been deleted for good. (Google: 404 notFound, API error: {})",
        true
      ),
    });
    await expect(parts.trashOwnMessage("m1", { as: "reader" })).resolves.toBe("already_gone");
    expect(trashCalls()).toBe(0);
  });

  it("does not read another id's miss, or a generic read error, as already gone", async () => {
    for (const words of [
      "Gmail has no message with the id m2 in reader@example.test. (Google: 404 notFound, API error: {})",
      'Error: API error: {"error":{"code":500,"message":"Internal error"}}',
      "Error: not found",
    ]) {
      const { parts, trashCalls } = partsWith({ read: answer(words, true) });
      await expect(parts.trashOwnMessage("m1", { as: "reader" }), words).rejects.toThrow();
      expect(trashCalls()).toBe(0);
    }
  });

  it("still refuses a message whose subject does not carry this run's stamp", async () => {
    const { parts, trashCalls } = partsWith({
      read: answer(JSON.stringify({ id: "m1", labelIds: ["INBOX"], payload: { headers: [{ name: "Subject", value: "someone else's mail" }] } })),
    });
    await expect(parts.trashOwnMessage("m1", { as: "reader" })).rejects.toThrow(/does not carry this run's stamp/);
    expect(trashCalls()).toBe(0);
  });
});
