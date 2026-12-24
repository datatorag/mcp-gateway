// @vitest-environment jsdom

/**
 * Disconnect honors the server's answer, on the connection cards and on a
 * service's own page: a refused or unanswered one keeps the account and says
 * so, and the server's note is shown.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ConnectedAccount } from "./types";

const push = vi.hoisted(() => vi.fn());
const capture = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));
vi.mock("posthog-js", () => ({ default: { capture } }));

import { EVENTS } from "@/lib/analytics";
import { useConnections } from "../use-connections";
import { ConnectionCards } from "./connection-cards";
import { ConnectionDetailClient } from "./[service]/client";

const ERROR = "We could not confirm the disconnect. If the account is still listed, try again.";
const NOTE = "Disconnected here. Another DataToRAG user still holds this account.";
const EMAIL = "person@example.com";

const ACCOUNT: ConnectedAccount = {
  id: "a1",
  connectorType: "atlassian",
  label: null,
  accountEmail: EMAIL,
  isDefault: true,
  createdAt: "2026-10-01T00:00:00Z",
  scopes: null,
  connectedAt: "2026-10-01T00:00:00Z",
  scopeStatus: { missing: [], complete: true, services: [] },
};
const { scopes, connectedAt, scopeStatus } = ACCOUNT;
const LEGACY = { id: "c1", service: "atlassian", scopes, connectedAt, scopeStatus };

let held: { accounts: unknown[]; connections: unknown[] };
let lookup: () => Promise<Response>;
let disconnect: () => Promise<Response>;
let container: HTMLDivElement;
let root: Root;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function Cards() {
  return <ConnectionCards connections={useConnections()} />;
}
const SURFACES = [
  ["the connection cards", <Cards key="cards" />],
  ["a service's own page", <ConnectionDetailClient key="page" service="atlassian" connectUrl="/connect" />],
] as const;

async function settle() {
  for (let i = 0; i < 6; i++) await act(async () => new Promise((r) => setTimeout(r, 0)));
}
async function render(element: React.ReactElement) {
  act(() => root.render(element));
  await settle();
}
const button = () => [...container.querySelectorAll("button")].find((b) => /^(Disconnect|\.\.\.)$/.test(b.textContent!));
async function press() {
  act(() => button()!.click());
  await settle();
}

beforeEach(() => {
  vi.clearAllMocks();
  held = { accounts: [ACCOUNT], connections: [] };
  lookup = async () => json({ ...held, launchedServices: ["atlassian"] });
  disconnect = async () => {
    held = { accounts: [], connections: [] };
    return json({ ok: true });
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === "DELETE") return disconnect();
      if (url === "/api/connections") return lookup();
      return json({ tools: [] });
    })
  );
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

describe.each(SURFACES)("disconnect on %s", (_, element) => {
  it.each([
    ["is refused", async () => json({ error: "Too many requests" }, 429)],
    ["gets no answer", async () => Promise.reject(new TypeError("Failed to fetch"))],
  ])("that %s keeps the account, says so, and can be pressed again", async (_why, answer) => {
    disconnect = answer;
    await render(element);
    await press();
    expect(container.textContent).toContain(EMAIL);
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(ERROR);
    expect(button()!.textContent).toBe("Disconnect");
    expect(button()!.disabled).toBe(false);
    expect(capture).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
  });

  it("whose answer was lost after it went through shows the account gone", async () => {
    disconnect = async () => {
      held = { accounts: [], connections: [] };
      throw new TypeError("Failed to fetch");
    };
    await render(element);
    await press();
    expect(container.textContent).not.toContain(EMAIL);
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(ERROR);
  });

  it.each([
    ["an account", { accounts: [ACCOUNT], connections: [] }],
    ["a legacy connection", { accounts: [], connections: [LEGACY] }],
  ])("of %s shows the server's note, and stays where it can be read", async (_what, start) => {
    held = start;
    disconnect = async () => json({ ok: true, note: NOTE });
    await render(element);
    await press();
    expect(container.querySelector('[role="status"]')?.textContent).toBe(NOTE);
    expect(button()).toBeUndefined();
    expect(push).not.toHaveBeenCalled();
  });

  it("that goes through with nothing to say removes the account and shows no message", async () => {
    await render(element);
    await press();
    expect(container.textContent).not.toContain(EMAIL);
    expect(container.querySelector('[role="alert"], [role="status"]')).toBeNull();
  });
});

it("the cards count a disconnect once it went through", async () => {
  await render(SURFACES[0][1]);
  await press();
  expect(capture).toHaveBeenCalledExactlyOnceWith(EVENTS.CONNECTOR_REMOVED, { connector: "atlassian" });
});

it("a service's page goes back to the list after its last account", async () => {
  await render(SURFACES[1][1]);
  await press();
  expect(push).toHaveBeenCalledExactlyOnceWith("/dashboard/connections");
});

it("a service's page stops loading when the lookup gets no answer", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  lookup = async () => Promise.reject(new TypeError("Failed to fetch"));
  await render(SURFACES[1][1]);
  expect(container.textContent).not.toContain("Loading...");
});
