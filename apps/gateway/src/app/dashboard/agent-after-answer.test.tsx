// @vitest-environment jsdom

/**
 * SCRUM-518: the moment to ask a user to add DataToRAG to their own agent is
 * right after the dashboard Agent's first useful answer, not only in the
 * empty state that disappears the moment a conversation starts. These play a
 * real conversation through the Playground and check when the card comes,
 * when it stays away, and that a dismissal is remembered.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { UIMessageChunk } from "ai";

const captured = vi.hoisted(() => vi.fn());
vi.mock("posthog-js", () => ({ default: { capture: captured } }));

import { Playground, type PlaygroundHandle } from "./playground";
import { AFTER_ANSWER_COPY, AFTER_ANSWER_DISMISSED_KEY, answeredWithTool } from "./agent-after-answer";
import type { PlaygroundMessage } from "./playground-presentation";
import { translatePage } from "@/test-utils/translate-page";

const READ = "gws-mcp__gmail_search";

const TOOL_TURN: UIMessageChunk[] = [
  { type: "start", messageId: "assistant-1" },
  { type: "start-step" },
  { type: "tool-input-start", toolCallId: "c1", toolName: READ },
  { type: "tool-input-available", toolCallId: "c1", toolName: READ, input: { query: "invoices" } },
  { type: "tool-output-available", toolCallId: "c1", output: { messages: 3 } },
  { type: "finish-step" },
  { type: "start-step" },
  { type: "text-start", id: "t1" },
  { type: "text-delta", id: "t1", delta: "You have three invoices." },
  { type: "text-end", id: "t1" },
  { type: "finish-step" },
  { type: "finish" },
];

const TEXT_TURN: UIMessageChunk[] = [
  { type: "start", messageId: "assistant-1" },
  { type: "start-step" },
  { type: "text-start", id: "t1" },
  { type: "text-delta", id: "t1", delta: "Hello there." },
  { type: "text-end", id: "t1" },
  { type: "finish-step" },
  { type: "finish" },
];

let container: HTMLDivElement;
let root: Root;
let handle: PlaygroundHandle | null;
let push: ((chunk: UIMessageChunk | null) => void) | null;
let setupStatus: Record<string, unknown>;
let statusReads: number;

async function settle(): Promise<void> {
  for (let i = 0; i < 12; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function play(chunks: UIMessageChunk[], close = true): Promise<void> {
  for (const chunk of chunks) {
    await act(async () => {
      push?.(chunk);
    });
    await settle();
  }
  if (!close) return;
  await act(async () => {
    push?.(null);
  });
  await settle();
}

function render(layout: "page" | "panel" = "page"): void {
  act(() => {
    root.render(
      <Playground
        accounts={[]}
        connectionsLoaded
        hasConnectedAccount
        layout={layout}
        prompts={[
          { id: "a", text: "first" },
          { id: "b", text: "second" },
          { id: "c", text: "third" },
        ]}
        ref={(instance: PlaygroundHandle | null) => {
          handle = instance;
        }}
      />
    );
  });
}

/** Starts a turn. The empty state's own block reads the status before the
 * first question, so the count starts again here: what is counted is the
 * card's read. */
async function ask(text: string): Promise<void> {
  act(() => {
    handle?.runPrompt(text);
  });
  await settle();
  statusReads = 0;
}

const card = () => container.querySelector('[data-after-answer-card=""]');

beforeEach(() => {
  push = null;
  handle = null;
  statusReads = 0;
  setupStatus = { agentConnected: false, agentClientNames: [] };
  captured.mockClear();
  localStorage.clear();
  vi.stubGlobal(
    "fetch",
    vi.fn((url: unknown) => {
      const u = String(url);
      if (u.includes("/api/playground/quota")) {
        return Promise.resolve(
          new Response(JSON.stringify({ runsUsed: 1, runsCap: 25, runsRemaining: 24 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          })
        );
      }
      if (u.includes("/api/setup/status")) {
        statusReads += 1;
        return Promise.resolve(
          new Response(JSON.stringify(setupStatus), { status: 200, headers: { "content-type": "application/json" } })
        );
      }
      if (!u.includes("/api/playground/chat")) {
        return Promise.resolve(new Response("{}", { status: 200, headers: { "content-type": "application/json" } }));
      }
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          push = (chunk) => {
            if (chunk === null) {
              controller.enqueue(encoder.encode("data: [DONE]\n\n"));
              controller.close();
            } else {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
            }
          };
        },
      });
      return Promise.resolve(new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }));
    })
  );
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  if (!("getAnimations" in Element.prototype)) {
    (Element.prototype as unknown as { getAnimations: () => unknown[] }).getAnimations = () => [];
  }
  Element.prototype.scrollIntoView ??= () => {};
  Element.prototype.scrollTo ??= () => {};
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("the card after the first answer that used a tool (SCRUM-518)", () => {
  it("comes after the answer finishes, below the conversation, as the compact block", async () => {
    render();
    await settle();
    await ask("find my invoices");

    // Mid-answer: the tool has run but the answer is still coming.
    await play(TOOL_TURN.slice(0, 8), false);
    expect(card()).toBeNull();

    await play(TOOL_TURN.slice(8));
    const el = card();
    expect(el).not.toBeNull();
    expect(el!.textContent).toContain(AFTER_ANSWER_COPY.title);
    const block = el!.querySelector('[data-add-to-agent="after_first_answer"]');
    expect(block?.getAttribute("data-layout")).toBe("compact");
    // Below the answer, not above it.
    const answer = Array.from(container.querySelectorAll("*")).find((n) => n.textContent === "You have three invoices.");
    expect(answer).toBeDefined();
    expect(answer!.compareDocumentPosition(el!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(captured).toHaveBeenCalledWith(
      "add_to_agent_shown",
      expect.objectContaining({ placement: "after_first_answer", signed_in: true })
    );
  }, 20_000);

  it("stays for the next turn, and reads the status once", async () => {
    render();
    await settle();
    await ask("find my invoices");
    await play(TOOL_TURN);
    expect(card()).not.toBeNull();
    expect(statusReads).toBe(1);
    act(() => {
      handle?.runPrompt("thanks");
    });
    await settle();
    await play(TEXT_TURN.map((c) => (c.type === "start" ? { ...c, messageId: "assistant-2" } : c)));
    expect(card()).not.toBeNull();
    expect(statusReads).toBe(1);
  }, 20_000);

  it("does not come after an answer with no tool", async () => {
    render();
    await settle();
    await ask("hello");
    await play(TEXT_TURN);
    expect(container.textContent).toContain("Hello there.");
    expect(card()).toBeNull();
  }, 20_000);

  it("does not come once the user has an outside client connected", async () => {
    setupStatus = { agentConnected: true, agentClientName: "Claude", agentClientNames: ["Claude"] };
    render();
    await settle();
    await ask("find my invoices");
    await play(TOOL_TURN);
    expect(statusReads).toBe(1);
    expect(card()).toBeNull();
  }, 20_000);

  it("is dismissed for good in this browser", async () => {
    render();
    await settle();
    await ask("find my invoices");
    await play(TOOL_TURN);
    const dismiss = card()!.querySelector<HTMLButtonElement>(`button[aria-label="${AFTER_ANSWER_COPY.dismiss}"]`);
    expect(dismiss).not.toBeNull();
    act(() => dismiss!.click());
    await settle();
    expect(card()).toBeNull();
    expect(localStorage.getItem(AFTER_ANSWER_DISMISSED_KEY)).toBeTruthy();
    expect(captured).toHaveBeenCalledWith("add_to_agent_dismissed", { placement: "after_first_answer" });

    // A new conversation in the same browser: still gone, and no status read.
    act(() => root.unmount());
    root = createRoot(container);
    render();
    await settle();
    await ask("find my invoices");
    await play(TOOL_TURN);
    expect(card()).toBeNull();
    expect(statusReads).toBe(0);
  }, 20_000);

  it("is the Agent page's only: the panel has no card", async () => {
    render("panel");
    await settle();
    await ask("find my invoices");
    await play(TOOL_TURN);
    expect(card()).toBeNull();
  }, 20_000);

  it("survives a translated page", async () => {
    render();
    await settle();
    await ask("find my invoices");
    for (const chunk of TOOL_TURN) {
      translatePage(container);
      await act(async () => {
        push?.(chunk);
      });
      await settle();
    }
    translatePage(container);
    await act(async () => {
      push?.(null);
    });
    await settle();
    translatePage(container);
    const dismiss = card()?.querySelector<HTMLButtonElement>(`button[aria-label="${AFTER_ANSWER_COPY.dismiss}"]`);
    act(() => dismiss?.click());
    await settle();
    expect(card()).toBeNull();
  }, 20_000);

  it("has no em or en dashes, says agent, and never assistant", () => {
    for (const text of Object.values(AFTER_ANSWER_COPY)) {
      expect(text).not.toMatch(/[–—]/);
      expect(text.toLowerCase()).not.toContain("assistant");
    }
    expect(AFTER_ANSWER_COPY.title).toContain("agent");
  });
});

describe("answeredWithTool", () => {
  const msg = (id: string, role: "user" | "assistant", parts: unknown[]) =>
    ({ id, role, parts }) as unknown as PlaygroundMessage;
  const ran = { type: `tool-${READ}`, toolCallId: "c", state: "output-available", input: {}, output: {} };

  it("is true for a finished answer in which a connector tool ran, in either tool shape", () => {
    expect(answeredWithTool([msg("u", "user", []), msg("a", "assistant", [ran])], true)).toBe(true);
    const dynamic = { type: "dynamic-tool", toolName: READ, toolCallId: "c", state: "output-error", input: {}, errorText: "x" };
    expect(answeredWithTool([msg("a", "assistant", [dynamic])], true)).toBe(true);
  });

  it("is false while that answer is the last one and still streaming", () => {
    expect(answeredWithTool([msg("a", "assistant", [ran])], false)).toBe(false);
    // An earlier answer has finished whatever the last one is doing.
    expect(answeredWithTool([msg("a", "assistant", [ran]), msg("u", "user", []), msg("b", "assistant", [])], false)).toBe(true);
  });

  it("is false for a tool that did not run, and for one of the Agent's own helpers", () => {
    const waiting = { ...ran, state: "approval-requested" };
    expect(answeredWithTool([msg("a", "assistant", [waiting])], true)).toBe(false);
    const helper = { ...ran, type: "tool-request_connection" };
    expect(answeredWithTool([msg("a", "assistant", [helper])], true)).toBe(false);
    expect(answeredWithTool([msg("u", "user", [ran])], true)).toBe(false);
  });
});
