/** The Billing page hands on what the server knows of a seat. */
import { describe, expect, it, vi } from "vitest";

const seat = { teams: ["Acme"], hasOwn: true };
const seatOf = vi.fn();
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("@/lib/session", () => ({ getSessionUserId: async () => "u1" }));
vi.mock("@/lib/db", () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ plan: "pro", stripeCustomerId: null }] }) }) }) },
}));
vi.mock("@/gateway/usage/period", () => ({ billingUsage: async () => null }));
vi.mock("@/gateway/billing/seats", () => ({ seatOf }));
vi.mock("@/lib/billing-details", () => ({ loadBillingDetails: vi.fn() }));
vi.mock("./billing-view", () => ({ BillingView: () => null }));

const { default: BillingPage } = await import("./page");

describe("the Billing page", () => {
  it.each([[seat], [undefined]])("is given the seat: %j", async (given) => {
    seatOf.mockResolvedValue(given);
    expect((await BillingPage()).props).toMatchObject({ plan: "pro", hasBillingAccount: false, seat: given });
  });
});
