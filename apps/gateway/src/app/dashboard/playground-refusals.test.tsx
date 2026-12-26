// @vitest-environment jsdom

/**
 * What the chat shows for each way the chat route refuses a turn. A status
 * alone does not say which refusal it is, so each pair below shares one.
 *
 * 429 is the run allowance, and also the per-user request limiter in front
 * of every dashboard route. The chat read both as the allowance, so a limiter
 * refusal told the user they had used all 0 of their runs and took the
 * composer away. It is also an answer to an approval card that was not
 * taken, which names itself and has its own sentence.
 *
 * 403 is the agent switched off here, and also an approval that is not this
 * user's. The chat read both as switched off.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { APPROVAL_NOT_TAKEN, CONVERSATION_TOO_LONG, Playground, RATE_LIMITED, type PlaygroundHandle } from "./playground";
import { GENERIC_ERROR } from "./playground-presentation";
import { agentCapTitle } from "./agent-cap-copy";
import { APPROVAL_ROOM_FULL_ERROR, TOO_MANY_ANSWER_REQUESTS_ERROR } from "@/gateway/playground/quota-headers";

let container: HTMLDivElement;
let root: Root;
let handle: PlaygroundHandle | null;
let refusal: { status?: number; body: Record<string, unknown>; headers?: Record<string, string> };

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn((url: unknown) => {
      if (String(url).includes("/api/playground/quota")) {
        return Promise.resolve(
          new Response(JSON.stringify({ runsUsed: 3, runsCap: 25, runsRemaining: 22 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          })
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify(refusal.body), {
          status: refusal.status ?? 429,
          headers: { "content-type": "application/json", ...refusal.headers },
        })
      );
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

async function sendOne(): Promise<string> {
  act(() => {
    root.render(
      <Playground
        accounts={[]}
        connectionsLoaded
        hasConnectedAccount
        prompts={[{ id: "a", text: "do a thing" }]}
        ref={(instance: PlaygroundHandle | null) => {
          handle = instance;
        }}
      />
    );
  });
  act(() => {
    handle?.runPrompt("hello");
  });
  await settle();
  return container.textContent ?? "";
}

describe("a 429 on the chat route", () => {
  it("from the request limiter asks for a wait and keeps the composer", async () => {
    refusal = { body: { error: "Too many requests" }, headers: { "Retry-After": "12" } };
    const text = await sendOne();

    expect(text).toContain(RATE_LIMITED);
    expect(text).not.toContain(agentCapTitle(0));
    expect(text).not.toMatch(/used all/);
    expect(container.querySelector("textarea")).not.toBeNull();
  });

  it("from the run allowance still raises the cap panel, with its cap", async () => {
    refusal = { body: { error: "cap_exceeded", cap: 25 } };
    const text = await sendOne();

    expect(text).toContain(agentCapTitle(25));
    expect(text).not.toContain(RATE_LIMITED);
    expect(container.querySelector("textarea")).toBeNull();
  });

  it("with a body that cannot be read is a wait, not an allowance of zero", async () => {
    refusal = { body: {} };
    const text = await sendOne();
    expect(text).toContain(RATE_LIMITED);
    expect(text).not.toMatch(/used all/);
  });

  it.each([TOO_MANY_ANSWER_REQUESTS_ERROR, APPROVAL_ROOM_FULL_ERROR])(
    "that names an approval not taken (%s) says so, and is neither a wait to send again nor the allowance",
    async (error) => {
      refusal = { body: { error } };
      const text = await sendOne();

      expect(text).toContain(APPROVAL_NOT_TAKEN);
      expect(text).not.toContain(RATE_LIMITED);
      expect(text).not.toContain(agentCapTitle(0));
      expect(container.querySelector("textarea")).not.toBeNull();
    }
  );
});

describe("a 413 on the chat route", () => {
  it("says the conversation is too long and what to do, not to try again", async () => {
    refusal = { status: 413, body: { error: "conversation_too_large" } };
    const text = await sendOne();
    expect(text).toContain(CONVERSATION_TOO_LONG);
    expect(text).not.toContain(GENERIC_ERROR);
  });

  it("names the button that starts one", () => {
    // The rail's button is labeled "New chat" (`agent/thread-list.tsx`).
    expect(CONVERSATION_TOO_LONG).toMatch(/new chat/);
  });
});

describe("a 403 on the chat route", () => {
  it("that says the agent is off hides the chat, without crashing it", async () => {
    refusal = { status: 403, body: { error: "playground_disabled" } };
    // No error boundary here: a render that throws fails this test.
    expect(await sendOne()).toBe("");
  });

  it("for anything else is an error in a chat that stays", async () => {
    refusal = { status: 403, body: { error: "approval_not_found" } };
    const text = await sendOne();
    expect(text).toContain(GENERIC_ERROR);
    expect(container.querySelector("textarea")).not.toBeNull();
  });
});
