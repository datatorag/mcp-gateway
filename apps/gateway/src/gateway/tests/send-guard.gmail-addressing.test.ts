/**
 * The send guard's rules for Gmail's new addressing (Gmail parity, sending
 * and drafts). Every new field a mail tool takes that can address or send
 * mail is read, and a field the guard has no rule for is refused:
 *
 *  1. an argument outside the guard's list for a mail tool is refused, and
 *     the lists equal what the plugin serves, so a field the plugin grows is
 *     refused until the guard learns it;
 *  2. gmail_reply's to, cc, and bcc hold only the reader or the configured
 *     sender, on top of every check a reply already had;
 *  3. gmail_forward's to (any number of addresses), cc, and bcc hold only
 *     the reader or the configured sender;
 *  4. gmail_send with thread_id reaches only a thread whose every message
 *     carries this run's stamp and the smoke prefix;
 *  5. gmail_create_draft with reply_to_message_id is checked as a reply is:
 *     the original's From, Reply-To, To, and (under reply_all) Cc, the
 *     overrides, and the original's subject;
 *  6. gmail_update_draft with merge is checked on the draft it will write:
 *     the stored draft's fields with the call's over them.
 *
 * Every refusal here was seen failing before its rule existed. The addresses
 * are invented.
 */

import path from "node:path";
import { pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { GMAIL_ARGUMENTS, checkSend, SUBJECT_PREFIX, type GuardLookups, type StoredRecipients } from "./send-guard";

const READER = "reader@example.test";
const SENDER = "sender@example.test";
const STRANGER = "stranger@elsewhere.test";
const STAMP = "run12345";
const SUBJECT = `${SUBJECT_PREFIX} GM ${STAMP}-case`;

type Lookups = Partial<GuardLookups>;
const lookups = (over: Lookups = {}): GuardLookups => ({
  readDraft: async () => null,
  readMessage: async () => null,
  ...over,
});

const check = (tool: string, args: Record<string, unknown>, over: Lookups = {}) =>
  checkSend(`gws-mcp__${tool}`, args, { readerEmail: READER, senderEmail: SENDER, lookups: lookups(over), runStamp: STAMP });

const reason = (verdict: { ok: boolean }) => (verdict as { reason?: string }).reason ?? "";

/** A message received from the sender, as D10's is in the reader mailbox. */
const FROM_SENDER: StoredRecipients = { from: SENDER, to: READER, subject: SUBJECT };
const readFromSender = { readMessage: async () => FROM_SENDER };

describe("rule 1: an argument the guard has no rule for is refused", () => {
  /** A call each tool allows, so the one unknown argument is all that differs. */
  const VALID: Record<string, Record<string, unknown>> = {
    gmail_send: { to: READER, subject: SUBJECT, body: "x" },
    gmail_reply: { message_id: "m1", body: "x" },
    gmail_forward: { message_id: "m1", to: READER },
    gmail_create_draft: { to: READER, subject: SUBJECT, body: "x" },
    gmail_update_draft: { draft_id: "r-1", to: READER, subject: SUBJECT, body: "x" },
    gmail_send_draft: { draft_id: "r-1" },
  };
  const stored = { readDraft: async () => ({ to: READER, subject: SUBJECT }), ...readFromSender };

  it.each(Object.keys(GMAIL_ARGUMENTS))("%s allows its valid call, and refuses it with one unknown argument", async (name) => {
    expect(await check(name, VALID[name], stored)).toEqual({ ok: true });
    const verdict = await check(name, { ...VALID[name], forward_to: STRANGER }, stored);
    expect(verdict.ok).toBe(false);
    expect(reason(verdict)).toContain("forward_to");
    expect(reason(verdict)).toContain("no rule for");
  });

  describe("the guard knows every argument the plugin serves, so no valid call is refused for want of a rule", () => {
    let gmailTools: Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }>;
    beforeAll(async () => {
      const REPO_ROOT = path.resolve(__dirname, "../../../../..");
      // Imported by a computed URL, so the gateway's typecheck does not follow into the plugin.
      const mod = await import(/* @vite-ignore */ pathToFileURL(path.join(REPO_ROOT, "plugins/gws-mcp/src/tools/gmail.ts")).href);
      gmailTools = mod.gmailTools;
    });

    it.each(Object.keys(GMAIL_ARGUMENTS))("%s", (name) => {
      const tool = gmailTools.find((t) => t.name === name)!;
      expect(Object.keys(tool.inputSchema.properties).sort()).toEqual([...GMAIL_ARGUMENTS[name]].filter((a) => a !== "account").sort());
    });
  });
});

describe("rule 2: gmail_reply's to, cc, and bcc", () => {
  it("allows overrides that name only the reader and the sender", async () => {
    expect(await check("gmail_reply", { message_id: "m1", body: "x", to: READER, cc: `Sender <${SENDER}>`, bcc: SENDER }, readFromSender)).toEqual({ ok: true });
  });

  it.each([
    ["to", { to: STRANGER }],
    ["to, as the second of two", { to: `${READER}, ${STRANGER}` }],
    ["cc", { cc: STRANGER }],
    ["bcc", { bcc: `Pat <${STRANGER}>` }],
  ])("refuses an outside address in %s", async (_, over) => {
    const verdict = await check("gmail_reply", { message_id: "m1", body: "x", ...over }, readFromSender);
    expect(verdict.ok).toBe(false);
    expect(reason(verdict)).toMatch(/(to|cc|bcc) holds an address/);
  });

  it("refuses a bcc that cannot be parsed", async () => {
    const verdict = await check("gmail_reply", { message_id: "m1", body: "x", bcc: '"unclosed <' }, readFromSender);
    expect(verdict.ok).toBe(false);
    expect(reason(verdict)).toContain("could not be parsed");
  });

  it("still checks the original when to is given: an outside From is refused", async () => {
    const verdict = await check("gmail_reply", { message_id: "m1", body: "x", to: READER }, { readMessage: async () => ({ ...FROM_SENDER, from: STRANGER }) });
    expect(verdict.ok).toBe(false);
  });
});

describe("rule 3: gmail_forward's to, cc, and bcc", () => {
  it("allows a forward to both fixture mailboxes, with cc and bcc among them", async () => {
    expect(
      await check("gmail_forward", { message_id: "m1", to: `${READER}, Sender <${SENDER}>`, cc: READER, bcc: SENDER }, readFromSender)
    ).toEqual({ ok: true });
  });

  it.each([
    ["the second of several to", { to: `${READER}, ${STRANGER}` }],
    ["cc", { to: READER, cc: STRANGER }],
    ["bcc", { to: READER, bcc: STRANGER }],
  ])("refuses an outside address in %s", async (_, over) => {
    expect((await check("gmail_forward", { message_id: "m1", ...over }, readFromSender)).ok).toBe(false);
  });
});

describe("rule 4: gmail_send with thread_id", () => {
  const send = (over: Record<string, unknown>, subjects: string[] | null | undefined) =>
    check(
      "gmail_send",
      { to: READER, subject: `Re: ${SUBJECT}`, body: "x", thread_id: "t7", ...over },
      subjects === undefined ? {} : { readThreadSubjects: async () => subjects }
    );

  it("allows a thread whose every message carries this run's stamp", async () => {
    expect(await send({}, [SUBJECT, `Re: ${SUBJECT}`])).toEqual({ ok: true });
  });

  it("refuses a thread holding one message without the stamp", async () => {
    const verdict = await send({}, [SUBJECT, "Re: somebody's real conversation"]);
    expect(verdict.ok).toBe(false);
    expect(reason(verdict)).toContain("thread_id");
  });

  it("refuses a thread that cannot be read, and a guard that cannot read threads", async () => {
    expect((await send({}, null)).ok).toBe(false);
    expect((await send({}, [])).ok).toBe(false);
    expect((await send({}, undefined)).ok).toBe(false);
  });

  it("refuses a thread id with space around it", async () => {
    expect((await send({ thread_id: " t7" }, [SUBJECT])).ok).toBe(false);
  });

  it("an empty thread_id is no thread, as the plugin reads it, and the old rules apply", async () => {
    expect(await send({ thread_id: "" }, undefined)).toEqual({ ok: true });
  });

  it("still holds the recipients to the reader", async () => {
    expect((await send({ to: SENDER }, [SUBJECT])).ok).toBe(false);
  });
});

describe("rule 5: gmail_create_draft with reply_to_message_id is checked as a reply", () => {
  const draft = (over: Record<string, unknown>, original: StoredRecipients | null) =>
    check("gmail_create_draft", { reply_to_message_id: "m1", body: "x", ...over }, { readMessage: async () => original });

  it("allows a reply draft to a message between the fixture mailboxes", async () => {
    expect(await draft({}, FROM_SENDER)).toEqual({ ok: true });
    expect(await draft({ reply_all: true, bcc: READER }, { ...FROM_SENDER, cc: SENDER })).toEqual({ ok: true });
  });

  it("refuses a reply draft to an outside From or Reply-To", async () => {
    for (const original of [{ ...FROM_SENDER, from: STRANGER }, { ...FROM_SENDER, replyTo: STRANGER }]) {
      const verdict = await draft({}, original);
      expect(verdict.ok).toBe(false);
      expect(reason(verdict)).toContain("a reply would not go to the reader mailbox");
    }
  });

  it("refuses, under reply_all, an outside Cc on the original", async () => {
    const verdict = await draft({ reply_all: true }, { ...FROM_SENDER, cc: STRANGER });
    expect(verdict.ok).toBe(false);
    expect(reason(verdict)).toContain("Cc");
  });

  it("refuses an outside address in its to, cc, or bcc", async () => {
    for (const [field, over] of [["to", { to: STRANGER }], ["cc", { cc: STRANGER }], ["bcc", { bcc: STRANGER }]] as const) {
      const verdict = await draft(over, FROM_SENDER);
      expect(verdict.ok, field).toBe(false);
      expect(reason(verdict)).toContain(`${field} holds an address`);
    }
  });

  it("refuses when the original's subject lacks the prefix, or it cannot be read", async () => {
    expect(reason(await draft({}, { ...FROM_SENDER, subject: "Plans" }))).toContain("the original's subject");
    expect(reason(await draft({}, null))).toContain("could not be read");
  });

  it("a plain draft is checked as before: to required, reader only, prefixed subject", async () => {
    expect(await check("gmail_create_draft", { to: READER, subject: SUBJECT, body: "x" })).toEqual({ ok: true });
    expect((await check("gmail_create_draft", { to: SENDER, subject: SUBJECT, body: "x" })).ok).toBe(false);
  });
});

describe("rule 6: gmail_update_draft with merge is checked on the draft it writes", () => {
  const STORED: StoredRecipients = { to: READER, cc: READER, subject: SUBJECT };
  const merge = (over: Record<string, unknown>, stored: StoredRecipients | null) =>
    check("gmail_update_draft", { draft_id: "r-1", merge: true, ...over }, { readDraft: async () => stored });

  it("allows a merge that keeps a stored draft to the reader", async () => {
    expect(await merge({ subject: `${SUBJECT} v2` }, STORED)).toEqual({ ok: true });
    expect(await merge({ cc: "" }, STORED)).toEqual({ ok: true });
  });

  it("refuses a merge that keeps an outside address from the stored draft", async () => {
    const verdict = await merge({ subject: SUBJECT }, { ...STORED, bcc: STRANGER });
    expect(verdict.ok).toBe(false);
    expect(reason(verdict)).toContain("bcc");
  });

  it("refuses a merge that adds an outside address", async () => {
    const verdict = await merge({ cc: STRANGER }, STORED);
    expect(verdict.ok).toBe(false);
    expect(reason(verdict)).toContain("cc holds an address");
  });

  it("refuses a merge whose kept subject lacks the prefix, or whose draft cannot be read", async () => {
    expect(reason(await merge({}, { ...STORED, subject: "Plans" }))).toContain("merged draft's subject");
    expect(reason(await merge({}, null))).toContain("could not be read");
  });

  it("an outside address cleared by an empty string is not reached", async () => {
    expect(await merge({ bcc: "" }, { ...STORED, bcc: STRANGER })).toEqual({ ok: true });
  });

  it("without merge, the update is checked on its arguments as before", async () => {
    expect((await check("gmail_update_draft", { draft_id: "r-1", subject: SUBJECT, body: "x" })).ok).toBe(false);
    expect(await check("gmail_update_draft", { draft_id: "r-1", to: READER, subject: SUBJECT, body: "x" })).toEqual({ ok: true });
  });
});
