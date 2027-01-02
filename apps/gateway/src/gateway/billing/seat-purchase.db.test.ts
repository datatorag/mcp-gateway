/**
 * What an owner can do about seats, on a real Postgres with a stand-in for
 * Stripe: who may, what is sent to Stripe and what never is, and that nothing
 * changes here unless Stripe took it.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import Stripe from "stripe";
import { organizationBilling, organizationMembers, users, type Database, type OrganizationRole } from "@datatorag-mcp/db";
import { getTestDb, insertTestUser, isDockerAvailable, stopTestDb } from "@/test-utils/db";
import { seedOrganization } from "@/test-utils/seed-connection";

const SETTINGS = {
  STRIPE_API_KEY: "key",
  STRIPE_SEAT_MONTHLY_PRICE_ID: "price_month",
  STRIPE_SEAT_YEARLY_PRICE_ID: "price_year",
  STRIPE_SEAT_PORTAL_CONFIGURATION_ID: "bpc_team",
  GATEWAY_BASE_URL: "https://gw.example.test",
};
vi.mock("../../lib/posthog-server", () => ({ getPosthog: () => null }));
let sub: Record<string, unknown> & { status: string; items: { data: Record<string, unknown>[] } };
const stripe = {
  customers: { create: vi.fn() },
  subscriptions: { list: vi.fn(), cancel: vi.fn(), retrieve: vi.fn(async () => structuredClone(sub)), update: vi.fn() },
  checkout: { sessions: { list: vi.fn(), expire: vi.fn(), create: vi.fn() } },
  invoices: { createPreview: vi.fn() },
  billingPortal: { sessions: { create: vi.fn() } },
};
vi.mock("../../lib/stripe", () => ({ getStripe: () => stripe }));

const { buySeats, changeSeats, openTeamPortal, previewSeats, seatsForSale } = await import("./seat-purchase");
const { handleStripeEvent } = await import("./webhook-handlers");

const START = Math.floor(Date.now() / 1000) - 1000;
const NOW = new Date();
const AT = Math.floor(NOW.getTime() / 1000);

describe.skipIf(!isDockerAvailable())("an owner's seats", () => {
  let db: Database;
  beforeAll(async () => {
    db = await getTestDb();
  }, 120_000);
  afterAll(async () => {
    vi.unstubAllEnvs();
    await stopTestDb();
  });
  beforeEach(() => {
    vi.clearAllMocks();
    for (const [name, value] of Object.entries(SETTINGS)) vi.stubEnv(name, value);
    stripe.customers.create.mockImplementation(async () => ({ id: `cus_${randomUUID()}` }));
    stripe.subscriptions.list.mockResolvedValue({ data: [] });
    stripe.checkout.sessions.list.mockResolvedValue({ data: [] });
    stripe.checkout.sessions.expire.mockResolvedValue({});
    stripe.checkout.sessions.create.mockResolvedValue({ url: "https://checkout.stripe.com/c/1" });
    stripe.billingPortal.sessions.create.mockResolvedValue({ url: "https://billing.stripe.com/p/1" });
    stripe.subscriptions.update.mockImplementation(async (_id: string, change: { items: { quantity: number }[] }) => {
      sub.items.data[0].quantity = change.items[0].quantity;
      return sub;
    });
    stripe.invoices.createPreview.mockResolvedValue({ amount_due: 1234, currency: "usd" });
  });

  async function team(people = 2) {
    const organizationId = await seedOrganization(db);
    const add = async (role: OrganizationRole) => {
      const userId = await insertTestUser(db);
      await db.insert(organizationMembers).values({ organizationId, userId, role });
      return userId;
    };
    const owner = await add("owner");
    const others: string[] = [];
    for (let i = 1; i < people; i++) others.push(await add(i === 1 ? "admin" : "member"));
    return { organizationId, owner, others };
  }
  const billing = async (organizationId: string) =>
    (await db.select().from(organizationBilling).where(eq(organizationBilling.organizationId, organizationId)))[0];
  const planOf = async (userId: string) => (await db.select().from(users).where(eq(users.id, userId)))[0].plan;

  /** A team that pays for `seats`, as it is after Stripe's event. */
  async function paying(seats: number, people = 2) {
    const t = await team(people);
    const customer = `cus_${randomUUID()}`;
    await db.insert(organizationBilling).values({ organizationId: t.organizationId, stripeCustomerId: customer });
    sub = {
      id: `sub_${randomUUID()}`,
      customer,
      status: "active",
      cancel_at: null,
      cancel_at_period_end: false,
      metadata: { organization_id: t.organizationId },
      items: {
        data: [
          {
            id: "si_1",
            quantity: seats,
            current_period_start: START,
            current_period_end: START + 31 * 24 * 60 * 60,
            price: { id: "price_month", unit_amount: 500, recurring: { interval: "month" } },
          },
        ],
      },
    };
    await event();
    return { ...t, customer };
  }
  const event = () =>
    handleStripeEvent(db, {
      id: `evt_${randomUUID()}`,
      type: "customer.subscription.updated",
      data: { object: structuredClone(sub) },
    } as unknown as Stripe.Event);

  it.each(Object.keys(SETTINGS).filter((name) => name !== "GATEWAY_BASE_URL"))("nothing is for sale without %s", async (name) => {
    const t = await paying(2);
    vi.clearAllMocks();
    vi.stubEnv(name, "");
    const who = { organizationId: t.organizationId, actorId: t.owner };
    expect(seatsForSale()).toBe(false);
    expect(await buySeats(db, { ...who, seats: 2, interval: "monthly" })).toEqual({ refused: "seats_off" });
    expect(await previewSeats(db, { ...who, from: 2, to: 3 })).toEqual({ refused: "seats_off" });
    expect(await changeSeats(db, { ...who, from: 2, to: 3, at: AT })).toEqual({ refused: "seats_off" });
    expect(await openTeamPortal(db, who)).toEqual({ refused: "seats_off" });
    expect(stripe.subscriptions.retrieve).not.toHaveBeenCalled();
  });

  it("only the owner may do any of it", async () => {
    const t = await paying(3, 3);
    vi.clearAllMocks();
    const [admin, member] = t.others;
    for (const [actorId, refused] of [[admin, "owner_only"], [member, "owner_only"], [await insertTestUser(db), "not_found"]] as const) {
      const who = { organizationId: t.organizationId, actorId };
      expect(await buySeats(db, { ...who, seats: 3, interval: "monthly" })).toEqual({ refused });
      expect(await previewSeats(db, { ...who, from: 3, to: 4 })).toEqual({ refused });
      expect(await changeSeats(db, { ...who, from: 3, to: 4, at: AT })).toEqual({ refused });
      expect(await openTeamPortal(db, who)).toEqual({ refused });
    }
    expect(stripe.subscriptions.retrieve).not.toHaveBeenCalled();
    expect(stripe.billingPortal.sessions.create).not.toHaveBeenCalled();
  });

  describe("buying", () => {
    it.each([["monthly", "price_month"], ["yearly", "price_year"]])("%s: the team's own customer, and nobody named to Stripe", async (interval, price) => {
      const { organizationId, owner } = await team(2);
      const email = `owner-${randomUUID()}@example.test`;
      await db.update(users).set({ email }).where(eq(users.id, owner));
      // The row is there before anything that can lead to an event.
      stripe.checkout.sessions.create.mockImplementation(async () => {
        expect(await billing(organizationId)).toMatchObject({ seats: 0, stripeSubscriptionId: null });
        return { url: "https://checkout.stripe.com/c/1" };
      });
      expect(await buySeats(db, { organizationId, actorId: owner, seats: 4, interval })).toEqual({ url: "https://checkout.stripe.com/c/1" });
      const { stripeCustomerId } = await billing(organizationId);
      expect(await stripe.customers.create.mock.results[0].value).toEqual({ id: stripeCustomerId });
      const [sent] = stripe.checkout.sessions.create.mock.calls[0];
      expect(sent).toMatchObject({
        mode: "subscription",
        customer: stripeCustomerId,
        line_items: [{ price, quantity: 4 }],
        subscription_data: { metadata: { organization_id: organizationId } },
        success_url: `https://gw.example.test/dashboard/team?seats=${organizationId}`,
      });
      expect(stripe.customers.create.mock.calls[0][0]).toEqual({ email, metadata: { organization_id: organizationId } });
      expect(sent).not.toHaveProperty("client_reference_id");
      expect(JSON.stringify([stripe.customers.create.mock.calls, sent])).not.toContain(owner);
      const [person] = await db.select().from(users).where(eq(users.id, owner));
      expect(person).toMatchObject({ stripeCustomerId: null, plan: "free" });
    });

    it.each([1, 26, 2.5, "3", null, undefined, NaN])("refuses %s seats for two people", async (seats) => {
      const { organizationId, owner } = await team(2);
      expect(await buySeats(db, { organizationId, actorId: owner, seats, interval: "monthly" })).toEqual({ refused: "bad_seats" });
      expect(stripe.customers.create).not.toHaveBeenCalled();
    });

    it("refuses an interval there is no price for", async () => {
      const { organizationId, owner } = await team(2);
      expect(await buySeats(db, { organizationId, actorId: owner, seats: 2, interval: "portal" })).toEqual({ refused: "bad_seats" });
    });

    it("refuses a team that pays, also when its event is not here yet", async () => {
      const t = await paying(2);
      const ask = { organizationId: t.organizationId, actorId: t.owner, seats: 2, interval: "monthly" };
      expect(await buySeats(db, ask)).toEqual({ refused: "has_seats" });
      await db.update(organizationBilling).set({ status: null, seats: 0 }).where(eq(organizationBilling.organizationId, t.organizationId));
      stripe.subscriptions.list.mockResolvedValue({ data: [{ status: "active" }] });
      expect(await buySeats(db, ask)).toEqual({ refused: "has_seats" });
      expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
    });

    it("closes a page for paying left open before it asks whether the team pays, also when that one was just paid", async () => {
      const t = await team(2);
      const ask = { organizationId: t.organizationId, actorId: t.owner, seats: 2, interval: "monthly" };
      stripe.checkout.sessions.list.mockResolvedValue({ data: [{ id: "cs_old" }] });
      stripe.checkout.sessions.expire.mockRejectedValue(
        new Stripe.errors.StripeInvalidRequestError({ type: "invalid_request_error", message: "complete", statusCode: 400 })
      );
      stripe.subscriptions.list.mockImplementation(async () => {
        expect(stripe.checkout.sessions.expire).toHaveBeenCalled();
        return { data: [{ id: "sub_new", status: "active" }] };
      });
      expect(await buySeats(db, ask)).toEqual({ refused: "has_seats" });
      expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
    });

    it.each([
      ["a page for paying cannot be closed, and nothing is paid yet", true, []],
      ["a page for paying cannot be closed, and its payment is going through", true, [{ id: "sub_new", status: "incomplete" }]],
      ["a first payment is going through", false, [{ id: "sub_new", status: "incomplete" }]],
    ])("opens no second page for paying when %s", async (_what, refuses, data) => {
      const t = await team(2);
      stripe.checkout.sessions.list.mockResolvedValue({ data: [{ id: "cs_old" }] });
      if (refuses) {
        stripe.checkout.sessions.expire.mockRejectedValue(
          new Stripe.errors.StripeInvalidRequestError({ type: "invalid_request_error", message: "complete", statusCode: 400 })
        );
      } else stripe.checkout.sessions.expire.mockResolvedValue({});
      stripe.subscriptions.list.mockResolvedValue({ data });
      expect(await buySeats(db, { organizationId: t.organizationId, actorId: t.owner, seats: 2, interval: "monthly" })).toEqual({ refused: "payment_pending" });
      expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
      expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
    });

    it.each(["incomplete_expired", "paused", "canceled"])("leaves one that is %s alone", async (status) => {
      const t = await team(2);
      stripe.subscriptions.list.mockResolvedValue({ data: [{ id: "sub_old", status }] });
      expect(await buySeats(db, { organizationId: t.organizationId, actorId: t.owner, seats: 2, interval: "monthly" })).toHaveProperty("url");
      expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
    });

    it("ends what is left of an unpaid subscription, which Stripe could still charge", async () => {
      const t = await paying(2);
      sub.status = "unpaid";
      await event();
      stripe.subscriptions.list.mockResolvedValue({ data: [{ id: sub.id, status: "unpaid" }] });
      await buySeats(db, { organizationId: t.organizationId, actorId: t.owner, seats: 2, interval: "monthly" });
      expect(stripe.subscriptions.cancel).toHaveBeenCalledWith(sub.id);
      expect(stripe.checkout.sessions.create).toHaveBeenCalledTimes(1);
    });

    it("again after the seats ended, with the same customer, and closes a page for paying left open", async () => {
      const t = await paying(2);
      sub.status = "canceled";
      await event();
      stripe.checkout.sessions.list.mockResolvedValue({ data: [{ id: "cs_old" }] });
      await buySeats(db, { organizationId: t.organizationId, actorId: t.owner, seats: 2, interval: "monthly" });
      expect(stripe.customers.create).not.toHaveBeenCalled();
      expect(stripe.checkout.sessions.expire).toHaveBeenCalledWith("cs_old");
      expect(stripe.checkout.sessions.create.mock.calls[0][0].customer).toBe(t.customer);
    });
  });

  describe("adding", () => {
    it("shows the amount first, and charges that one", async () => {
      const t = await paying(2);
      const ask = { organizationId: t.organizationId, actorId: t.owner, from: 2, to: 3 };
      expect(await previewSeats(db, ask, NOW)).toEqual({ dueNow: 1234, each: 1500, currency: "usd", interval: "monthly", at: AT });
      expect(stripe.subscriptions.update).not.toHaveBeenCalled();
      const how = { items: [{ id: "si_1", quantity: 3 }], proration_behavior: "always_invoice", proration_date: AT };
      expect(stripe.invoices.createPreview).toHaveBeenCalledWith({ customer: t.customer, subscription: sub.id, subscription_details: how });

      const late = await insertTestUser(db);
      await db.insert(organizationMembers).values({ organizationId: t.organizationId, userId: late, role: "member" });
      expect(await changeSeats(db, { ...ask, at: AT }, NOW)).toEqual({ seats: 3 });
      expect(stripe.subscriptions.update).toHaveBeenCalledWith(sub.id, { ...how, payment_behavior: "error_if_incomplete" });
      expect(await billing(t.organizationId)).toMatchObject({ seats: 3 });
      expect(await planOf(late)).toBe("pro");
    });

    it.each([{ cancel_at: AT + 1000 }, { cancel_at_period_end: true }])("promises no price for later when the seats end: %j", async (ending) => {
      const t = await paying(2);
      Object.assign(sub, ending);
      expect(await previewSeats(db, { organizationId: t.organizationId, actorId: t.owner, from: 2, to: 3 }, NOW)).toMatchObject({ dueNow: 1234, each: null });
    });

    it.each([
      ["declined", new Stripe.errors.StripeCardError({ type: "card_error", message: "no", statusCode: 402 })],
      ["to be confirmed with the bank", new Stripe.errors.StripeInvalidRequestError({ type: "invalid_request_error", message: "no", statusCode: 402 })],
    ])("changes nothing when the card is %s", async (_what, error) => {
      const t = await paying(2);
      stripe.subscriptions.update.mockRejectedValue(error);
      expect(await changeSeats(db, { organizationId: t.organizationId, actorId: t.owner, from: 2, to: 3, at: AT }, NOW)).toEqual({ refused: "declined" });
      expect(await billing(t.organizationId)).toMatchObject({ seats: 2 });
    });

    it("throws any other failure, and says no more than it knows", async () => {
      const t = await paying(2);
      stripe.subscriptions.update.mockRejectedValue(new Stripe.errors.StripeConnectionError({ type: "api_error", message: "no answer" }));
      await expect(changeSeats(db, { organizationId: t.organizationId, actorId: t.owner, from: 2, to: 3, at: AT }, NOW)).rejects.toThrow("no answer");
    });

    it.each([
      ["no time", undefined],
      ["one from too long ago", AT - 16 * 60],
      ["one to come", AT + 60],
      ["text", String(AT)],
    ])("asks for a new amount when it is sent %s", async (_what, at) => {
      const t = await paying(2);
      expect(await changeSeats(db, { organizationId: t.organizationId, actorId: t.owner, from: 2, to: 3, at }, NOW)).toEqual({ refused: "seats_changed" });
      expect(stripe.subscriptions.update).not.toHaveBeenCalled();
    });

    it("refuses when the number has changed since, and while a payment is due", async () => {
      const t = await paying(2);
      const ask = { organizationId: t.organizationId, actorId: t.owner, at: AT };
      expect(await changeSeats(db, { ...ask, from: 3, to: 4 }, NOW)).toEqual({ refused: "seats_changed" });
      sub.status = "past_due";
      expect(await previewSeats(db, { ...ask, from: 2, to: 3 }, NOW)).toEqual({ refused: "payment_due" });
      expect(await changeSeats(db, { ...ask, from: 2, to: 3 }, NOW)).toEqual({ refused: "payment_due" });
      expect(stripe.subscriptions.update).not.toHaveBeenCalled();
    });

    it("is done when Stripe took it, also when it cannot be read back", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const t = await paying(2);
      stripe.subscriptions.retrieve.mockResolvedValueOnce(structuredClone(sub)).mockRejectedValueOnce(new Error("no answer"));
      expect(await changeSeats(db, { organizationId: t.organizationId, actorId: t.owner, from: 2, to: 3, at: AT }, NOW)).toEqual({ seats: 3 });
      await event();
      expect(await billing(t.organizationId)).toMatchObject({ seats: 3 });
      error.mockRestore();
    });
  });

  it("taking away empty ones is a credit, and never goes below the people there are", async () => {
    const t = await paying(4);
    const ask = { organizationId: t.organizationId, actorId: t.owner, from: 4 };
    expect(await changeSeats(db, { ...ask, to: 1 })).toEqual({ refused: "bad_seats" });
    expect(await changeSeats(db, { ...ask, to: 4 })).toEqual({ refused: "bad_seats" });
    expect(await previewSeats(db, { ...ask, to: 2 })).toEqual({ refused: "bad_seats" });
    expect(await changeSeats(db, { ...ask, to: 2 })).toEqual({ seats: 2 });
    expect(stripe.subscriptions.update).toHaveBeenCalledWith(sub.id, { items: [{ id: "si_1", quantity: 2 }], proration_behavior: "create_prorations" });
  });

  it("a number raised at Stripe counts once its payment is made", async () => {
    const t = await paying(1);
    expect(await planOf(t.others[0])).toBe("free");
    sub.status = "past_due";
    sub.items.data[0].quantity = 2;
    await event();
    expect(await billing(t.organizationId)).toMatchObject({ seats: 1, status: "past_due" });
    sub.status = "active";
    await event();
    expect(await planOf(t.others[0])).toBe("pro");
  });

  it("nothing can be changed on a team without seats", async () => {
    const t = await team(2);
    const ask = { organizationId: t.organizationId, actorId: t.owner };
    expect(await previewSeats(db, { ...ask, from: 0, to: 3 })).toEqual({ refused: "no_seats" });
    expect(await openTeamPortal(db, ask)).toEqual({ refused: "no_seats" });
  });

  it("the portal is the team's, with the settings made for it", async () => {
    const t = await paying(2);
    expect(await openTeamPortal(db, { organizationId: t.organizationId, actorId: t.owner })).toEqual({ url: "https://billing.stripe.com/p/1" });
    expect(stripe.billingPortal.sessions.create).toHaveBeenCalledWith({
      customer: t.customer,
      configuration: "bpc_team",
      return_url: "https://gw.example.test/dashboard/team",
    });
  });
});
