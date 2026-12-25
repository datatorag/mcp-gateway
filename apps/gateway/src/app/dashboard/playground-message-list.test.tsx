// @vitest-environment jsdom

/**
 * Does the chat actually SHOW what the agent did?
 *
 * This suite exists because of one specific failure mode, and it is not a type
 * error: the message list matched a part type the runtime does not produce, so
 * every tool card and every approval prompt rendered as nothing at all while
 * text streamed perfectly, `tsc` was clean, the build passed and the unit suite
 * was green. Nothing that inspects types can catch that — only something that
 * looks at the rendered DOM.
 *
 * So the test drives real `UIMessageChunk`s through the SDK's own client-side
 * assembly (`readUIMessageStream` — the same code path `useChat` runs), mounts
 * the resulting messages, and asserts on what a user would see.
 *
 * The stream below is shaped like a real gated turn: a read tool that
 * completes, some prose, a write tool that pauses for approval — and then it
 * STOPS. No `finish-step`, no `finish`. That is not an oversight in the
 * fixture; it is what a suspended turn looks like on the wire.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readUIMessageStream, type UIMessageChunk } from "ai";

import {
  MessageList,
  isToolPart,
  pendingApprovalId,
  waitsItsTurn,
  wasDeclined,
  type MessageListProps,
  type PlaygroundMessage,
} from "./playground-presentation";
import { recipientLines } from "./approval-recipients";

/** An approval id in the shape the server actually mints: a nonce, `~`, a
 * base64url HMAC tag, then `::` and the tool-call id.
 *
 * It is a credential, not a label. Every character below is load-bearing —
 * the server recomputes the tag over the nonce and the session user and
 * compares it in constant time — so the assertions here are on strict
 * equality with this literal. A UI that "tidied" the `~`, re-encoded the
 * base64url, or rebuilt the id from its parts would still render a perfectly
 * good-looking Approve button that always 403s. */
const APPROVAL_ID =
  "Zm9vYmFyYmF6cXV4MTIzNA~x9Kj-_2QlZ0nT4pRs6VbWc8dYeAfGhIjKlMnOpQrStU::call-2";

/** One suspended turn, chunk for chunk. */
const SUSPENDED_TURN: UIMessageChunk[] = [
  { type: "start", messageId: "assistant-1" },
  { type: "start-step" },
  {
    type: "tool-input-start",
    toolCallId: "call-1",
    toolName: "gws-mcp__gmail_search",
  },
  {
    type: "tool-input-available",
    toolCallId: "call-1",
    toolName: "gws-mcp__gmail_search",
    input: { query: "invoice" },
  },
  { type: "tool-output-available", toolCallId: "call-1", output: { messages: [] } },
  { type: "text-start", id: "t1" },
  { type: "text-delta", id: "t1", delta: "Found nothing. I'll draft the doc." },
  { type: "text-end", id: "t1" },
  {
    type: "tool-input-start",
    toolCallId: "call-2",
    toolName: "gws-mcp__docs_create",
  },
  {
    type: "tool-input-available",
    toolCallId: "call-2",
    toolName: "gws-mcp__docs_create",
    input: { title: "Q3 report" },
  },
  { type: "tool-approval-request", toolCallId: "call-2", approvalId: APPROVAL_ID },
  // Ends here. A gated turn emits no `finish`.
];

function chunkStream(chunks: UIMessageChunk[]): ReadableStream<UIMessageChunk> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

/** Assemble a stream the way the chat runtime does, and hand back the final
 * message state — exactly what `useChat` would put in `messages`. */
async function assemble(chunks: UIMessageChunk[]): Promise<PlaygroundMessage> {
  let last: PlaygroundMessage | undefined;
  for await (const message of readUIMessageStream<PlaygroundMessage>({
    stream: chunkStream(chunks),
  })) {
    last = message;
  }
  if (!last) throw new Error("stream produced no message");
  return last;
}

let container: HTMLDivElement;
let root: Root;
const onDecide = vi.fn();

/** The list while a response is still streaming into its last message. */
const STREAMING = { busy: true, lastMessageComplete: false };

function render(
  messages: PlaygroundMessage[],
  awaitingConfirm: boolean,
  extra: Partial<Pick<MessageListProps, "busy" | "lastMessageComplete" | "recipientsOf">> = {}
) {
  act(() => {
    root.render(
      <MessageList
        awaitingConfirm={awaitingConfirm}
        busy={false}
        comments={{}}
        erroredIds={new Set()}
        feedback={{}}
        lastMessageComplete
        {...extra}
        messages={messages}
        onCommentChange={() => {}}
        onDecide={onDecide}
        onRate={() => {}}
        onRegenerate={() => {}}
        onSendComment={() => {}}
      />
    );
  });
}

/** The visible text of the whole list, whitespace-normalised. */
function visibleText(): string {
  return (container.textContent ?? "").replace(/\s+/g, " ");
}

function buttonLabelled(label: string): HTMLButtonElement {
  const match = Array.from(container.querySelectorAll("button")).find((el) =>
    (el.textContent ?? "").includes(label)
  );
  if (!match) {
    throw new Error(
      `no button labelled ${JSON.stringify(label)} — rendered: ${visibleText()}`
    );
  }
  return match;
}

beforeEach(() => {
  vi.clearAllMocks();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("the assembled parts", () => {
  it("assembles MCP tool calls as `tool-<name>`, never as `dynamic-tool`", async () => {
    const message = await assemble(SUSPENDED_TURN);
    const toolParts = message.parts.filter(isToolPart);

    // The whole reason this file exists: the UI used to match `dynamic-tool`,
    // and nothing in the stream ever produces one.
    expect(toolParts.map((part) => part.type)).toEqual([
      "tool-gws-mcp__gmail_search",
      "tool-gws-mcp__docs_create",
    ]);
    expect(message.parts.some((part) => part.type === "dynamic-tool")).toBe(false);
  });

  it("carries the approval id through assembly byte for byte", async () => {
    const message = await assemble(SUSPENDED_TURN);
    const ids = message.parts.map(pendingApprovalId).filter(Boolean);

    expect(ids).toEqual([APPROVAL_ID]);
  });
});

describe("what the user sees for a suspended turn", () => {
  it("renders a card for every tool call, with its own state", async () => {
    render([await assemble(SUSPENDED_TURN)], true);
    const text = visibleText();

    // Short names, not the `<slug>__<tool>` wire names.
    expect(text).toContain("gmail_search");
    expect(text).toContain("docs_create");
    // The completed read and the gated write are visibly different.
    expect(text).toContain("Completed");
    expect(text).toContain("Awaiting Approval");
  });

  it("renders the confirm card from the approval request, with the arguments", async () => {
    render([await assemble(SUSPENDED_TURN)], true);
    const text = visibleText();

    expect(text).toContain("Approve this action before it runs?");
    // summarizeArgs spaces structural boundaries so the card wraps between
    // tokens (never mid-value) under break-words.
    expect(text).toContain('{ "title": "Q3 report" }');
    expect(buttonLabelled("Approve & run")).toBeTruthy();
    expect(buttonLabelled("Deny")).toBeTruthy();
  });

  it("shows exactly one confirm card — the completed tool gets none", async () => {
    render([await assemble(SUSPENDED_TURN)], true);

    const approveButtons = Array.from(container.querySelectorAll("button")).filter(
      (el) => (el.textContent ?? "").includes("Approve & run")
    );
    expect(approveButtons).toHaveLength(1);
  });

  it("offers no regenerate/feedback row while the turn waits on a decision", async () => {
    // The stream closed and the status is `ready`, because a suspended turn's
    // body really does end — there is just no `finish` part in it. Treating
    // that as "the turn is over" would put a Regenerate button under a
    // conversation the user still owes an answer to.
    render([await assemble(SUSPENDED_TURN)], true);

    expect(visibleText()).not.toContain("Regenerate");
  });

  it("reports the approval id back UNCHANGED when the user approves", async () => {
    render([await assemble(SUSPENDED_TURN)], true);

    act(() => {
      buttonLabelled("Approve & run").click();
    });

    expect(onDecide).toHaveBeenCalledTimes(1);
    expect(onDecide).toHaveBeenCalledWith(APPROVAL_ID, true);
    // Belt and braces: strict identity of the string, so a transform that
    // happened to round-trip to something `toHaveBeenCalledWith` liked still
    // fails.
    expect(onDecide.mock.calls[0]![0]).toBe(APPROVAL_ID);
  });

  it("reports the same id when the user denies", async () => {
    render([await assemble(SUSPENDED_TURN)], true);

    act(() => {
      buttonLabelled("Deny").click();
    });

    expect(onDecide).toHaveBeenCalledWith(APPROVAL_ID, false);
  });
});

/* The summary line is cut at 160 characters, and a cut can fall before a
 * recipient. A surface that asks for it gets every recipient, whole, above
 * the summary. */
describe("who the confirm card says a send reaches", () => {
  const HIDDEN = Array.from({ length: 12 }, (_, i) => `person-${i}@example.test`).join(", ");
  const MARKUP = '<img src=x onerror="alert(1)"> ana@example.com';
  const SEND_TURN: UIMessageChunk[] = [
    { type: "start", messageId: "assistant-1" },
    { type: "start-step" },
    { type: "tool-input-start", toolCallId: "call-2", toolName: "gws-mcp__gmail_send" },
    {
      type: "tool-input-available",
      toolCallId: "call-2",
      toolName: "gws-mcp__gmail_send",
      input: { subject: "Quarterly numbers", body: "x".repeat(200), to: MARKUP, bcc: HIDDEN },
    },
    { type: "tool-approval-request", toolCallId: "call-2", approvalId: APPROVAL_ID },
  ];
  const card = () => buttonLabelled("Approve & run").closest("div.rounded-2xl") as HTMLElement;

  it("shows every recipient in full, each field on its own line, before the summary", async () => {
    render([await assemble(SEND_TURN)], true, { recipientsOf: recipientLines });

    const lines = Array.from(card().querySelectorAll("dl > div")).map((line) => [
      line.querySelector("dt")!.textContent,
      line.querySelector("dd")!.textContent,
    ]);
    expect(lines).toEqual([
      ["to", MARKUP],
      ["bcc", HIDDEN],
    ]);
    const text = card().textContent ?? "";
    expect(text).toContain("person-11@example.test");
    // Above the one-line summary, which is still there and still cut.
    expect(text.indexOf("person-11@example.test")).toBeLessThan(text.indexOf('{ "subject"'));
    expect(text).toContain("gmail_send");
    // The value is text: nothing in it became an element.
    expect(card().querySelector("img")).toBeNull();
  });

  it("shows nothing more on a surface that does not ask for it", async () => {
    render([await assemble(SEND_TURN)], true);
    expect(card().querySelector("dl")).toBeNull();
    expect(card().textContent).not.toContain("person-11@example.test");
  });

  it("shows nothing more for a call that names nobody", async () => {
    render([await assemble(SUSPENDED_TURN)], true, { recipientsOf: recipientLines });
    expect(card().querySelector("dl")).toBeNull();
    expect(visibleText()).toContain('{ "title": "Q3 report" }');
  });

  it("shows an argument the call's reach depends on that names no address, whole and as text", async () => {
    const comment = `<b>Blocked on this.</b> ${"Details. ".repeat(40)}Ask ana@example.com.`;
    const linkTurn: UIMessageChunk[] = [
      { type: "start", messageId: "assistant-1" },
      { type: "start-step" },
      { type: "tool-input-start", toolCallId: "call-2", toolName: "atlassian-mcp__jira_link_issues" },
      {
        type: "tool-input-available",
        toolCallId: "call-2",
        toolName: "atlassian-mcp__jira_link_issues",
        input: { issue_key: "OPS-12", other_issue_key: "OPS-9", link_type: "blocks", comment },
      },
      { type: "tool-approval-request", toolCallId: "call-2", approvalId: APPROVAL_ID },
    ];
    render([await assemble(linkTurn)], true, { recipientsOf: recipientLines });

    const lines = Array.from(card().querySelectorAll("dl > div")).map((line) => [
      line.querySelector("dt")!.textContent,
      line.querySelector("dd")!.textContent,
    ]);
    // Labeled by the argument's name, the whole value, and no element made of it.
    expect(lines).toEqual([["comment", comment]]);
    expect(card().querySelector("b")).toBeNull();
  });
});

describe("after the decision", () => {
  /** The approval leg: the decision is recorded on the part, the write runs,
   * and the turn finishes normally. */
  const APPROVED_AND_RAN: UIMessageChunk[] = [
    ...SUSPENDED_TURN,
    { type: "tool-approval-response", approvalId: APPROVAL_ID, approved: true },
    {
      type: "tool-output-available",
      toolCallId: "call-2",
      output: { url: "https://docs.example/1" },
    },
    { type: "finish-step" },
    { type: "finish" },
  ];

  /** The same turn, refused. */
  const DENIED: UIMessageChunk[] = [
    ...SUSPENDED_TURN,
    { type: "tool-approval-response", approvalId: APPROVAL_ID, approved: false },
    { type: "tool-output-denied", toolCallId: "call-2" },
    { type: "finish-step" },
    { type: "finish" },
  ];

  it("drops the confirm card and shows the write's result", async () => {
    render([await assemble(APPROVED_AND_RAN)], false);
    const text = visibleText();

    expect(text).not.toContain("Approve this action before it runs?");
    // An ordinary tool result now — no custom payload renders this.
    expect(text).toContain("Completed");
  });

  it("distinguishes denied from never-ran, which used to be one flag", async () => {
    render([await assemble(DENIED)], false);
    expect(visibleText()).toContain("Denied");

    // A call that was approved but whose turn ended before it produced
    // anything is a different thing, and says so.
    const abandoned: UIMessageChunk[] = [
      ...SUSPENDED_TURN,
      { type: "tool-approval-response", approvalId: APPROVAL_ID, approved: true },
    ];
    render([await assemble(abandoned)], false);
    const text = visibleText();
    expect(text).toContain("Responded");
    expect(text).not.toContain("Denied");
  });

  it("reads a card the person answered no as denied from the answer itself, before anything comes back", async () => {
    // The agent runtime sends the page nothing about a declined call, so the
    // part can stay as answered. The card must not read as an approval on
    // its way.
    const declined: UIMessageChunk[] = [
      ...SUSPENDED_TURN,
      { type: "tool-approval-response", approvalId: APPROVAL_ID, approved: false },
    ];
    const message = await assemble(declined);
    const part = message.parts.filter(isToolPart).find((p) => p.toolCallId === "call-2")!;
    expect(part.state).toBe("approval-responded");
    expect(wasDeclined(part)).toBe(true);

    render([message], false);
    const text = visibleText();
    expect(text).toContain("Denied");
    expect(text).not.toContain("Responded");
  });
});

/* One step, two calls that each need a yes. The runtime asks about the
 * first and leaves the second with its arguments and no card until the
 * first answer has reached it. */
describe("a call waiting its turn behind another call's card", () => {
  const FIRST_ID = APPROVAL_ID.replace("::call-2", "::call-1");
  const TWO_CALLS: UIMessageChunk[] = [
    { type: "start", messageId: "assistant-1" },
    { type: "start-step" },
    { type: "tool-input-start", toolCallId: "call-1", toolName: "gws-mcp__docs_create" },
    { type: "tool-input-available", toolCallId: "call-1", toolName: "gws-mcp__docs_create", input: { title: "First" } },
    { type: "tool-input-start", toolCallId: "call-2", toolName: "gws-mcp__docs_create" },
    { type: "tool-input-available", toolCallId: "call-2", toolName: "gws-mcp__docs_create", input: { title: "Second" } },
    { type: "tool-approval-request", toolCallId: "call-1", approvalId: FIRST_ID },
    // Ends here: one card, and the second call not asked about.
  ];
  const ANSWERED: UIMessageChunk[] = [...TWO_CALLS, { type: "tool-approval-response", approvalId: FIRST_ID, approved: true }];

  /** The badge on each tool card, in order. */
  const badges = () => Array.from(container.querySelectorAll('[data-slot="badge"]')).map((badge) => (badge.textContent ?? "").trim());
  const notice = () => container.querySelector('[data-testid="run-interrupted"]');
  const part = (message: PlaygroundMessage, id: string) => message.parts.filter(isToolPart).find((p) => p.toolCallId === id)!;

  it("reads Pending, not Interrupted, while the other card waits for its answer", async () => {
    const message = await assemble(TWO_CALLS);
    expect(part(message, "call-2").state).toBe("input-available");
    render([message], true);

    expect(badges()).toEqual(["Awaiting Approval", "Pending"]);
    expect(notice()).toBeNull();
    // One card to answer, on the call that was asked about.
    expect(container.querySelectorAll("div.rounded-2xl").length).toBe(1);
    expect(waitsItsTurn(message, part(message, "call-2"), false)).toBe(true);
  });

  it("still reads Pending once the card is answered and the answer is on its way", async () => {
    const message = await assemble(ANSWERED);
    // The page holds the step open until the answer is posted.
    render([message], true);
    expect(badges()).toEqual(["Responded", "Pending"]);
    expect(notice()).toBeNull();
  });

  it("and while the response to that answer is streaming", async () => {
    const message = await assemble(ANSWERED);
    render([message], false, STREAMING);
    expect(badges()).toEqual(["Responded", "Pending"]);
    expect(notice()).toBeNull();
  });

  it("reads Interrupted, with the notice, only when the step really is over: nothing waiting, nothing on its way, nothing streaming", async () => {
    const message = await assemble(ANSWERED);
    render([message], false);
    expect(badges()).toEqual(["Responded", "Interrupted"]);
    expect(notice()).not.toBeNull();
  });

  it("a call with no card beside it is not waiting: an in-flight call alone keeps its own word", async () => {
    const alone: UIMessageChunk[] = TWO_CALLS.slice(0, 6);
    const message = await assemble(alone);
    for (const stepOpen of [true, false]) {
      expect(waitsItsTurn(message, part(message, "call-1"), stepOpen)).toBe(false);
      expect(waitsItsTurn(message, part(message, "call-2"), stepOpen)).toBe(false);
    }
    // Streaming, it is Running. Settled, its result never came.
    render([message], false, STREAMING);
    expect(badges()).toEqual(["Running", "Running"]);
    render([message], false);
    expect(badges()).toEqual(["Interrupted", "Interrupted"]);
  });

  it("only a call still in flight can be waiting: the asked, the answered, and the finished are not", async () => {
    const message = await assemble(ANSWERED);
    expect(waitsItsTurn(message, part(message, "call-1"), true)).toBe(false);
    const asked = await assemble(TWO_CALLS);
    expect(waitsItsTurn(asked, part(asked, "call-1"), true)).toBe(false);
    const done = await assemble([...ANSWERED, { type: "tool-output-available", toolCallId: "call-2", output: {} }]);
    expect(waitsItsTurn(done, part(done, "call-2"), true)).toBe(false);
  });
});

describe("internal tool cards wear human labels (SCRUM-100)", () => {
  /** A first-message turn as the runtime actually emits it: the agent checks
   * the account, finds nothing connected, and asks. These two internal ids
   * used to be the first things a brand-new user ever saw in the thread. */
  const INTERNAL_TURN: UIMessageChunk[] = [
    { type: "start", messageId: "assistant-3" },
    { type: "start-step" },
    { type: "tool-input-start", toolCallId: "call-a", toolName: "list_connected_accounts" },
    {
      type: "tool-input-available",
      toolCallId: "call-a",
      toolName: "list_connected_accounts",
      input: {},
    },
    { type: "tool-output-available", toolCallId: "call-a", output: { plan: "free" } },
    { type: "tool-input-start", toolCallId: "call-b", toolName: "request_connection" },
    {
      type: "tool-input-available",
      toolCallId: "call-b",
      toolName: "request_connection",
      input: { service: "google-workspace" },
    },
    { type: "tool-output-available", toolCallId: "call-b", output: { ok: true } },
    { type: "finish-step" },
    { type: "finish" },
  ];

  it("shows what happened, never the internal id", async () => {
    render([await assemble(INTERNAL_TURN)], false);
    const text = visibleText();

    // Both directions (present AND absent): the label alone could render
    // beside a raw id and this would still look fixed at a glance.
    expect(text).toContain("Checking your connected accounts");
    expect(text).toContain("Asking for a connection");
    expect(text).not.toContain("list_connected_accounts");
    expect(text).not.toContain("request_connection");
  });

  it("connector cards keep the literal name and the service mark", async () => {
    // The ruled split, pinned at the DOM: humanising is for the gateway's own
    // plumbing only. A user auditing what the agent touched reads the exact
    // connector tool name, and the brand mark stays.
    render([await assemble(SUSPENDED_TURN)], true);
    expect(visibleText()).toContain("gmail_search");
    expect(
      container.querySelector('img[src*="/icons/services/gmail"]')
    ).not.toBeNull();
  });

  it("internal cards wear their own glyph, not the generic wrench", async () => {
    // First prove the selector can see a wrench at all, on a card that should
    // have one: an unmapped, unbranded tool. A selector that matches nothing
    // would make the absence assertion below pass vacuously.
    const UNKNOWN_TOOL_TURN: UIMessageChunk[] = [
      { type: "start", messageId: "assistant-4" },
      { type: "start-step" },
      // A name NOTHING maps: echo gained a real entry with SCRUM-188, which
      // broke this control silently — the wrench specimen must stay unmapped.
      { type: "tool-input-start", toolCallId: "call-c", toolName: "mystery_tool" },
      {
        type: "tool-input-available",
        toolCallId: "call-c",
        toolName: "mystery_tool",
        input: { text: "hi" },
      },
      { type: "tool-output-available", toolCallId: "call-c", output: "hi" },
      { type: "finish-step" },
      { type: "finish" },
    ];
    render([await assemble(UNKNOWN_TOOL_TURN)], false);
    expect(
      container.querySelector("svg.lucide-wrench"),
      "selector cannot see a wrench even where one belongs - fix the selector before trusting the next assertion"
    ).not.toBeNull();

    render([await assemble(INTERNAL_TURN)], false);
    expect(container.querySelector("svg.lucide-wrench")).toBeNull();
    // And no borrowed brand mark either: internal tools have no service.
    expect(container.querySelector('img[src*="/icons/services/"]')).toBeNull();
  });
});

/* SCRUM-262: the thinking row. Reasoning parts now reach the client, and
 * each one renders as a collapsed row with a caret that opens the text for
 * that step, remembered while the thread is open. The Running badge and the
 * progress line carry a clock whose hands turn, CSS only, motion-safe. */
const REASONED_TURN: UIMessageChunk[] = [
  { type: "start", messageId: "assistant-2" },
  { type: "start-step" },
  { type: "reasoning-start", id: "r1" },
  { type: "reasoning-delta", id: "r1", delta: "The inbox has two threads worth a reply; " },
  { type: "reasoning-delta", id: "r1", delta: "the rest is newsletters." },
  { type: "reasoning-end", id: "r1" },
  { type: "text-start", id: "t2" },
  { type: "text-delta", id: "t2", delta: "Two threads need you today." },
  { type: "text-end", id: "t2" },
  { type: "finish-step" },
  { type: "finish", finishReason: "stop" } as UIMessageChunk,
];

describe("the thinking row (SCRUM-262)", () => {
  it("collapses the reasoning by default and opens it from the caret, per step", async () => {
    const message = await assemble(REASONED_TURN);
    render([message], false);
    expect(visibleText()).toContain("Two threads need you today.");
    expect(visibleText()).not.toContain("newsletters");

    const caret = container.querySelector<HTMLButtonElement>('[data-testid="thinking-caret"]');
    expect(caret).not.toBeNull();
    expect(caret!.getAttribute("aria-expanded")).toBe("false");
    act(() => caret!.click());
    expect(caret!.getAttribute("aria-expanded")).toBe("true");
    expect(visibleText()).toContain("The inbox has two threads worth a reply; the rest is newsletters.");

    // Re-rendering the same thread keeps the step open: the choice is
    // remembered while the thread is on screen.
    render([message], false);
    expect(container.querySelector('[data-testid="thinking-caret"]')!.getAttribute("aria-expanded")).toBe("true");
  });

  it("renders no row at all for a step whose reasoning came back empty", async () => {
    const message = await assemble([
      { type: "start", messageId: "assistant-3" },
      { type: "start-step" },
      { type: "reasoning-start", id: "r2" },
      { type: "reasoning-end", id: "r2" },
      { type: "text-start", id: "t3" },
      { type: "text-delta", id: "t3", delta: "Done." },
      { type: "text-end", id: "t3" },
      { type: "finish-step" },
      { type: "finish", finishReason: "stop" } as UIMessageChunk,
    ]);
    render([message], false);
    expect(container.querySelector('[data-testid="thinking-caret"]')).toBeNull();
  });

  it("gives a Running tool card a clock whose hands turn, and a finished one none", async () => {
    const running = await assemble([
      { type: "start", messageId: "assistant-4" },
      { type: "start-step" },
      { type: "tool-input-start", toolCallId: "call-9", toolName: "gws-mcp__gmail_search" },
      { type: "tool-input-available", toolCallId: "call-9", toolName: "gws-mcp__gmail_search", input: {} },
    ]);
    // Live, not settled: with the stream closed an in-flight card says
    // Interrupted (SCRUM-234) and wears no clock, which is right.
    act(() => {
      root.render(
        <MessageList
          awaitingConfirm={false}
          busy
          comments={{}}
          erroredIds={new Set()}
          feedback={{}}
          lastMessageComplete={false}
          messages={[running]}
          onCommentChange={() => {}}
          onDecide={onDecide}
          onRate={() => {}}
          onRegenerate={() => {}}
          onSendComment={() => {}}
        />
      );
    });
    const hands = container.querySelector('[data-testid="clock-hands"]');
    expect(hands).not.toBeNull();
    expect(hands!.getAttribute("class") ?? "").toContain("motion-safe:");

    const finished = await assemble(SUSPENDED_TURN.slice(0, 5));
    render([finished], false);
    expect(container.querySelector('[data-testid="clock-hands"]')).toBeNull();
  });
});
