import { describe, expect, it } from "vitest";
import { handleGmail, THREAD_BODY_BUDGET_CHARS } from "./gmail.js";
import { fakeClient, payload } from "./fake-client.test-helper.js";

/* gmail_read's `format` and gmail_read_thread's `body_format`: the decoded
 * HTML part, and text that keeps link targets, under the caps the text view
 * already has. `text_only` and the default answer what they answered before
 * (pinned in gmail-old-shapes.test.ts). Fixtures are messages.get and
 * threads.get format full, as Gmail sends them. */

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64url");
const PLAIN = "Hi,\r\nSee the plan: https://example.test/plan\r\n";
const HTML = '<div dir="ltr">Hi,<br>See <a href="https://example.test/plan?a=1&amp;b=2">the plan</a>.</div>';

function message(id: string, parts: Array<{ mimeType: string; data: string }>, at = 1765000000000) {
  return {
    id,
    threadId: "t1",
    labelIds: ["INBOX"],
    snippet: "Hi, See the plan",
    internalDate: String(at),
    payload: {
      partId: "",
      mimeType: "multipart/alternative",
      filename: "",
      headers: [
        { name: "From", value: "Sam Lee <sam@example.test>" },
        { name: "To", value: "reader@example.test" },
        { name: "Subject", value: "Plans" },
        { name: "Date", value: "Fri, 4 Dec 2026 17:59:46 -0800" },
      ],
      body: { size: 0 },
      parts: parts.map((p, i) => ({ partId: String(i), mimeType: p.mimeType, filename: "", headers: [], body: { size: p.data.length, data: b64(p.data) } })),
    },
  };
}
const both = message("m1", [
  { mimeType: "text/plain", data: PLAIN },
  { mimeType: "text/html", data: HTML },
]);
const plainOnly = message("m2", [{ mimeType: "text/plain", data: PLAIN }]);

const read = async (args: Record<string, unknown>, msg: unknown = both) => {
  const { client, calls } = fakeClient([{ data: msg }]);
  return { answer: payload(await handleGmail(client, "gmail_read", { message_id: "m1", ...args })), calls };
};

describe('gmail_read format "text"', () => {
  it("is the text_only view", async () => {
    const { answer: viaFormat } = await read({ format: "text" });
    const { answer: viaFlag } = await read({ text_only: true });
    expect(viaFormat).toEqual(viaFlag);
  });
});

describe('gmail_read format "html"', () => {
  it("is the text view plus the decoded HTML part and a note that it is the sender's", async () => {
    const { answer, calls } = await read({ format: "html" });
    expect(calls[0]).toMatchObject({ params: { format: "full" } });
    expect(answer.body).toBe(PLAIN);
    expect(answer.html_body).toBe(HTML);
    expect(answer.html_origin).toMatch(/sender/);
    // The fixture has no Cc header, so cc is left out, as in the text view.
    expect(Object.keys(answer)).toEqual([
      "id", "threadId", "from", "to", "subject", "date", "snippet", "labelIds", "body", "attachments", "html_body", "html_origin",
    ]);
  });

  it("answers html_body null when the message has no HTML part", async () => {
    const { answer } = await read({ format: "html" }, plainOnly);
    expect(answer.html_body).toBeNull();
  });

  it("cuts html_body at max_body_chars with the marker", async () => {
    const { answer } = await read({ format: "html", max_body_chars: 10 });
    expect(answer.html_body).toBe(`${HTML.slice(0, 10)}\n…[truncated ${HTML.length - 10} of ${HTML.length} chars]`);
  });

  it("cuts an HTML part over 512 KB, and says so", async () => {
    const huge = "<p>x</p>".repeat(100_000);
    const { answer } = await read({ format: "html" }, message("m3", [{ mimeType: "text/html", data: huge }]));
    expect(answer.html_body.length).toBeLessThan(huge.length);
    expect(answer.html_body).toMatch(/…\[truncated \d+ of \d+ chars of HTML\]$/);
  });
});

describe('gmail_read format "text_with_links"', () => {
  it("turns the HTML part into text keeping each link's target", async () => {
    const { answer } = await read({ format: "text_with_links" });
    expect(answer.body).toBe("Hi, See the plan (https://example.test/plan?a=1&b=2) .");
    expect("html_body" in answer).toBe(false);
  });

  it("answers the plain part when there is no HTML part", async () => {
    const { answer } = await read({ format: "text_with_links" }, plainOnly);
    expect(answer.body).toBe(PLAIN);
  });

  it("cuts at max_body_chars", async () => {
    const { answer } = await read({ format: "text_with_links", max_body_chars: 5 });
    expect(answer.body).toMatch(/^Hi, S\n…\[truncated/);
  });
});

describe("gmail_read format and text_only together", () => {
  it('refuses format "full" with text_only or max_body_chars, naming both, before any call', async () => {
    for (const args of [{ format: "full", text_only: true }, { format: "full", max_body_chars: 10 }]) {
      const { client, calls } = fakeClient([]);
      await expect(handleGmail(client, "gmail_read", { message_id: "m1", ...args })).rejects.toThrow(/format "full"/);
      expect(calls).toHaveLength(0);
    }
  });

  it('format "full" alone is Gmail\'s JSON, as with no format', async () => {
    const { answer } = await read({ format: "full" });
    expect(answer).toEqual(both);
  });

  it("text_only with a text format is that format", async () => {
    const { answer } = await read({ format: "html", text_only: true });
    expect(answer.html_body).toBe(HTML);
  });
});

describe("gmail_read_thread body_format", () => {
  const thread = (msgs: unknown[]) => [{ data: { id: "t1", messages: msgs } }];
  const readThread = async (args: Record<string, unknown>, msgs: unknown[] = [both]) => {
    const { client } = fakeClient(thread(msgs));
    return payload(await handleGmail(client, "gmail_read_thread", { thread_id: "t1", ...args }));
  };

  it('"text" is the default answer', async () => {
    expect(await readThread({ body_format: "text" })).toEqual(await readThread({}));
  });

  it('"text_with_links" keeps each link\'s target in each body', async () => {
    const answer = await readThread({ body_format: "text_with_links" });
    expect(answer.messages[0].body).toBe("Hi, See the plan (https://example.test/plan?a=1&b=2) .");
    expect("html_body" in answer.messages[0]).toBe(false);
  });

  it('"html" adds html_body to each message and the sender note to the thread', async () => {
    const answer = await readThread({ body_format: "html" }, [both, plainOnly]);
    expect(answer.messages[0].html_body).toBe(HTML);
    expect(answer.messages[1].html_body).toBeNull();
    expect(answer.html_origin).toMatch(/sender/);
  });

  it('"html" counts the HTML against the 200,000 character budget, and names what it left out', async () => {
    // The newest message's text and HTML together are just over the budget.
    const big = "<p>" + "y".repeat(THREAD_BODY_BUDGET_CHARS - 10) + "</p>";
    const older = message("old", [{ mimeType: "text/plain", data: "old body" }, { mimeType: "text/html", data: "<p>old</p>" }], 1);
    const newer = message("new", [{ mimeType: "text/plain", data: "short" }, { mimeType: "text/html", data: big }], 2);
    const answer = await readThread({ body_format: "html" }, [older, newer]);
    expect(answer.messages[0]).toMatchObject({ id: "old", body: null, html_body: null, body_left_out: true });
    expect(answer.messages[1].body).toBe("short");
    expect(answer.left_out.message_ids).toEqual(["old"]);
    expect(answer.left_out.read_with).toContain("html");
  });

  it("body_format does nothing at depth headers", async () => {
    const answer = await readThread({ depth: "headers", body_format: "html" });
    expect("html_body" in answer.messages[0]).toBe(false);
    expect("html_origin" in answer).toBe(false);
  });
});
