/**
 * The pages a visitor lands on render when the database does not answer: the
 * tool count is left out, and the status page says it could not read the check.
 */
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it, vi } from "vitest";

const read = vi.hoisted(() =>
  vi.fn(() => {
    throw new Error("connection refused");
  })
);
vi.mock("@/lib/db", () => ({ db: { select: read } }));
// A signed-in visitor: the session cookie is there, so its row is read too.
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => ({ value: "session" }) }) }));
vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  useRouter: () => ({ push: () => {} }),
  useSearchParams: () => new URLSearchParams(),
  notFound: () => {
    throw new Error("notFound");
  },
}));
vi.mock("@/components/navbar", () => ({ Navbar: () => null }));

import HomePage from "./page";
import PricingPage from "./pricing/page";
import StatusPage from "./status/page";

beforeAll(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

const text = (page: ReactElement) => renderToStaticMarkup(page).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

describe("public pages with the database down", () => {
  it("home renders signed out, with no tool count", async () => {
    const html = text(await HomePage());
    expect(read).toHaveBeenCalled();
    expect(html).toContain("Tools across");
    expect(html).not.toMatch(/\d+ tools across|null tools/);
    expect(html).toContain("Sign in to run your own prompt");
  });

  it("pricing renders, with no tool count", async () => {
    const html = text(await PricingPage({}));
    expect(html).toContain("Every tier gets the full gateway");
    expect(html).toContain("Tools across");
    expect(html).not.toMatch(/\d+ tools across|null tools/);
  });

  it("status says the check could not be read, not that none has run", async () => {
    const html = text(await StatusPage());
    expect(html).toContain("The latest check could not be read just now.");
    expect(html).not.toContain("No full check has run yet");
  });
});
