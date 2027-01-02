import { describe, expect, it } from "vitest";
import { shown, viewOf } from "./held-call-view";

const lines = (tool: string, args: Record<string, unknown>) =>
  Object.fromEntries(viewOf({ tool, account: null, client: null, args }, []).lines.map((l) => [l.label, l.value]));

describe("what the approval page shows of a call", () => {
  it("shows a long text that happens to be called content", () => {
    const words = "send this to everybody ".repeat(20);
    expect(lines("gws-mcp__gws_run", { json_body: { content: words } })["Json body"]).toContain(words);
  });

  it("shows a file whose bytes are in the call by its name and size", () => {
    const value = lines("gws-mcp__gmail_send", { attachments: [{ type: "content", name: "plan.pdf", base64: "A".repeat(4000) }] }).Attachments;
    expect(value).toContain("plan.pdf");
    expect(value).toContain("[4,000 characters, encoded]");
    expect(value).not.toContain("AAAA");
  });

  it("says what it cuts, and names what draws nothing", () => {
    expect(shown("x".repeat(20_005))).toContain("[5 more characters are not shown]");
    expect(shown("a\u202eb\u3164c")).toBe("a[hidden character]b[hidden character]c");
    expect(shown("\u{1f469}\u200d\u{1f4bb}")).toBe("\u{1f469}\u200d\u{1f4bb}");
  });
});
