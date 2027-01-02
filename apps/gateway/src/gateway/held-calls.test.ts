import { beforeEach, describe, expect, it } from "vitest";
import {
  answerHeldCall,
  askOrGo,
  dropHeldCallsForUser,
  HELD_CALL_TTL_MS,
  heldCallKey,
  MAX_HELD_PER_USER,
  resetHeldCalls,
  waitingCall,
} from "./held-calls";

const view = () => ({ tool: "t", account: null, client: null, lines: [{ label: "To", value: "bo@example.net" }] });
const ask = (key: string, userId = "ada", now = 0) => askOrGo({ userId, key, view }, now);
const tokenOf = (asked: ReturnType<typeof ask>) => ("token" in asked ? asked.token : "");

beforeEach(resetHeldCalls);

describe("a held call", () => {
  it("waits, goes once after a yes, and waits again", () => {
    const first = ask("k");
    expect(first.kind).toBe("waiting");
    expect(answerHeldCall(tokenOf(first), "ada", true, 1)?.lines).toHaveLength(1);
    expect(ask("k", "ada", 2).kind).toBe("go");
    expect(ask("k", "ada", 3).kind).toBe("waiting");
  });

  it("gets the same link while it waits", () => {
    expect(tokenOf(ask("k", "ada", 5))).toBe(tokenOf(ask("k")));
  });

  it("a yes to one call lets no other through, and no other user's", () => {
    answerHeldCall(tokenOf(ask("k")), "ada", true, 1);
    expect(ask("other", "ada", 2).kind).toBe("waiting");
    expect(ask("k", "bo", 2).kind).toBe("waiting");
    expect(ask("k", "ada", 2).kind).toBe("go");
  });

  it("stays refused after a no", () => {
    answerHeldCall(tokenOf(ask("k")), "ada", false, 1);
    expect(ask("k", "ada", 2).kind).toBe("denied");
  });

  it("is answered once, and only by its own user", () => {
    const token = tokenOf(ask("k"));
    expect(waitingCall(token, "bo", 1)).toBeNull();
    expect(answerHeldCall(token, "bo", true, 1)).toBeNull();
    expect(answerHeldCall(token, "ada", false, 1)).not.toBeNull();
    expect(answerHeldCall(token, "ada", true, 2)).toBeNull();
    expect(ask("k", "ada", 3).kind).toBe("denied");
  });

  it("is gone after ten minutes, waiting or approved", () => {
    const token = tokenOf(ask("k"));
    expect(answerHeldCall(token, "ada", true, HELD_CALL_TTL_MS)).toBeNull();
    answerHeldCall(tokenOf(ask("k")), "ada", true, 1);
    expect(ask("k", "ada", 1 + HELD_CALL_TTL_MS).kind).toBe("waiting");
  });

  it("is refused past the limit, which pushes nothing out and is each user's own", () => {
    const first = tokenOf(ask("0"));
    for (let n = 1; n < MAX_HELD_PER_USER; n++) ask(String(n));
    expect(ask("one more").kind).toBe("full");
    expect(waitingCall(first, "ada", 1)).not.toBeNull();
    expect(ask("one more", "bo").kind).toBe("waiting");
  });

  it("goes with the user's session, and nobody else's does", () => {
    answerHeldCall(tokenOf(ask("k")), "ada", true, 1);
    answerHeldCall(tokenOf(ask("k", "bo")), "bo", true, 1);
    dropHeldCallsForUser("ada");
    expect(ask("k", "ada", 2).kind).toBe("waiting");
    expect(ask("k", "bo", 2).kind).toBe("go");
  });
});

describe("what makes two calls the same", () => {
  const base = { userId: "ada", tool: "t", account: "a@example.com", args: { to: "x", n: [1, { b: 2, a: 1 }] }, binding: null };
  it("is not the order the arguments are written in", () => {
    expect(heldCallKey({ ...base, args: { n: [1, { a: 1, b: 2 }], to: "x" } })).toBe(heldCallKey(base));
  });
  it.each([
    ["user", { userId: "bo" }],
    ["tool", { tool: "u" }],
    ["account", { account: "b@example.com" }],
    ["what it points at", { binding: "draft" }],
    ["a value", { args: { ...base.args, to: "y" } }],
    ["the order of a list", { args: { ...base.args, n: [{ b: 2, a: 1 }, 1] } }],
    ["an added argument", { args: { ...base.args, bcc: "y" } }],
    ["an added argument with an odd name", { args: JSON.parse('{"to":"x","n":[1,{"b":2,"a":1}],"__proto__":{"bcc":"y"}}') }],
    ["a number for a text", { args: { ...base.args, n: ["1", { b: 2, a: 1 }] } }],
  ])("is %s", (_what, change) => {
    expect(heldCallKey({ ...base, ...change })).not.toBe(heldCallKey(base));
  });
});
