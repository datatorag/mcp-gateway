// @vitest-environment jsdom

/**
 * Does approving a gated write actually SEND the decision?
 *
 * Recording a decision and delivering it are two different things, and only one
 * of them is visible. `addToolApprovalResponse` rewrites the tool part in place,
 * so the card flips to "Responded", the confirm buttons disappear and the
 * composer unlocks — the UI looks exactly like a successful approval whether or
 * not a single byte left the browser. The suspended run on the server just
 * never resumes, and the write the user said yes to never happens.
 *
 * The thing that turns the recorded decision into a request is one line of
 * `useChat` configuration — `sendAutomaticallyWhen`. Nothing type-checks it:
 * it is optional, so deleting it compiles, builds, renders and passes every
 * other test in this repo. That is precisely why it is worth a test of its own,
 * and why this one asserts on the OUTGOING REQUEST rather than on any state the
 * component holds.
 *
 * So: mount the real container (the only place that knows about `useChat`),
 * serve it a real suspended turn over a stubbed `fetch`, click Approve, and
 * demand that a second POST goes out carrying that decision.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { UIMessageChunk } from "ai";

import { APPROVAL_NOT_TAKEN, Playground, RATE_LIMITED, TOO_MANY_ANSWERS, type PlaygroundHandle } from "./playground";
import { GENERIC_ERROR, type PlaygroundMessage } from "./playground-presentation";
import { agentCapTitle } from "./agent-cap-copy";
import {
  APPROVAL_ROOM_FULL_ERROR, NO_NEW_ANSWER_ERROR, TOO_MANY_ANSWERS_ERROR, TOO_MANY_ANSWER_REQUESTS_ERROR,
} from "@/gateway/playground/quota-headers";

/** In the shape the server mints one — a credential, relayed byte for byte. */
const APPROVAL_ID =
  "Zm9vYmFyYmF6cXV4MTIzNA~x9Kj-_2QlZ0nT4pRs6VbWc8dYeAfGhIjKlMnOpQrStU::call-1";

const WRITE_TOOL = "gws-mcp__docs_create";

/** A turn that stops at the gated write. No `finish-step`, no `finish` — that
 * is what a suspended turn looks like on the wire, not an incomplete fixture. */
const SUSPENDED_TURN: UIMessageChunk[] = [
  { type: "start", messageId: "assistant-1" },
  { type: "start-step" },
  { type: "tool-input-start", toolCallId: "call-1", toolName: WRITE_TOOL },
  {
    type: "tool-input-available",
    toolCallId: "call-1",
    toolName: WRITE_TOOL,
    input: { title: "Q3 report" },
  },
  { type: "tool-approval-request", toolCallId: "call-1", approvalId: APPROVAL_ID },
];

/** The resume leg: the write runs and the turn ends normally. */
const RESUMED_TURN: UIMessageChunk[] = [
  { type: "start", messageId: "assistant-1" },
  { type: "start-step" },
  {
    type: "tool-output-available",
    toolCallId: "call-1",
    output: { url: "https://docs.example/1" },
  },
  { type: "finish-step" },
  { type: "finish" },
];

function sseResponse(chunks: UIMessageChunk[]): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
      }
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

/* -------------------------------------------------------------------------- */

let container: HTMLDivElement;
let root: Root;
let handle: PlaygroundHandle | null;
/** Every request body the component posted, parsed. THE assertion surface. */
let posted: Array<Record<string, unknown>>;
/** What the server answers each chat post with, in order. Past the end, the
 * resume leg. */
let turns: UIMessageChunk[][];
/** A chat post the server refuses, by its place in the order of posts. */
let refusals: Record<number, { status: number; body: unknown }>;

const fetchMock = vi.fn();

/** Let queued microtasks and stream reads settle inside act(). */
async function settle(): Promise<void> {
  for (let i = 0; i < 40; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

function buttonLabelled(label: string): HTMLButtonElement {
  const match = Array.from(container.querySelectorAll("button")).find((el) =>
    (el.textContent ?? "").includes(label)
  );
  if (!match) {
    throw new Error(
      `no button labelled ${JSON.stringify(label)} — rendered: ${(
        container.textContent ?? ""
      ).replace(/\s+/g, " ")}`
    );
  }
  return match;
}

beforeEach(() => {
  posted = [];
  turns = [SUSPENDED_TURN];
  refusals = {};
  fetchMock.mockReset();
  fetchMock.mockImplementation((url: unknown, init?: RequestInit) => {
    // The meter (SCRUM-94) reads these two on mount and after each turn;
    // they are not chat traffic and must not be counted as turns.
    const target = String(url);
    if (target.includes("/api/playground/quota")) {
      return Promise.resolve(
        new Response(
          JSON.stringify({ runsUsed: 0, runsCap: 25, runsRemaining: 25 }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
      );
    }
    if (target.includes("/api/connections")) {
      return Promise.resolve(
        new Response(JSON.stringify({ accounts: [], connections: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      );
    }
    posted.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
    const refusal = refusals[posted.length - 1];
    if (refusal) {
      return Promise.resolve(new Response(JSON.stringify(refusal.body), { status: refusal.status, headers: { "content-type": "application/json" } }));
    }
    return Promise.resolve(sseResponse(turns[posted.length - 1] ?? RESUMED_TURN));
  });
  vi.stubGlobal("fetch", fetchMock);
  // jsdom has neither, and the vendored conversation/scroll components use both.
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  Element.prototype.scrollIntoView ??= () => {};
  Element.prototype.scrollTo ??= () => {};

  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  handle = null;
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function mount(initialMessages?: PlaygroundMessage[]): void {
  act(() => {
    root.render(
      <Playground
        accounts={[]}
        connectionsLoaded
        hasConnectedAccount
        initialMessages={initialMessages}
        prompts={[{ id: "a", text: "do a thing" }]}
        ref={(instance: PlaygroundHandle | null) => {
          handle = instance;
        }}
      />
    );
  });
}

async function mountAndSuspend(): Promise<void> {
  mount();

  act(() => {
    handle?.runPrompt("create the doc");
  });
  await settle();

  // Precondition, not the assertion: the turn really did suspend, and the user
  // really is looking at a confirm card.
  expect(posted).toHaveLength(1);
  expect(buttonLabelled("Approve & run")).toBeTruthy();
}

/** The decision as it appears on the wire: the tool part moved to
 * `approval-responded`, on the last assistant message. */
function approvalPartsIn(body: Record<string, unknown>): Array<Record<string, unknown>> {
  const messages = (body.messages ?? []) as Array<{ parts?: unknown[] }>;
  return messages
    .flatMap((message) => (Array.isArray(message.parts) ? message.parts : []))
    .filter(
      (part): part is Record<string, unknown> =>
        (part as { state?: unknown })?.state === "approval-responded"
    );
}

describe("delivering the user's decision on a gated write", () => {
  it("POSTs the approval, rather than only recording it in the UI", async () => {
    await mountAndSuspend();

    act(() => {
      buttonLabelled("Approve & run").click();
    });
    await settle();

    // The whole point. Recording the decision is not delivering it; without
    // `sendAutomaticallyWhen` this stays at 1 and the suspended run is stranded
    // on the server while the UI shows a perfectly happy conversation.
    // Counted as CHAT posts, not raw fetches — the meter's quota/connections
    // reads share the same global fetch and are filtered out above.
    expect(posted).toHaveLength(2);

    const approvals = approvalPartsIn(posted[1]!);
    expect(approvals).toHaveLength(1);
    expect(approvals[0]!.approval).toMatchObject({ id: APPROVAL_ID, approved: true });
    // Strict identity: the id is an HMAC-bearing credential, so a UI that
    // re-encoded or rebuilt it would post something the server answers 403 to.
    expect((approvals[0]!.approval as { id: string }).id).toBe(APPROVAL_ID);
  });

  it("POSTs a denial too, so the suspended run is closed out rather than left open", async () => {
    await mountAndSuspend();

    act(() => {
      buttonLabelled("Deny").click();
    });
    await settle();

    expect(posted).toHaveLength(2);
    const approvals = approvalPartsIn(posted[1]!);
    expect(approvals).toHaveLength(1);
    expect(approvals[0]!.approval).toMatchObject({ id: APPROVAL_ID, approved: false });
  });
});

/* One step, two calls that each need a yes. The agent runtime asks about
 * them one after another: the first response carries one approval request
 * and leaves the second call with its arguments and nothing else. The
 * answer to the first has to be posted for the second to be asked about at
 * all. */
describe("a step holding two calls that each need a yes", () => {
  const SECOND_ID = APPROVAL_ID.replace("::call-1", "::call-2");

  /** Both calls arrive, and the runtime asks about the first. */
  const TWO_CALLS: UIMessageChunk[] = [
    { type: "start", messageId: "assistant-1" },
    { type: "start-step" },
    { type: "tool-input-start", toolCallId: "call-1", toolName: WRITE_TOOL },
    { type: "tool-input-available", toolCallId: "call-1", toolName: WRITE_TOOL, input: { title: "First" } },
    { type: "tool-input-start", toolCallId: "call-2", toolName: WRITE_TOOL },
    { type: "tool-input-available", toolCallId: "call-2", toolName: WRITE_TOOL, input: { title: "Second" } },
    { type: "tool-approval-request", toolCallId: "call-1", approvalId: APPROVAL_ID },
  ];
  /** The first answer's leg: the runtime now asks about the second, and
   * sends no result for the first yet. */
  const ASKS_SECOND: UIMessageChunk[] = [
    { type: "start", messageId: "assistant-1" },
    { type: "tool-approval-request", toolCallId: "call-2", approvalId: SECOND_ID },
    { type: "finish" },
  ];
  /** The second answer's leg: both results, and the closing words. */
  const BOTH_RAN: UIMessageChunk[] = [
    { type: "start", messageId: "assistant-1" },
    { type: "tool-output-available", toolCallId: "call-1", output: { url: "https://docs.example/1" } },
    { type: "tool-output-available", toolCallId: "call-2", output: { url: "https://docs.example/2" } },
    { type: "finish-step" },
    { type: "start-step" },
    { type: "text-start", id: "t1" },
    { type: "text-delta", id: "t1", delta: "Both are created." },
    { type: "text-end", id: "t1" },
    { type: "finish-step" },
    { type: "finish" },
  ];

  const badges = () => Array.from(container.querySelectorAll('[data-slot="badge"]')).map((badge) => (badge.textContent ?? "").trim());
  const notice = () => container.querySelector('[data-testid="run-interrupted"]');
  const approveButtons = () => Array.from(container.querySelectorAll("button")).filter((el) => (el.textContent ?? "").includes("Approve & run"));

  async function open(): Promise<void> {
    turns = [TWO_CALLS, ASKS_SECOND, BOTH_RAN];
    mount();
    act(() => {
      handle?.runPrompt("create two docs");
    });
    await settle();
    expect(posted).toHaveLength(1);
  }

  it("shows one card, and the other call as waiting its turn, not as interrupted", async () => {
    await open();
    expect(approveButtons()).toHaveLength(1);
    expect(badges()).toEqual(["Awaiting Approval", "Pending"]);
    expect(notice()).toBeNull();
  });

  it("POSTs the first answer when it is given, though the second call has not been asked about", async () => {
    await open();
    act(() => {
      buttonLabelled("Approve & run").click();
    });
    await settle();

    // The whole point: without this post the second call is never asked
    // about, and the write the person approved never runs.
    expect(posted).toHaveLength(2);
    expect(approvalPartsIn(posted[1]!).map((part) => (part.approval as { id: string }).id)).toEqual([APPROVAL_ID]);
    // The page now shows the second call's card, and no interruption.
    expect(approveButtons()).toHaveLength(1);
    expect(badges()).toEqual(["Responded", "Awaiting Approval"]);
    expect(notice()).toBeNull();
  });

  it("POSTs the second answer once, and the step ends with both results", async () => {
    await open();
    act(() => {
      buttonLabelled("Approve & run").click();
    });
    await settle();
    act(() => {
      buttonLabelled("Approve & run").click();
    });
    await settle();

    // One post for the message and one for each answer, never two for one.
    expect(posted).toHaveLength(3);
    expect(approvalPartsIn(posted[2]!).map((part) => (part.approval as { id: string }).id)).toEqual([APPROVAL_ID, SECOND_ID]);
    expect(badges()).toEqual(["Completed", "Completed"]);
    expect(approveButtons()).toHaveLength(0);
    expect(notice()).toBeNull();
    expect(container.textContent).toContain("Both are created.");
  });

  it("POSTs a denial of the first the same way", async () => {
    await open();
    act(() => {
      buttonLabelled("Deny").click();
    });
    await settle();

    expect(posted).toHaveLength(2);
    expect(approvalPartsIn(posted[1]!)[0]!.approval).toMatchObject({ id: APPROVAL_ID, approved: false });
    // Declined reads as declined from the answer the page gave.
    expect(badges()).toEqual(["Denied", "Awaiting Approval"]);
  });
});

/* The server can refuse the post that carries an answer. Each refusal says
 * which it is, and the page shows one sentence for it. Whichever it was, the
 * page comes to rest the same way: the answer was posted once and is not
 * posted again, the card reads as answered with nothing left to press on
 * it, and the composer is open for a new message. */
describe("an answer the server refuses", () => {
  const bubble = () => (container.textContent ?? "").replace(/\s+/g, " ");
  /** Every sentence the page has for a refused post. */
  const SENTENCES = [GENERIC_ERROR, RATE_LIMITED, TOO_MANY_ANSWERS, APPROVAL_NOT_TAKEN];

  /** The person approves the one waiting card, and the server refuses that
   * post. Hands back the page as it has come to rest. */
  async function approveAndBeRefused(refusal: { status: number; body: unknown }) {
    refusals = { 1: refusal };
    await mountAndSuspend();
    act(() => {
      buttonLabelled("Approve & run").click();
    });
    await settle();
    await settle();
    const buttons = Array.from(container.querySelectorAll("button")).map((el) => (el.textContent ?? "").trim());
    return {
      posts: posted.length,
      shown: SENTENCES.filter((sentence) => bubble().includes(sentence)),
      badges: Array.from(container.querySelectorAll('[data-slot="badge"]')).map((badge) => (badge.textContent ?? "").trim()),
      canAnswer: buttons.some((label) => label.includes("Approve & run") || label.includes("Deny")),
      interrupted: container.querySelector('[data-testid="run-interrupted"]') !== null,
      composerOpen: Array.from(container.querySelectorAll("textarea")).every((el) => !el.disabled),
      allowancePanel: bubble().includes(agentCapTitle(0)),
    };
  }
  /** The page at rest after a refused answer, showing one sentence. */
  const atRestShowing = (sentence: string) => ({
    posts: 2,
    shown: [sentence],
    badges: ["Responded"],
    canAnswer: false,
    interrupted: false,
    composerOpen: true,
    allowancePanel: false,
  });

  it("for the number of answered cards: the page says so, and says that opening the conversation again clears it", async () => {
    expect(await approveAndBeRefused({ status: 403, body: { error: TOO_MANY_ANSWERS_ERROR } })).toEqual(atRestShowing(TOO_MANY_ANSWERS));
    expect(TOO_MANY_ANSWERS).toBe(
      "This conversation is holding more answered approval cards than one request can carry, so nothing was run. Open the conversation again from your list to clear them, then continue."
    );
  });

  it("because every answer in it was taken before: the general sentence", async () => {
    expect(await approveAndBeRefused({ status: 409, body: { error: NO_NEW_ANSWER_ERROR } })).toEqual(atRestShowing(GENERIC_ERROR));
  });

  /* Two refusals share their status with the request limiter. Each names
   * itself, and the page does not ask for the answer to be sent again: the
   * card is answered and has nothing left to press. It says what to do. */
  it("because the person has too many answer requests in flight: the page says the approval was not taken and how to go on", async () => {
    expect(await approveAndBeRefused({ status: 429, body: { error: TOO_MANY_ANSWER_REQUESTS_ERROR } })).toEqual(atRestShowing(APPROVAL_NOT_TAKEN));
  });

  it("because there was no room to hold the answer: the page says the approval was not taken and how to go on", async () => {
    expect(await approveAndBeRefused({ status: 429, body: { error: APPROVAL_ROOM_FULL_ERROR } })).toEqual(atRestShowing(APPROVAL_NOT_TAKEN));
  });

  it("says, for an approval that was not taken, that nothing ran and to ask again in a new message", () => {
    expect(APPROVAL_NOT_TAKEN).toBe(
      "This approval was not taken, so nothing was run. The card cannot be answered again: wait a moment, then ask for the action again in a new message."
    );
  });

  it("by the request limiter, which names no approval refusal: the page still asks for a wait", async () => {
    expect(await approveAndBeRefused({ status: 429, body: { error: "Too many requests" } })).toEqual(atRestShowing(RATE_LIMITED));
  });

  it("with a 429 whose body cannot be read: the page still asks for a wait", async () => {
    expect(await approveAndBeRefused({ status: 429, body: {} })).toEqual(atRestShowing(RATE_LIMITED));
  });

  it("for an approval that is not the person's: the general sentence", async () => {
    expect(await approveAndBeRefused({ status: 403, body: { error: "approval_not_found" } })).toEqual(atRestShowing(GENERIC_ERROR));
  });

  it("a new message after a refused answer is a new turn: the request ends on the person's message", async () => {
    await approveAndBeRefused({ status: 409, body: { error: NO_NEW_ANSWER_ERROR } });
    act(() => {
      handle?.runPrompt("please try that again");
    });
    await settle();

    expect(posted).toHaveLength(3);
    const messages = posted[2]!.messages as Array<{ role: string }>;
    expect(messages[messages.length - 1]!.role).toBe("user");
    expect(posted[2]!.trigger).toBe("submit-message");
  });
});

/* An answer is posted because the person gave it on this page. A
 * conversation that is opened with an answered card already in it posts
 * nothing: nobody pressed anything here. */
describe("a conversation opened with an answered card in it", () => {
  const held = [
    { id: "user-1", role: "user", parts: [{ type: "text", text: "create two docs" }] },
    {
      id: "assistant-1",
      role: "assistant",
      parts: [
        { type: "step-start" },
        { type: `tool-${WRITE_TOOL}`, toolCallId: "call-1", state: "approval-responded", input: { title: "First" }, approval: { id: APPROVAL_ID, approved: true } },
        { type: `tool-${WRITE_TOOL}`, toolCallId: "call-2", state: "input-available", input: { title: "Second" } },
      ],
    },
  ] as unknown as PlaygroundMessage[];

  it("posts nothing when it opens, and nothing afterwards on its own", async () => {
    mount(held);
    await settle();
    await settle();
    expect(posted).toHaveLength(0);
    // The step is shown for what it is: over, with a way on.
    expect(container.querySelector('[data-testid="run-interrupted"]')).not.toBeNull();
  });

  it("a new message is a new turn: the request ends on the person's message", async () => {
    turns = [RESUMED_TURN];
    mount(held);
    await settle();
    act(() => {
      handle?.runPrompt("are you there?");
    });
    await settle();

    expect(posted).toHaveLength(1);
    const messages = posted[0]!.messages as Array<{ role: string }>;
    expect(messages[messages.length - 1]!.role).toBe("user");
    expect(posted[0]!.trigger).toBe("submit-message");
  });
});
