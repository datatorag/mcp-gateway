// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { UsageClient } from "./usage-client";

const ANSWERS: Record<string, unknown> = {
  "/api/usage/summary": { totalCalls: 10, successRate: 0.9, p95LatencyMs: 120 },
  "/api/usage/by-tool": {
    tools: [{ toolName: "gmail_search", connector: "gws", calls: 10, errors: 1, p50: 80, p95: 120, avgSize: 900 }],
  },
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("fetch", vi.fn(async (url: string) => Response.json(ANSWERS[url.split("?")[0]] ?? {})));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("says the success figures are of counted calls, on the card and in the table", async () => {
  act(() => root.render(<UsageClient plan="free" />));
  await vi.waitFor(async () => {
    await act(async () => {}); // applies what has been fetched so far
    expect(container.textContent).toContain("gmail_search");
    expect(container.textContent).toContain("90.0%");
  });
  expect(container.textContent).toContain("Success rate of counted calls90.0%");
  const headers = [...container.querySelectorAll("th")].map((th) => th.textContent);
  expect(headers).toContain("Success % of counted calls");
});
