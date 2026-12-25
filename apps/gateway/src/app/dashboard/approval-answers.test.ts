import { describe, expect, it } from "vitest";
import { lastAssistantMessageIsCompleteWithApprovalResponses } from "ai";

import { answersToPost, approvalAnswerSender } from "./approval-answers";

/* When the page posts an approval answer: parts in, a decision out. */

const WRITE = "tool-gws-mcp__docs_create";
const ID_1 = "run-1::call-1";
const ID_2 = "run-1::call-2";

type Part = Record<string, unknown>;
const asked = (toolCallId: string, id: string): Part => ({ type: WRITE, toolCallId, state: "approval-requested", input: {}, approval: { id } });
const answered = (toolCallId: string, id: string, approved = true): Part => ({
  type: WRITE,
  toolCallId,
  state: "approval-responded",
  input: {},
  approval: { id, approved },
});
const inState = (toolCallId: string, state: string): Part => ({ type: WRITE, toolCallId, state, input: {} });
const user = (text = "go") => ({ id: "u", role: "user", parts: [{ type: "text", text }] });
const agent = (...parts: Part[]) => ({ id: "a", role: "assistant", parts: [{ type: "step-start" }, ...parts] });
const given = (...ids: string[]) => new Set(ids);

describe("the answers to post", () => {
  it("an answer given here is posted, whatever state the step's other calls are in", () => {
    for (const sibling of ["input-available", "input-streaming", "output-available", "output-error", "output-denied"]) {
      expect(answersToPost([user(), agent(answered("call-1", ID_1), inState("call-2", sibling))], given(ID_1)), sibling).toEqual([ID_1]);
    }
    // And with no sibling at all.
    expect(answersToPost([user(), agent(answered("call-1", ID_1))], given(ID_1))).toEqual([ID_1]);
  });

  it("no is an answer as much as yes", () => {
    expect(answersToPost([user(), agent(answered("call-1", ID_1, false), inState("call-2", "input-available"))], given(ID_1))).toEqual([ID_1]);
  });

  it("nothing is posted while a card is still waiting for its answer", () => {
    const messages = [user(), agent(answered("call-1", ID_1), asked("call-2", ID_2))];
    expect(answersToPost(messages, given(ID_1))).toEqual([]);
    // Once it has one, both go in the one post.
    expect(answersToPost([user(), agent(answered("call-1", ID_1), answered("call-2", ID_2, false))], given(ID_1, ID_2))).toEqual([ID_1, ID_2]);
  });

  it("an answer already posted is not a reason to post", () => {
    // The first card stays answered on the page after its post, beside the
    // second call's new card and then beside its answer.
    expect(answersToPost([user(), agent(answered("call-1", ID_1), inState("call-2", "input-available"))], given())).toEqual([]);
    expect(answersToPost([user(), agent(answered("call-1", ID_1), answered("call-2", ID_2))], given(ID_2))).toEqual([ID_2]);
    // A declined card that stays answered for the rest of the conversation.
    expect(answersToPost([user(), agent(answered("call-1", ID_1, false)), user(), agent({ type: "text", text: "ok" })], given())).toEqual([]);
  });

  it("an answer the page did not see given is never posted", () => {
    // A conversation opened with an answered card already in it.
    expect(answersToPost([user(), agent(answered("call-1", ID_1), inState("call-2", "input-available"))], given())).toEqual([]);
    expect(answersToPost([user(), agent(answered("call-1", ID_1))], given("run-9::call-9"))).toEqual([]);
  });

  it("only the last message counts, and only when it is the agent's", () => {
    const earlier = agent(answered("call-1", ID_1), inState("call-2", "input-available"));
    // The person wrote again: the answer stays on its message, unposted.
    expect(answersToPost([user(), earlier, user("again")], given(ID_1))).toEqual([]);
    // The agent answered since: the same.
    expect(answersToPost([user(), earlier, user("again"), agent({ type: "text", text: "ok" })], given(ID_1))).toEqual([]);
    expect(answersToPost([], given(ID_1))).toEqual([]);
    expect(answersToPost([user()], given(ID_1))).toEqual([]);
  });

  it("a card on an earlier step of the same message counts with the rest", () => {
    const message = agent(inState("call-0", "output-available"), { type: "step-start" }, answered("call-1", ID_1), inState("call-2", "input-available"));
    expect(answersToPost([user(), message], given(ID_1))).toEqual([ID_1]);
  });

  it("reads a dynamic tool part as it reads any other, and nothing that is not a tool part", () => {
    const dynamic = { type: "dynamic-tool", toolName: "x", toolCallId: "call-1", state: "approval-responded", input: {}, approval: { id: ID_1, approved: true } };
    expect(answersToPost([user(), agent(dynamic)], given(ID_1))).toEqual([ID_1]);
    const notATool = { type: "data-note", state: "approval-responded", approval: { id: ID_1, approved: true } };
    expect(answersToPost([user(), agent(notATool)], given(ID_1))).toEqual([]);
    // A part with no approval, or one with no usable id, is not an answer.
    expect(answersToPost([user(), agent({ type: WRITE, state: "approval-responded" }, { type: WRITE, state: "approval-responded", approval: { id: 7 } })], given(ID_1))).toEqual([]);
  });

  it("names each answer once", () => {
    expect(answersToPost([user(), agent(answered("call-1", ID_1), answered("call-1", ID_1))], given(ID_1))).toEqual([ID_1]);
  });
});

describe("one page's record of its answers", () => {
  const stalledStep = () => [user(), agent(answered("call-1", ID_1), inState("call-2", "input-available"))];

  it("posts an answer once: asking a second time says no", () => {
    const sender = approvalAnswerSender();
    sender.given(ID_1);
    expect(sender.shouldSend({ messages: stalledStep() })).toBe(true);
    expect(sender.shouldSend({ messages: stalledStep() })).toBe(false);
    expect(sender.shouldSend({ messages: stalledStep() })).toBe(false);
  });

  it("keeps an answer it could not post yet, and posts it with the one that frees it", () => {
    const sender = approvalAnswerSender();
    sender.given(ID_1);
    const waiting = [user(), agent(answered("call-1", ID_1), asked("call-2", ID_2))];
    expect(sender.shouldSend({ messages: waiting })).toBe(false);
    expect(sender.holdsUnposted(waiting)).toBe(true);
    sender.given(ID_2);
    const both = [user(), agent(answered("call-1", ID_1), answered("call-2", ID_2))];
    expect(sender.shouldSend({ messages: both })).toBe(true);
    expect(sender.holdsUnposted(both)).toBe(false);
  });

  it("starts with nothing: a conversation opened with an answered card posts nothing", () => {
    const sender = approvalAnswerSender();
    expect(sender.shouldSend({ messages: stalledStep() })).toBe(false);
    expect(sender.holdsUnposted(stalledStep())).toBe(false);
  });

  it("says an answer is on its way from the press until the post, and not after", () => {
    const sender = approvalAnswerSender();
    // Pressed, and the part not yet rewritten: nothing on the page says so yet.
    sender.given(ID_1);
    expect(sender.holdsUnposted([user(), agent(asked("call-1", ID_1))])).toBe(false);
    expect(sender.holdsUnposted(stalledStep())).toBe(true);
    sender.shouldSend({ messages: stalledStep() });
    expect(sender.holdsUnposted(stalledStep())).toBe(false);
    // Nor once the person has written again.
    const other = approvalAnswerSender();
    other.given(ID_1);
    expect(other.holdsUnposted([...stalledStep(), user("again")])).toBe(false);
  });

  it("two pages do not share a record", () => {
    const one = approvalAnswerSender();
    const two = approvalAnswerSender();
    one.given(ID_1);
    expect(two.shouldSend({ messages: stalledStep() })).toBe(false);
    expect(one.shouldSend({ messages: stalledStep() })).toBe(true);
  });
});

/* Why the page has a rule of its own: the SDK's stock rule on the same
 * messages. The runtime asks about a step's gated calls one after another,
 * so the second call has no card while the first is being answered. */
describe("the SDK's stock rule, for comparison", () => {
  it("does not post the first answer while the second call has not been asked about", () => {
    const messages = [user(), agent(answered("call-1", ID_1), inState("call-2", "input-available"))];
    expect(lastAssistantMessageIsCompleteWithApprovalResponses({ messages: messages as never })).toBe(false);
    expect(answersToPost(messages, given(ID_1))).toEqual([ID_1]);
  });

  it("does not post the second answer beside a call that was declined", () => {
    const messages = [user(), agent(inState("call-1", "output-denied"), answered("call-2", ID_2))];
    expect(lastAssistantMessageIsCompleteWithApprovalResponses({ messages: messages as never })).toBe(false);
    expect(answersToPost(messages, given(ID_2))).toEqual([ID_2]);
  });
});
