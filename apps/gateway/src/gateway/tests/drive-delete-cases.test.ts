import { describe, expect, it, vi } from "vitest";
import { runOneCase, type ContextParts } from "./runner";
import { d4DocsRoundTrip } from "./cases/d4-docs-roundtrip";
import { d6SlidesRoundTrip } from "./cases/d6-slides-roundtrip";
import type { TestCase, ToolResult } from "./types";

/**
 * D4 and D6 delete what they created and ask Drive what became of it.
 * `docs_delete` and `slides_delete` move the file to the Trash, so the two
 * cases pass when Drive reports it trashed and fail when Drive no longer
 * holds it at all. Driven through the runner with each tool's answer
 * supplied, so nothing here reaches Google.
 */

const text = (words: string, isError = false): ToolResult => ({ content: [{ type: "text", text: words }], isError });
const json = (body: unknown) => text(JSON.stringify(body));

const TRASHED = json({ id: "fake-file-id", trashed: true });
const GONE = text(
  "Google Drive has no file or folder with the id fake-file-id in this Google account. It may have been deleted for good. (Google: 404 notFound, API error: {})",
  true
);

type Answer = ToolResult | ((args: Record<string, unknown>) => ToolResult);

function run(testCase: TestCase, answers: Record<string, Answer>) {
  const makeParts = (): ContextParts => ({
    call: vi.fn(async (tool: string, args: Record<string, unknown>) => {
      const answer = answers[tool];
      if (!answer) throw new Error(`unexpected call ${tool}`);
      return typeof answer === "function" ? answer(args) : answer;
    }),
    rpc: vi.fn(),
    http: vi.fn(),
    fixture: vi.fn().mockReturnValue("fixture-id"),
    address: vi.fn().mockReturnValue("role@example.test"),
    trashOwnMessage: vi.fn().mockResolvedValue("trashed"),
    from: vi.fn().mockReturnValue({}),
    share: vi.fn(),
    gateway: { registrySurface: vi.fn(), classify: vi.fn(), nonAdminView: vi.fn() },
  });
  return runOneCase(testCase, { runId: "run-0123456789", makeParts });
}

/** D4 with Drive answering `afterDelete` about the doc once it is deleted. */
function runD4(afterDelete: ToolResult) {
  let written = "";
  return run(d4DocsRoundTrip, {
    "gws-mcp__docs_create": json({ documentId: "fake-file-id" }),
    "gws-mcp__docs_write": (args) => {
      written = String(args.text);
      return json({});
    },
    "gws-mcp__docs_get": () => json({ text: written }),
    "gws-mcp__docs_delete": text("Document moved to the Trash."),
    "gws-mcp__gws_run": afterDelete,
  });
}

/** D6 with Drive answering `afterDelete` about the deck once it is deleted. */
function runD6(afterDelete: ToolResult) {
  let inserted = "";
  return run(d6SlidesRoundTrip, {
    "gws-mcp__slides_create": json({ presentationId: "fake-file-id", slides: [{ placeholder_map: { TITLE: "fake-title-shape" } }] }),
    "gws-mcp__slides_batch_update": (args) => {
      inserted = String((args.requests as { insertText: { text: string } }[])[0].insertText.text);
      return json({});
    },
    "gws-mcp__slides_get": () => json({ slides: [{ elements: [{ text: inserted }] }] }),
    "gws-mcp__slides_delete": text("Presentation moved to the Trash."),
    "gws-mcp__gws_run": afterDelete,
  });
}

describe.each([
  ["D4", runD4, "doc"],
  ["D6", runD6, "deck"],
] as const)("%s after its delete", (_id, runCase, noun) => {
  it("passes when Drive reports the file trashed, and says where it is", async () => {
    const out = await runCase(TRASHED);
    expect(out.evidence.filter((line) => /failed|threw/i.test(line))).toEqual([]);
    expect(out).toMatchObject({ status: "pass", cleanup: "clean" });
    expect(out.evidence).toContainEqual(`Drive holds the ${noun} in the Trash, which empties itself after 30 days`);
  });

  it("fails when Drive no longer holds the file, which is a delete for good", async () => {
    const out = await runCase(GONE);
    expect(out.status).toBe("fail");
    expect(out.evidence.join("\n")).toMatch(new RegExp(`deleted the ${noun} for good, where its description says it moves it to the Trash`));
  });
});
