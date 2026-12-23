import { beforeEach, describe, expect, it, vi } from "vitest";

const create = vi.fn();
vi.mock("stripe", () => ({
  default: class {
    customers = { create };
  },
}));
vi.mock("@datatorag-mcp/config", () => ({ getEnv: () => ({ STRIPE_API_KEY: "test-key" }) }));

import { ensureStripeCustomer } from "./stripe";

const USER = "11111111-1111-1111-1111-111111111111";

beforeEach(() => {
  create.mockReset().mockResolvedValue({ id: "cus_new" });
});

describe("ensureStripeCustomer", () => {
  it("creates under one idempotency key per user, so two clicks make one customer", async () => {
    const id = await ensureStripeCustomer({ userId: USER, email: "u@example.com", existingId: null });
    expect(id).toBe("cus_new");
    expect(create).toHaveBeenCalledWith(
      { email: "u@example.com", metadata: { user_id: USER } },
      { idempotencyKey: `customer-${USER}` }
    );
  });

  it("returns the customer the user already has", async () => {
    expect(await ensureStripeCustomer({ userId: USER, email: "u@example.com", existingId: "cus_1" })).toBe("cus_1");
    expect(create).not.toHaveBeenCalled();
  });
});
