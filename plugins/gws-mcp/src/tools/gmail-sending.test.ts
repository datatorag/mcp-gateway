import { describe, expect, it } from "vitest";
import { fakeClient, payload } from "./fake-client.test-helper.js";
import { handleGmail, gmailTools } from "./gmail.js";
import { validateArgs } from "./validate.js";

/* Gmail parity, sending and drafts. Every behaviour here is new and opt-in:
 * cc and bcc on gmail_reply and gmail_forward, recipient overrides on a
 * reply (and expected_to over everyone the reply reaches), several forward
 * recipients, thread_id on gmail_send, reply drafts, and gmail_update_draft
 * with merge. The calls made the old way are pinned against main's output in
 * gmail-send-old-shapes.test.ts. Fixtures are Gmail API shapes. */

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64url");
const NO_SIG = { data: { sendAs: [{ sendAsEmail: "me@example.test", isDefault: true, signature: "" }] } };
const OWN = { data: { sendAs: [{ sendAsEmail: "me@example.test", isDefault: true }] } };
const SENT = { data: { id: "s1", threadId: "t1", labelIds: ["SENT"] } };

function original(headers: Record<string, string>, opts: { labelIds?: string[]; parts?: unknown[] } = {}) {
  return {
    data: {
      id: "m1",
      threadId: "t1",
      labelIds: opts.labelIds ?? ["INBOX"],
      snippet: "Can we meet?",
      payload: {
        partId: "",
        mimeType: "multipart/mixed",
        filename: "",
        headers: Object.entries({
          From: "Sam Lee <sam@example.test>",
          To: "me@example.test",
          Subject: "Plans",
          Date: "Fri, 4 Dec 2026 17:59:46 -0800",
          "Message-ID": "<orig@example.test>",
          ...headers,
        }).map(([name, value]) => ({ name, value })),
        body: { size: 0 },
        parts: opts.parts ?? [{ partId: "0", mimeType: "text/plain", filename: "", headers: [], body: { size: 12, data: b64("Can we meet?") } }],
      },
    },
  };
}

const mimeOf = (call: Record<string, unknown>) => {
  const body = call.jsonBody as { raw?: string; message?: { raw: string } };
  return Buffer.from(body.raw ?? body.message!.raw, "base64url").toString("utf-8");
};
const headerOf = (mime: string, name: string) =>
  mime.split("\r\n\r\n")[0].split("\r\n").find((l) => l.toLowerCase().startsWith(`${name.toLowerCase()}:`));
const last = (calls: Array<Record<string, unknown>>) => calls[calls.length - 1];

async function reply(args: Record<string, unknown>, headers: Record<string, string> = {}, extraPlan: unknown[] = []) {
  const plan = [NO_SIG, original(headers), ...extraPlan, SENT] as Parameters<typeof fakeClient>[0];
  const { client, calls } = fakeClient(plan);
  const result = payload(await handleGmail(client, "gmail_reply", { message_id: "m1", body: "Yes.", ...args }));
  const mime = mimeOf(last(calls));
  return { result, mime, calls };
}

describe("gmail_reply: to, cc, and bcc", () => {
  it("to replaces the worked-out To, keeping a display name, and the answer names it overridden", async () => {
    const r = await reply({ to: "Dana Wu <dana@example.test>" });
    expect(headerOf(r.mime, "To")).toBe("To: Dana Wu <dana@example.test>");
    expect(r.mime).not.toMatch(/sam@example\.test>?\r\n/);
    expect(r.result).toMatchObject({ to: "Dana Wu <dana@example.test>", overridden: ["to"] });
    expect(r.result.reply_to_used).toBeUndefined();
  });

  it("cc adds a Cc to a plain reply; the To is still the sender", async () => {
    const r = await reply({ cc: "pat@example.test, Lee <lee@example.test>" });
    expect(headerOf(r.mime, "To")).toBe("To: sam@example.test");
    expect(headerOf(r.mime, "Cc")).toBe("Cc: pat@example.test, Lee <lee@example.test>");
    expect(r.result).toMatchObject({ to: "sam@example.test", cc: "pat@example.test, Lee <lee@example.test>", overridden: ["cc"] });
  });

  it("cc replaces the original's Cc under reply_all, and an empty cc leaves none", async () => {
    const replaced = await reply({ reply_all: true, cc: "pat@example.test" }, { Cc: "old@example.test" }, [OWN]);
    expect(headerOf(replaced.mime, "Cc")).toBe("Cc: pat@example.test");
    expect(replaced.mime).not.toContain("old@example.test\r\n");
    const cleared = await reply({ reply_all: true, cc: "" }, { Cc: "old@example.test" }, [OWN]);
    expect(headerOf(cleared.mime, "Cc")).toBeUndefined();
    expect(cleared.result.cc).toBeUndefined();
  });

  it("bcc is added as a Bcc header and reported, and is not an override", async () => {
    const r = await reply({ bcc: "hidden@example.test" });
    expect(headerOf(r.mime, "Bcc")).toBe("Bcc: hidden@example.test");
    expect(r.result).toMatchObject({ to: "sam@example.test", bcc: "hidden@example.test" });
    expect(r.result.overridden).toBeUndefined();
  });

  it("the threading and quoting are unchanged by overrides", async () => {
    const r = await reply({ to: "dana@example.test", cc: "pat@example.test", bcc: "hidden@example.test" });
    expect(headerOf(r.mime, "Subject")).toBe("Subject: Re: Plans");
    expect(headerOf(r.mime, "In-Reply-To")).toBe("In-Reply-To: <orig@example.test>");
    expect(r.mime).toContain("> Can we meet?");
    expect((last(r.calls).jsonBody as { threadId?: string }).threadId).toBe("t1");
  });

  it("reply_all with a given To: the original's Cc, less the account and the given To", async () => {
    const r = await reply({ reply_all: true, to: "dana@example.test" }, { Cc: "me@example.test, dana@example.test, pat@example.test" }, [OWN]);
    expect(headerOf(r.mime, "To")).toBe("To: dana@example.test");
    expect(headerOf(r.mime, "Cc")).toBe("Cc: pat@example.test");
  });

  it("an empty to is refused before any call", async () => {
    const { client, calls } = fakeClient([]);
    await expect(handleGmail(client, "gmail_reply", { message_id: "m1", body: "x", to: "" })).rejects.toThrow(/to/);
    expect(calls).toHaveLength(0);
  });

  it.each([
    ["an entry that is not an address", "dana@example.test, not an address"],
    ["a group's leftovers", '"Doe, Jane" <j@example.test>, <>'],
  ])("%s in cc is refused before any call", async (_, cc) => {
    const { client, calls } = fakeClient([]);
    await expect(handleGmail(client, "gmail_reply", { message_id: "m1", body: "x", cc })).rejects.toThrow(/cc holds an entry/);
    expect(calls).toHaveLength(0);
  });

  it("a line break in bcc is refused before any call", async () => {
    const { client, calls } = fakeClient([]);
    await expect(handleGmail(client, "gmail_reply", { message_id: "m1", body: "x", bcc: "a@example.test\r\nX: y" })).rejects.toThrow(/line break/);
    expect(calls).toHaveLength(0);
  });
});

describe("gmail_reply: expected_to counts everyone the reply reaches", () => {
  it("passes when it names To, Cc, and Bcc exactly", async () => {
    const r = await reply({ to: "dana@example.test", cc: "pat@example.test", bcc: "hidden@example.test", expected_to: "hidden@example.test, DANA@example.test, pat@example.test" });
    expect(r.result.to).toBe("dana@example.test");
  });

  it("refuses, sending nothing, when a Bcc is not named", async () => {
    const { client, calls } = fakeClient([NO_SIG, original({})]);
    await expect(
      handleGmail(client, "gmail_reply", { message_id: "m1", body: "x", bcc: "hidden@example.test", expected_to: "sam@example.test" })
    ).rejects.toThrow(/Bcc: hidden@example.test.*Not expected: hidden@example.test.*to, cc, and bcc given/);
    expect(calls.some((c) => c.method === "send")).toBe(false);
  });

  it("refuses when a named address is not reached because to replaced it", async () => {
    const { client } = fakeClient([NO_SIG, original({})]);
    await expect(
      handleGmail(client, "gmail_reply", { message_id: "m1", body: "x", to: "dana@example.test", expected_to: "sam@example.test, dana@example.test" })
    ).rejects.toThrow(/Named but not addressed: sam@example.test/);
  });

  it("without overrides the refusal keeps its old words", async () => {
    const { client } = fakeClient([NO_SIG, original({ "Reply-To": "desk@example.test" })]);
    await expect(handleGmail(client, "gmail_reply", { message_id: "m1", body: "x", expected_to: "sam@example.test" })).rejects.toThrow(
      /The recipients come from the original message's Reply-To, From, To and Cc\./
    );
  });
});

describe("gmail_forward: several recipients, cc, and bcc", () => {
  async function forward(args: Record<string, unknown>) {
    const { client, calls } = fakeClient([NO_SIG, original({}), { data: { id: "f1", threadId: "f1", labelIds: ["SENT"] } }]);
    const result = payload(await handleGmail(client, "gmail_forward", { message_id: "m1", ...args }));
    return { result, mime: mimeOf(last(calls)) };
  }

  it("to with several addresses goes out as one To, and the forwarded block shows it", async () => {
    const r = await forward({ to: "x@example.test, Yu <y@example.test>" });
    expect(headerOf(r.mime, "To")).toBe("To: x@example.test, Yu <y@example.test>");
    expect(r.mime).toContain("To: x@example.test, Yu <y@example.test>\n");
    expect(r.result.to).toBe("x@example.test, Yu <y@example.test>");
  });

  it("cc and bcc go out as headers and are reported", async () => {
    const r = await forward({ to: "x@example.test", cc: "c@example.test", bcc: "b@example.test" });
    expect(headerOf(r.mime, "Cc")).toBe("Cc: c@example.test");
    expect(headerOf(r.mime, "Bcc")).toBe("Bcc: b@example.test");
    expect(r.result).toMatchObject({ to: "x@example.test", cc: "c@example.test", bcc: "b@example.test" });
  });

  it("a line break in cc is refused before any call", async () => {
    const { client, calls } = fakeClient([]);
    await expect(handleGmail(client, "gmail_forward", { message_id: "m1", to: "x@example.test", cc: "c@example.test\nBcc: z@example.test" })).rejects.toThrow(
      /line break/
    );
    expect(calls).toHaveLength(0);
  });
});

/** threads.get with format metadata, as Gmail answers it. */
type ThreadMessage = {
  id: string;
  at: string;
  subject: string;
  messageId?: string;
  references?: string;
  from?: string;
  to?: string;
  cc?: string;
  snippet?: string;
};

/** Each fixture message's Date header, derived from its id. */
const dateOf = (id: string) => `Mon, 14 Dec 2026 10:00:00 +0000 (${id})`;

/** The threading note's closing sentence, on every send into a thread. */
const RECIPIENTS_DECIDE = /recipients' mail decides how it is grouped for them, and this tool cannot see it/;

/** replied_to for a fixture message: its Gmail id, From, and Date. */
const repliedTo = (m: { id: string; from?: string }) => ({ message_id: m.id, from: m.from, date: dateOf(m.id) });

function thread(messages: ThreadMessage[]) {
  return {
    data: {
      id: "t7",
      historyId: "1",
      messages: messages.map((m) => ({
        id: m.id,
        threadId: "t7",
        labelIds: ["INBOX"],
        internalDate: m.at,
        ...(m.snippet ? { snippet: m.snippet } : {}),
        payload: {
          headers: [
            ...(m.from ? [{ name: "From", value: m.from }] : []),
            ...(m.to ? [{ name: "To", value: m.to }] : []),
            ...(m.cc ? [{ name: "Cc", value: m.cc }] : []),
            { name: "Subject", value: m.subject },
            ...(m.messageId ? [{ name: "Message-ID", value: m.messageId }] : []),
            ...(m.references ? [{ name: "References", value: m.references }] : []),
            { name: "Date", value: dateOf(m.id) },
          ],
        },
      })),
    },
  };
}

const ME = "Me <me@example.test>";

/** gmail_send with thread_id against one thread; the request it sent and its answer. */
async function sendIntoThread(t: ReturnType<typeof thread>, args: Record<string, unknown>) {
  const { client, calls } = fakeClient([NO_SIG, t, SENT]);
  const result = payload(await handleGmail(client, "gmail_send", { body: "More.", thread_id: "t7", ...args }));
  const send = last(calls);
  const mime = mimeOf(send);
  return { result, calls, send, mime };
}

describe("gmail_send with thread_id", () => {
  const T = thread([
    { id: "a", at: "1000", subject: "Plans", messageId: "<a@example.test>", from: ME, to: "dana@example.test" },
    { id: "b", at: "3000", subject: "Re: Plans", messageId: "<b@example.test>", references: "<a@example.test>", from: "Dana <dana@example.test>", to: ME },
    { id: "c", at: "2000", subject: "Re: Plans", messageId: "<c@example.test>", from: ME, to: "dana@example.test" },
  ]);

  it("reads the thread's metadata with the headers it needs, as an array", async () => {
    const { calls } = await sendIntoThread(T, { to: "dana@example.test", subject: "Re: Plans" });
    expect(calls[1]).toMatchObject({
      resource: "users.threads",
      method: "get",
      params: { userId: "me", id: "t7", format: "metadata", metadataHeaders: ["From", "To", "Cc", "Subject", "Message-ID", "References", "Date"] },
    });
  });

  it("joins the thread on its newest message, names it in replied_to, and answers false: the recipients' mail decides", async () => {
    const { client, calls } = fakeClient([NO_SIG, T, SENT]);
    const result = payload(await handleGmail(client, "gmail_send", { to: "dana@example.test", subject: "re: plans", body: "More.", thread_id: "t7" }));
    expect(calls[1]).toMatchObject({ resource: "users.threads", method: "get", params: { userId: "me", id: "t7", format: "metadata" } });
    const send = last(calls);
    expect((send.jsonBody as { threadId?: string }).threadId).toBe("t7");
    const mime = mimeOf(send);
    expect(headerOf(mime, "In-Reply-To")).toBe("In-Reply-To: <b@example.test>");
    expect(headerOf(mime, "References")).toBe("References: <a@example.test> <b@example.test>");
    expect(headerOf(mime, "To")).toBe("To: dana@example.test");
    expect(result).toMatchObject({ id: "s1", thread_id: "t7", threaded_for_recipients: false });
    expect(result.threading_note).toMatch(RECIPIENTS_DECIDE);
    expect(result.replied_to).toEqual(repliedTo({ id: "b", from: "Dana <dana@example.test>" }));
  });

  it("a different subject is still sent into the thread, and the note names the subject as well", async () => {
    const { client, calls } = fakeClient([NO_SIG, T, SENT]);
    const result = payload(await handleGmail(client, "gmail_send", { to: "dana@example.test", subject: "Another topic", body: "x", thread_id: "t7" }));
    expect((last(calls).jsonBody as { threadId?: string }).threadId).toBe("t7");
    expect(result).toMatchObject({ thread_id: "t7", threaded_for_recipients: false });
    expect(result.threading_note).toMatch(/subject/);
    expect(result.threading_note).toMatch(RECIPIENTS_DECIDE);
    expect(result.replied_to).toEqual(repliedTo({ id: "b", from: "Dana <dana@example.test>" }));
  });

  it("an empty thread_id is no thread: the old request, the old answer", async () => {
    const { client, calls } = fakeClient([NO_SIG, SENT]);
    const result = payload(await handleGmail(client, "gmail_send", { to: "dana@example.test", subject: "Hi", body: "x", thread_id: "" }));
    expect(calls).toHaveLength(2);
    expect(Object.keys(last(calls).jsonBody as object)).toEqual(["raw"]);
    expect(result.thread_id).toBeUndefined();
    expect(result.replied_to).toBeUndefined();
    expect(result.threaded_for_recipients).toBeUndefined();
  });

  it("a thread_id that is not a Gmail ID is refused before any call", async () => {
    const { client, calls } = fakeClient([]);
    await expect(handleGmail(client, "gmail_send", { to: "d@example.test", subject: "Hi", body: "x", thread_id: "t 7" })).rejects.toThrow(/thread_id/);
    expect(calls).toHaveLength(0);
  });
});

describe("gmail_send with thread_id: the message it threads on", () => {
  // The sender's thread: the original exchange with the reader, then a
  // forward of it that landed in the same thread on the sender's side.
  const ORIGINAL = { id: "o", at: "1000", subject: "Plans", messageId: "<o@example.test>", from: ME, to: "Reader <READER@Example.test>" };
  const ANSWER = {
    id: "r",
    at: "2000",
    subject: "Re: Plans",
    messageId: "<r@example.test>",
    references: "<o@example.test>",
    from: "Reader <reader@example.test>",
    to: ME,
  };
  const FORWARD = {
    id: "f",
    at: "3000",
    subject: "Fwd: Plans",
    messageId: "<f@example.test>",
    references: "<o@example.test> <r@example.test>",
    from: "Reader <reader@example.test>",
    to: ME,
  };

  it("passes over a forward that is the newest message and joins the newest one the recipient received", async () => {
    const { result, send, mime } = await sendIntoThread(thread([ORIGINAL, ANSWER, FORWARD]), { to: "reader@example.test", subject: "Re: Plans" });
    expect((send.jsonBody as { threadId?: string }).threadId).toBe("t7");
    expect(headerOf(mime, "In-Reply-To")).toBe("In-Reply-To: <r@example.test>");
    expect(headerOf(mime, "References")).toBe("References: <o@example.test> <r@example.test>");
    expect(result).toMatchObject({ thread_id: "t7", threaded_for_recipients: false });
    expect(result.threading_note).toMatch(RECIPIENTS_DECIDE);
    expect(result.replied_to).toEqual(repliedTo(ANSWER));
  });

  it("joins the original when it is the only message that is not a forward, matching addresses without case", async () => {
    const { result, mime } = await sendIntoThread(thread([ORIGINAL, FORWARD]), { to: "Reader <reader@EXAMPLE.test>", subject: "Plans" });
    expect(headerOf(mime, "In-Reply-To")).toBe("In-Reply-To: <o@example.test>");
    expect(headerOf(mime, "References")).toBe("References: <o@example.test>");
    expect(result).toMatchObject({ threaded_for_recipients: false });
    expect(result.replied_to).toEqual(repliedTo(ORIGINAL));
  });

  it("reads Fw: in any case, and a body that opens with Gmail's forwarded marker, as a forward", async () => {
    const fw = { ...FORWARD, subject: "FW: Plans" };
    const marked = { ...FORWARD, id: "g", at: "4000", subject: "Plans", messageId: "<g@example.test>", snippet: "---------- Forwarded message --------- From: Me" };
    const { mime, result } = await sendIntoThread(thread([ORIGINAL, ANSWER, fw, marked]), { to: "reader@example.test", subject: "Re: Plans" });
    expect(headerOf(mime, "In-Reply-To")).toBe("In-Reply-To: <r@example.test>");
    expect(result).toMatchObject({ threaded_for_recipients: false });
    expect(result.replied_to).toEqual(repliedTo(ANSWER));
  });

  it("a named recipient who was never on the thread: still sent into it, threaded_for_recipients false, and the note names them", async () => {
    const { result, send } = await sendIntoThread(thread([ORIGINAL, ANSWER]), {
      to: "reader@example.test",
      cc: "newcomer@example.test",
      subject: "Re: Plans",
    });
    expect((send.jsonBody as { threadId?: string }).threadId).toBe("t7");
    expect(result).toMatchObject({ thread_id: "t7", threaded_for_recipients: false });
    expect(result.threading_note).toMatch(/newcomer@example\.test/);
    expect(result.threading_note).toMatch(/never/);
    expect(result.threading_note).toMatch(RECIPIENTS_DECIDE);
    // In-Reply-To still names the newest candidate, so replied_to does too.
    expect(result.replied_to).toEqual(repliedTo(ANSWER));
  });

  it("a bcc recipient counts as a named recipient", async () => {
    const { result } = await sendIntoThread(thread([ORIGINAL, ANSWER]), { to: "reader@example.test", bcc: "hidden@example.test", subject: "Re: Plans" });
    expect(result).toMatchObject({ threaded_for_recipients: false });
    expect(result.threading_note).toMatch(/hidden@example\.test/);
    expect(result.replied_to).toEqual(repliedTo(ANSWER));
  });

  it("a thread holding only forwards: sent into it with no In-Reply-To, threaded_for_recipients false", async () => {
    const onlyForwards = thread([
      { ...FORWARD, id: "f1", at: "1000", messageId: "<f1@example.test>", references: undefined },
      { ...FORWARD, id: "f2", at: "2000", subject: "Fw: Plans", messageId: "<f2@example.test>", references: "<f1@example.test>" },
    ]);
    const { result, send, mime } = await sendIntoThread(onlyForwards, { to: "reader@example.test", subject: "Plans" });
    expect((send.jsonBody as { threadId?: string }).threadId).toBe("t7");
    expect(headerOf(mime, "In-Reply-To")).toBeUndefined();
    expect(headerOf(mime, "References")).toBeUndefined();
    expect(result).toMatchObject({ threaded_for_recipients: false });
    expect(result.threading_note).toMatch(/forward/);
    expect(result.threading_note).toMatch(RECIPIENTS_DECIDE);
    expect(result).not.toHaveProperty("replied_to");
  });

  describe("several recipients", () => {
    const TO_BOTH = { id: "a", at: "1000", subject: "Plans", messageId: "<a@example.test>", from: ME, to: "dana@example.test", cc: "Eli <eli@example.test>" };
    const DANA_ONLY = { id: "b", at: "2000", subject: "Re: Plans", messageId: "<b@example.test>", references: "<a@example.test>", from: "dana@example.test", to: ME };

    it("joins the newest message every recipient received, not the newest message", async () => {
      const { result, mime } = await sendIntoThread(thread([TO_BOTH, DANA_ONLY]), { to: "dana@example.test", cc: "eli@example.test", subject: "Re: Plans" });
      expect(headerOf(mime, "In-Reply-To")).toBe("In-Reply-To: <a@example.test>");
      expect(headerOf(mime, "References")).toBe("References: <a@example.test>");
      expect(result).toMatchObject({ threaded_for_recipients: false });
      expect(result.replied_to).toEqual(repliedTo(TO_BOTH));
    });

    it("when each was on the thread but no one message reached them all: false, and the note says so", async () => {
      const toDana = { ...TO_BOTH, cc: undefined };
      const toEli = { id: "c", at: "3000", subject: "Re: Plans", messageId: "<c@example.test>", references: "<a@example.test>", from: ME, to: "eli@example.test" };
      const { result } = await sendIntoThread(thread([toDana, DANA_ONLY, toEli]), { to: "dana@example.test, eli@example.test", subject: "Re: Plans" });
      expect(result).toMatchObject({ threaded_for_recipients: false });
      expect(result.threading_note).toMatch(/no one message/i);
      expect(result.replied_to).toEqual(repliedTo(toEli));
    });
  });

  describe("a message its sender addressed to themselves", () => {
    // The sender's thread with the reader, in thread order. The reader then
    // wrote to themselves and forwarded the conversation, and the newest
    // reply was the reader's to themselves with the sender in Bcc, which the
    // sender's copy does not show. A message sent to oneself is held twice in
    // that mailbox, the sent copy and the delivered one, and Gmail can group
    // the two in different conversations.
    const READER = "Reader <reader@example.test>";
    const PROD_SHAPE = thread([
      { id: "p1", at: "1000", subject: "Plans", messageId: "<p1@example.test>", from: ME, to: READER },
      { id: "p2", at: "2000", subject: "Re: Plans", messageId: "<p2@example.test>", references: "<p1@example.test>", from: READER, to: ME },
      { id: "p3", at: "3000", subject: "Re: Plans", messageId: "<p3@example.test>", references: "<p1@example.test> <p2@example.test>", from: READER, to: READER, cc: ME },
      { id: "p4", at: "4000", subject: "Fwd: Plans", messageId: "<p4@example.test>", references: "<p1@example.test> <p2@example.test> <p3@example.test>", from: READER, to: ME, cc: READER },
      { id: "p5", at: "5000", subject: "Fwd: Plans", messageId: "<p5@example.test>", references: "<p4@example.test>", from: READER, to: READER },
      { id: "p6", at: "6000", subject: "Re: Plans", messageId: "<p6@example.test>", references: "<p4@example.test> <p5@example.test>", from: READER, to: "reader@EXAMPLE.test" },
    ]);

    it("is passed over like a forward: the reply between two different people is the one threaded on", async () => {
      const { result, send, mime } = await sendIntoThread(PROD_SHAPE, { to: "reader@example.test", subject: "Re: Plans" });
      expect((send.jsonBody as { threadId?: string }).threadId).toBe("t7");
      expect(headerOf(mime, "In-Reply-To")).toBe("In-Reply-To: <p2@example.test>");
      expect(headerOf(mime, "References")).toBe("References: <p1@example.test> <p2@example.test>");
      expect(result).toMatchObject({ thread_id: "t7", threaded_for_recipients: false });
      expect(result.threading_note).toMatch(RECIPIENTS_DECIDE);
      expect(result.replied_to).toEqual(repliedTo({ id: "p2", from: READER }));
    });

    it("a thread where every message that is not a forward was addressed by its sender to themselves: false, with no In-Reply-To, and the note says why", async () => {
      const selfOnly = thread([
        { id: "q1", at: "1000", subject: "Plans", messageId: "<q1@example.test>", from: READER, to: READER, cc: ME },
        { id: "q2", at: "2000", subject: "Fwd: Plans", messageId: "<q2@example.test>", references: "<q1@example.test>", from: READER, to: ME },
        { id: "q3", at: "3000", subject: "Re: Plans", messageId: "<q3@example.test>", references: "<q1@example.test>", from: READER, cc: "READER@example.test" },
      ]);
      const { result, send, mime } = await sendIntoThread(selfOnly, { to: "reader@example.test", subject: "Re: Plans" });
      expect((send.jsonBody as { threadId?: string }).threadId).toBe("t7");
      expect(headerOf(mime, "In-Reply-To")).toBeUndefined();
      expect(headerOf(mime, "References")).toBeUndefined();
      expect(result).toMatchObject({ thread_id: "t7", threaded_for_recipients: false });
      expect(result.threading_note).toMatch(/to themselves/);
      expect(result.threading_note).toMatch(/twice/);
      expect(result).not.toHaveProperty("replied_to");
    });
  });

  it("the chosen message has no Message-ID: false, and the note says so", async () => {
    const { result } = await sendIntoThread(thread([{ ...ANSWER, messageId: undefined }, FORWARD]), { to: "reader@example.test", subject: "Re: Plans" });
    expect(result).toMatchObject({ threaded_for_recipients: false });
    expect(result.threading_note).toMatch(/Message-ID/);
    expect(result).not.toHaveProperty("replied_to");
  });

  it("the subject differs from the chosen message's: false, compared with that message and not the forward", async () => {
    const { result } = await sendIntoThread(thread([ORIGINAL, ANSWER, FORWARD]), { to: "reader@example.test", subject: "Another topic" });
    expect(result).toMatchObject({ threaded_for_recipients: false });
    expect(result.threading_note).toMatch(/subject/);
    expect(result.replied_to).toEqual(repliedTo(ANSWER));
  });
});

describe("gmail_create_draft as a reply draft", () => {
  const DRAFT = { data: { id: "r-9", message: { id: "dm9", threadId: "t1", labelIds: ["DRAFT"] } } };

  it("is addressed, titled, threaded, and quoted as gmail_reply builds a reply", async () => {
    const { client, calls } = fakeClient([NO_SIG, original({ "Reply-To": "desk@example.test" }), DRAFT]);
    const result = payload(await handleGmail(client, "gmail_create_draft", { reply_to_message_id: "m1", body: "Draft reply." }));
    const create = last(calls);
    expect(create).toMatchObject({ resource: "users.drafts", method: "create" });
    expect((create.jsonBody as { message: { threadId?: string } }).message.threadId).toBe("t1");
    const mime = mimeOf(create);
    expect(headerOf(mime, "To")).toBe("To: desk@example.test");
    expect(headerOf(mime, "Subject")).toBe("Subject: Re: Plans");
    expect(headerOf(mime, "In-Reply-To")).toBe("In-Reply-To: <orig@example.test>");
    expect(mime).toContain("Draft reply.");
    expect(mime).toContain("> Can we meet?");
    expect(result).toMatchObject({
      id: "r-9",
      signature: "none_set",
      to: "desk@example.test",
      in_reply_to: "m1",
      reply_to_used: true,
      original_from: "sam@example.test",
    });
    expect(result.gmail_url).toContain("#drafts?compose=dm9");
  });

  it("reply_all and overrides follow gmail_reply's rule", async () => {
    const { client, calls } = fakeClient([NO_SIG, original({ Cc: "pat@example.test" }), OWN, DRAFT]);
    const result = payload(
      await handleGmail(client, "gmail_create_draft", { reply_to_message_id: "m1", reply_all: true, bcc: "hidden@example.test", body: "x" })
    );
    const mime = mimeOf(last(calls));
    expect(headerOf(mime, "To")).toBe("To: sam@example.test");
    expect(headerOf(mime, "Cc")).toBe("Cc: pat@example.test");
    expect(headerOf(mime, "Bcc")).toBe("Bcc: hidden@example.test");
    expect(result).toMatchObject({ to: "sam@example.test", cc: "pat@example.test", bcc: "hidden@example.test" });
  });

  it("a given to replaces the worked-out To", async () => {
    const { client, calls } = fakeClient([NO_SIG, original({}), DRAFT]);
    const result = payload(await handleGmail(client, "gmail_create_draft", { reply_to_message_id: "m1", to: "dana@example.test", body: "x" }));
    expect(headerOf(mimeOf(last(calls)), "To")).toBe("To: dana@example.test");
    expect(result.overridden).toEqual(["to"]);
  });

  it("subject is not taken with reply_to_message_id, and reply_all is not taken without it", async () => {
    const { client, calls } = fakeClient([]);
    await expect(handleGmail(client, "gmail_create_draft", { reply_to_message_id: "m1", subject: "Mine", body: "x" })).rejects.toThrow(/subject/);
    await expect(handleGmail(client, "gmail_create_draft", { to: "d@example.test", subject: "S", body: "x", reply_all: true })).rejects.toThrow(/reply_all/);
    expect(calls).toHaveLength(0);
  });

  it("without reply_to_message_id, to and subject are still required, in the gateway's old words", async () => {
    const { client } = fakeClient([]);
    await expect(handleGmail(client, "gmail_create_draft", { subject: "S", body: "x" })).rejects.toThrow('gmail_create_draft: missing required argument: to. Required: to, subject. Nothing was sent.');
    await expect(handleGmail(client, "gmail_create_draft", { body: "x" })).rejects.toThrow('gmail_create_draft: missing required arguments: to, subject. Required: to, subject. Nothing was sent.');
  });
});

/** drafts.get with format full, as Gmail answers it. */
function storedDraft(opts: { headers?: Record<string, string>; parts?: unknown[] } = {}) {
  const plain = "Stored body.";
  const html = '<div dir="ltr">Stored body.</div><img src="cid:logo.png">';
  return {
    data: {
      id: "r-1",
      message: {
        id: "dm1",
        threadId: "t5",
        labelIds: ["DRAFT"],
        payload: {
          partId: "",
          mimeType: "multipart/mixed",
          filename: "",
          headers: Object.entries({
            To: "Dana Wu <dana@example.test>",
            Cc: "pat@example.test",
            Bcc: "hidden@example.test",
            Subject: "Stored subject",
            "In-Reply-To": "<orig@example.test>",
            References: "<root@example.test> <orig@example.test>",
            ...opts.headers,
          }).map(([name, value]) => ({ name, value })),
          body: { size: 0 },
          parts: opts.parts ?? [
            {
              partId: "0",
              mimeType: "multipart/alternative",
              filename: "",
              headers: [],
              body: { size: 0 },
              parts: [
                { partId: "0.0", mimeType: "text/plain", filename: "", headers: [], body: { size: plain.length, data: b64(plain) } },
                { partId: "0.1", mimeType: "text/html", filename: "", headers: [], body: { size: html.length, data: b64(html) } },
              ],
            },
            {
              partId: "1",
              mimeType: "image/png",
              filename: "logo.png",
              headers: [{ name: "Content-ID", value: "<logo.png>" }],
              body: { size: 4, attachmentId: "ATT-LOGO" },
            },
          ],
        },
      },
    },
  };
}
const UPDATED = { data: { id: "r-1", message: { id: "dm2", threadId: "t5", labelIds: ["DRAFT"] } } };

describe("gmail_update_draft with merge", () => {
  it("keeps every field not given, files included, and reports what it kept", async () => {
    const { client, calls } = fakeClient([storedDraft(), { text: JSON.stringify({ size: 4, data: b64("LOGO") }) }, UPDATED]);
    const result = payload(await handleGmail(client, "gmail_update_draft", { draft_id: "r-1", merge: true, subject: "New subject" }));
    expect(calls[0]).toMatchObject({ resource: "users.drafts", method: "get", params: { userId: "me", id: "r-1", format: "full" } });
    const update = calls.find((c) => c.upload === true)!;
    expect(update).toMatchObject({ resource: "users.drafts", method: "update", params: { userId: "me", id: "r-1" }, metadata: { message: { threadId: "t5" } } });
    const mime = (update.bytes as Buffer).toString("utf-8");
    expect(headerOf(mime, "To")).toBe("To: Dana Wu <dana@example.test>");
    expect(headerOf(mime, "Cc")).toBe("Cc: pat@example.test");
    expect(headerOf(mime, "Bcc")).toBe("Bcc: hidden@example.test");
    expect(headerOf(mime, "Subject")).toBe("Subject: New subject");
    expect(headerOf(mime, "In-Reply-To")).toBe("In-Reply-To: <orig@example.test>");
    expect(headerOf(mime, "References")).toBe("References: <root@example.test> <orig@example.test>");
    expect(mime).toContain("Stored body.");
    expect(mime).toContain('filename="logo.png"');
    expect(result).toMatchObject({ merged: true, signature: "unchanged" });
    expect(result.kept).toEqual(["to", "cc", "bcc", "body", "threading", "thread", "attachments"]);
    expect(result.attachments).toEqual([expect.objectContaining({ name: "logo.png", mode: "inline" })]);
  });

  it('cc: "" and bcc: "" clear those fields', async () => {
    const { client, calls } = fakeClient([storedDraft({ parts: [{ partId: "0", mimeType: "text/plain", filename: "", headers: [], body: { size: 3, data: b64("Hi.") } }] }), UPDATED]);
    const result = payload(await handleGmail(client, "gmail_update_draft", { draft_id: "r-1", merge: true, cc: "", bcc: "" }));
    const mime = mimeOf(last(calls));
    expect(headerOf(mime, "Cc")).toBeUndefined();
    expect(headerOf(mime, "Bcc")).toBeUndefined();
    expect(headerOf(mime, "To")).toBe("To: Dana Wu <dana@example.test>");
    expect(result.kept).toEqual(["to", "subject", "body", "threading", "thread"]);
  });

  it("a new body replaces the stored pair and is signed as usual", async () => {
    const { client, calls } = fakeClient([
      storedDraft({ parts: [{ partId: "0", mimeType: "text/plain", filename: "", headers: [], body: { size: 3, data: b64("Old") } }] }),
      NO_SIG,
      UPDATED,
    ]);
    const result = payload(await handleGmail(client, "gmail_update_draft", { draft_id: "r-1", merge: true, body: "New text" }));
    const mime = mimeOf(last(calls));
    expect(mime).toContain("New text");
    expect(mime).not.toContain("Old");
    expect(result.signature).toBe("none_set");
    expect(result.kept).not.toContain("body");
  });

  it("attachments: [] removes the stored files", async () => {
    const { client, calls } = fakeClient([storedDraft(), UPDATED]);
    const result = payload(await handleGmail(client, "gmail_update_draft", { draft_id: "r-1", merge: true, attachments: [] }));
    expect(calls.some((c) => c.upload === true)).toBe(false);
    expect(mimeOf(last(calls))).not.toContain('filename="logo.png"');
    expect(result.kept).not.toContain("attachments");
    expect(result.attachments).toBeUndefined();
  });

  it("an empty to or subject is refused before any call", async () => {
    const { client, calls } = fakeClient([]);
    await expect(handleGmail(client, "gmail_update_draft", { draft_id: "r-1", merge: true, to: "" })).rejects.toThrow(/to/);
    await expect(handleGmail(client, "gmail_update_draft", { draft_id: "r-1", merge: true, subject: " " })).rejects.toThrow(/subject/);
    expect(calls).toHaveLength(0);
  });

  it("without merge, to and subject are still required, in the gateway's old words", async () => {
    const { client } = fakeClient([]);
    await expect(handleGmail(client, "gmail_update_draft", { draft_id: "r-1", body: "x" })).rejects.toThrow(
      'gmail_update_draft: missing required arguments: to, subject. Required: draft_id, to, subject. Nothing was sent.'
    );
  });
});

describe("the schemas", () => {
  const tool = (name: string) => gmailTools.find((t) => t.name === name)!;

  it("gmail_create_draft and gmail_update_draft no longer require to and subject in the schema", () => {
    expect(tool("gmail_create_draft").inputSchema.required).toEqual([]);
    expect(tool("gmail_update_draft").inputSchema.required).toEqual(["draft_id"]);
  });

  it.each([
    ["gmail_reply", ["to", "cc", "bcc"]],
    ["gmail_forward", ["cc", "bcc"]],
    ["gmail_send", ["thread_id"]],
    ["gmail_create_draft", ["reply_to_message_id", "reply_all"]],
    ["gmail_update_draft", ["merge"]],
  ])("%s declares %j", (name, fields) => {
    for (const f of fields) expect(Object.keys(tool(name).inputSchema.properties)).toContain(f);
  });

  it("the plugin's own check passes a reply draft and a merge, which carry no to or subject", () => {
    expect(() => validateArgs(tool("gmail_create_draft"), { reply_to_message_id: "m1", body: "x" })).not.toThrow();
    expect(() => validateArgs(tool("gmail_update_draft"), { draft_id: "r-1", merge: true })).not.toThrow();
  });
});

describe("gmail_send's thread_id words: what the tool controls, and what it does not report", () => {
  const tool = gmailTools.find((t) => t.name === "gmail_send")!;
  const threadId = String((tool.inputSchema.properties.thread_id as { description: string }).description);

  it("the description and thread_id say the message goes into the sender's thread, replies to a message the recipients received, and that how their mail filed it is not reported", () => {
    for (const text of [tool.description, threadId]) {
      expect(text).toMatch(/goes into that thread for the sender/);
      expect(text).toMatch(/replies to a message the recipients received, which normally groups it for them too/);
      expect(text).toMatch(/does not report how their mail filed it/);
      expect(text).toMatch(/threaded_for_recipients is false on every send/);
      expect(text).toMatch(/replied_to/);
    }
  });

  it("no sentence reads as a promise or describes threaded_for_recipients as ever true", () => {
    for (const text of [tool.description, threadId]) {
      expect(text).not.toMatch(/threaded_for_recipients true/);
      expect(text).not.toMatch(/not a promise/);
      expect(text).not.toMatch(/normally groups it there/);
      expect(text).not.toMatch(/where their mail normally groups/);
    }
  });
});
