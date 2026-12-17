/**
 * The send guard on `gmail_reply` with `reply_all`.
 *
 * Under reply_all the reply also goes to the original's To and Cc (the tool's
 * `replyRecipients`), so those headers decide who receives it as much as From
 * does. The guard reads the original before the send already; with reply_all
 * it now holds every address in its To and Cc to the same rule as From: the
 * reader or the configured sender, nothing else. An ordinary reply is
 * checked exactly as before.
 *
 * The addresses here are invented.
 */

import { describe, expect, it } from "vitest";
import { checkSend, SUBJECT_PREFIX, type StoredRecipients } from "./send-guard";

const READER = "reader@example.test";
const SENDER = "sender@example.test";
const STRANGER = "stranger@elsewhere.test";
const SUBJECT = `${SUBJECT_PREFIX} reply all`;

const reply = (args: Record<string, unknown>, original: StoredRecipients) =>
  checkSend(
    "gws-mcp__gmail_reply",
    { message_id: "m1", body: "x", ...args },
    {
      readerEmail: READER,
      senderEmail: SENDER,
      lookups: { readDraft: async () => null, readMessage: async () => original },
    }
  );

const reason = (verdict: { ok: boolean }) => (verdict as { reason?: string }).reason ?? "";

describe("gmail_reply with reply_all", () => {
  it("allows a reply all that reaches only the fixture mailboxes", async () => {
    const original = { from: SENDER, to: `${READER}, ${SENDER}`, cc: `Sender <${SENDER}>`, subject: SUBJECT };
    expect(await reply({ reply_all: true }, original)).toEqual({ ok: true });
  });

  it("allows a reply all whose original has no Cc", async () => {
    expect(await reply({ reply_all: true }, { from: SENDER, to: READER, subject: SUBJECT })).toEqual({ ok: true });
  });

  it("refuses a reply all when the original's To holds an outside address", async () => {
    const verdict = await reply({ reply_all: true }, { from: SENDER, to: `${READER}, ${STRANGER}`, subject: SUBJECT });
    expect(verdict.ok).toBe(false);
    expect(reason(verdict)).toContain("reply_all");
    expect(reason(verdict)).toContain("To");
  });

  it("refuses a reply all when the original's Cc holds an outside address", async () => {
    const verdict = await reply({ reply_all: true }, { from: SENDER, to: READER, cc: STRANGER, subject: SUBJECT });
    expect(verdict.ok).toBe(false);
    expect(reason(verdict)).toContain("Cc");
  });

  it("refuses a reply all when the original's Cc cannot be parsed", async () => {
    const verdict = await reply({ reply_all: true }, { from: SENDER, to: READER, cc: '"unclosed <', subject: SUBJECT });
    expect(verdict.ok).toBe(false);
    expect(reason(verdict)).toContain("could not be parsed");
  });

  it.each([
    ["a group", `Team: ${READER}, ${STRANGER};`],
    ["a quoted fixture address in front of an outside one", `"${READER}" <${STRANGER}>`],
    ["an outside address after a fixture one, across a line break", `${READER}\r\n, ${STRANGER}`],
  ])("refuses %s in the original's Cc, which the tool reads as reaching outside", async (_, cc) => {
    // The tool parses these headers with its own reader (address-list.ts in
    // gws-mcp); on each of these it reaches an outside address, and the guard
    // either reads that address too or cannot parse the header, and refuses.
    expect((await reply({ reply_all: true }, { from: SENDER, to: READER, cc, subject: SUBJECT })).ok).toBe(false);
  });

  it.each([["true"], [1], [{}]])("treats reply_all %j as a reply all, so the check is never skipped", async (value) => {
    const verdict = await reply({ reply_all: value }, { from: SENDER, to: READER, cc: STRANGER, subject: SUBJECT });
    expect(verdict.ok).toBe(false);
  });

  it("still checks From and the subject first, as for any reply", async () => {
    expect((await reply({ reply_all: true }, { from: STRANGER, to: READER, subject: SUBJECT })).ok).toBe(false);
    expect((await reply({ reply_all: true }, { from: SENDER, to: READER, subject: "no prefix" })).ok).toBe(false);
  });
});

describe("an ordinary reply to a message from a fixture sender is unchanged", () => {
  // Without reply_all the tool addresses a received message's reply from
  // Reply-To or From alone, and never reads its Cc, so an outside Cc is
  // not reached and the guard does not look at it, exactly as before.
  const original = { from: SENDER, to: READER, cc: STRANGER, subject: SUBJECT };

  it("allows a reply with no reply_all, whatever the original's Cc", async () => {
    expect(await reply({}, original)).toEqual({ ok: true });
  });

  it("allows reply_all: false the same way", async () => {
    expect(await reply({ reply_all: false }, original)).toEqual({ ok: true });
  });

  it("still refuses a reply to an outside From", async () => {
    expect((await reply({}, { from: STRANGER, to: READER, subject: SUBJECT })).ok).toBe(false);
  });
});

describe("a reply to a message the account sent itself", () => {
  // When the account replying sent the original (Gmail labels it SENT), the
  // tool replies to the original's To, with or without reply_all, and not
  // to its From, which is the account itself (`replyRecipients`, selfSent).
  // Its Cc joins only under reply_all, which the block above holds. The
  // guard reads headers, not labels, so it cannot tell a sent message from a
  // received one; its From is already held to a fixture mailbox, so the
  // original's To is held to the same rule on every reply.
  const selfSent = (to: string) => ({ from: READER, to, subject: SUBJECT });

  it("allows a reply when the original went to a fixture mailbox", async () => {
    expect(await reply({}, selfSent(SENDER))).toEqual({ ok: true });
    expect(await reply({}, selfSent(`${SENDER}, ${READER}`))).toEqual({ ok: true });
  });

  it("refuses a reply when the original went to an outside address", async () => {
    const verdict = await reply({}, selfSent(`${SENDER}, ${STRANGER}`));
    expect(verdict.ok).toBe(false);
    expect(reason(verdict)).toContain("To");
  });

  it("refuses a reply when the original's To cannot be parsed", async () => {
    const verdict = await reply({}, selfSent(`Team: ${STRANGER};`));
    expect(verdict.ok).toBe(false);
    expect(reason(verdict)).toContain("could not be parsed");
  });
});
