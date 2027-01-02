import { randomUUID } from "node:crypto";
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { eq } from "drizzle-orm";
import Stripe from "stripe";
import type { Database } from "@datatorag-mcp/db";
import { stripeEvents, subscriptions, users } from "@datatorag-mcp/db";
import { getTestDb, stopTestDb, insertTestUser, isDockerAvailable } from "@/test-utils/db";
import { untilWaitingOn } from "@/test-utils/lock-wait";
import { lockPlan } from "./own-plan";
import { handleStripeEvent } from "./webhook-handlers";

const capture = vi.fn();
vi.mock("../../lib/posthog-server", () => ({ getPosthog: () => ({ capture }) }));

/** The subscriptions as Stripe holds them now. Building an event moves the
 * subscription to that state, so the last one built is the current one. */
const atStripe = new Map<string, Stripe.Subscription>();
const retrieve = vi.fn(async (id: string) => atStripe.get(id));
vi.mock("../../lib/stripe", () => ({ getStripe: () => ({ subscriptions: { retrieve } }) }));

function moved<E extends Stripe.Event>(event: E): E {
  const sub = event.data.object as Stripe.Subscription;
  atStripe.set(sub.id, sub);
  return event;
}

// REAL POSTGRES ON PURPOSE. The idempotency guard IS an ON CONFLICT insert
// inside a transaction, and the rollback-on-failure behaviour IS transaction
// semantics — a chainable vi.fn() stub would "pass" no matter what the SQL
// does, which is exactly the class of decorative check this suite exists to
// avoid. Docker-optional, same gating convention as route.liveness.test.ts.
const dockerAvailable = isDockerAvailable();

let db: Database;

function subscriptionEvent(args: {
  eventId: string;
  type: "customer.subscription.created" | "customer.subscription.updated" | "customer.subscription.deleted";
  subscriptionId: string;
  customerId: string;
  status: Stripe.Subscription.Status;
  cancelAtPeriodEnd?: boolean;
  cancelAt?: number | null;
  metadataUserId?: string;
  interval?: "month" | "year";
  previous?: Record<string, unknown>;
}): Stripe.Event {
  const periodStart = Math.floor(Date.now() / 1000) - 60;
  return moved({
    id: args.eventId,
    type: args.type,
    data: {
      object: {
        id: args.subscriptionId,
        object: "subscription",
        customer: args.customerId,
        status: args.status,
        cancel_at_period_end: args.cancelAtPeriodEnd ?? false,
        cancel_at: args.cancelAt ?? null,
        metadata: args.metadataUserId ? { user_id: args.metadataUserId } : {},
        items: {
          data: [
            {
              current_period_start: periodStart,
              current_period_end: periodStart + 30 * 24 * 3600,
              price: { id: "price_test_monthly", recurring: { interval: args.interval ?? "month" } },
            },
          ],
        },
      },
      ...(args.previous ? { previous_attributes: args.previous } : {}),
    },
  } as unknown as Stripe.Event);
}

async function planOf(userId: string): Promise<string> {
  const [row] = await db.select({ plan: users.plan }).from(users).where(eq(users.id, userId));
  return row.plan;
}

async function linkCustomer(userId: string, customerId: string): Promise<void> {
  await db.update(users).set({ stripeCustomerId: customerId }).where(eq(users.id, userId));
}

describe.skipIf(!dockerAvailable)("stripe webhook handlers (real db)", () => {
  beforeAll(async () => {
    db = await getTestDb();
  }, 120_000);
  afterAll(async () => {
    await stopTestDb();
  });

  it("subscription.created (active) flips the user to pro and records the subscription", async () => {
    const userId = await insertTestUser(db);
    const cus = `cus_${randomUUID().slice(0, 8)}`;
    await linkCustomer(userId, cus);
    expect(await planOf(userId)).toBe("free"); // the new column default

    const outcome = await handleStripeEvent(
      db,
      subscriptionEvent({
        eventId: `evt_${randomUUID()}`,
        type: "customer.subscription.created",
        subscriptionId: `sub_${randomUUID().slice(0, 8)}`,
        customerId: cus,
        status: "active",
      })
    );
    expect(outcome).toEqual({ duplicate: false, action: "subscription active → plan pro" });
    expect(await planOf(userId)).toBe("pro");
  });

  it("REPLAYED EVENT IS A NO-OP: the second delivery applies nothing, even if state moved on", async () => {
    const userId = await insertTestUser(db);
    const cus = `cus_${randomUUID().slice(0, 8)}`;
    await linkCustomer(userId, cus);
    const event = subscriptionEvent({
      eventId: `evt_${randomUUID()}`,
      type: "customer.subscription.created",
      subscriptionId: `sub_${randomUUID().slice(0, 8)}`,
      customerId: cus,
      status: "active",
    });

    const first = await handleStripeEvent(db, event);
    expect(first.duplicate).toBe(false);
    expect(await planOf(userId)).toBe("pro");

    // Move the world on: the user has since been downgraded (say, a payment
    // failed). A replay of the OLD event must not resurrect Pro — that is
    // what "no-op" means, not merely "writes the same values again".
    await db.update(users).set({ plan: "free" }).where(eq(users.id, userId));

    const second = await handleStripeEvent(db, event);
    expect(second).toEqual({ duplicate: true });
    expect(await planOf(userId)).toBe("free");
  });

  it("cancel_at_period_end keeps Pro until the period ends; deletion ends it", async () => {
    const userId = await insertTestUser(db);
    const cus = `cus_${randomUUID().slice(0, 8)}`;
    const sub = `sub_${randomUUID().slice(0, 8)}`;
    await linkCustomer(userId, cus);

    await handleStripeEvent(
      db,
      subscriptionEvent({
        eventId: `evt_${randomUUID()}`,
        type: "customer.subscription.created",
        subscriptionId: sub,
        customerId: cus,
        status: "active",
      })
    );
    // User cancels: Stripe keeps the subscription ACTIVE with
    // cancel_at_period_end until the paid-through date.
    await handleStripeEvent(
      db,
      subscriptionEvent({
        eventId: `evt_${randomUUID()}`,
        type: "customer.subscription.updated",
        subscriptionId: sub,
        customerId: cus,
        status: "active",
        cancelAtPeriodEnd: true,
      })
    );
    expect(await planOf(userId)).toBe("pro"); // access lasts to period end
    const [row] = await db
      .select({ cape: subscriptions.cancelAtPeriodEnd, status: subscriptions.status })
      .from(subscriptions)
      .where(eq(subscriptions.stripeSubscriptionId, sub));
    expect(row).toEqual({ cape: true, status: "active" });

    // Period end arrives: Stripe deletes the subscription.
    await handleStripeEvent(
      db,
      subscriptionEvent({
        eventId: `evt_${randomUUID()}`,
        type: "customer.subscription.deleted",
        subscriptionId: sub,
        customerId: cus,
        status: "canceled",
      })
    );
    expect(await planOf(userId)).toBe("free");
  });

  it("a failed payment does NOT silently leave the user on Pro — and a recovered payment restores it", async () => {
    const userId = await insertTestUser(db);
    const cus = `cus_${randomUUID().slice(0, 8)}`;
    const sub = `sub_${randomUUID().slice(0, 8)}`;
    await linkCustomer(userId, cus);
    await handleStripeEvent(
      db,
      subscriptionEvent({
        eventId: `evt_${randomUUID()}`,
        type: "customer.subscription.created",
        subscriptionId: sub,
        customerId: cus,
        status: "active",
      })
    );
    expect(await planOf(userId)).toBe("pro");

    const failedInvoice = {
      id: `evt_${randomUUID()}`,
      type: "invoice.payment_failed",
      data: {
        object: {
          id: `in_${randomUUID().slice(0, 8)}`,
          object: "invoice",
          customer: cus,
          parent: { subscription_details: { subscription: sub } },
        },
      },
    } as unknown as Stripe.Event;
    atStripe.set(sub, { ...atStripe.get(sub)!, status: "past_due" });
    const outcome = await handleStripeEvent(db, failedInvoice);
    expect(outcome).toEqual({ duplicate: false, action: "payment failed: subscription past_due → plan free" });
    expect(await planOf(userId)).toBe("free");
    const [row] = await db
      .select({ status: subscriptions.status })
      .from(subscriptions)
      .where(eq(subscriptions.stripeSubscriptionId, sub));
    expect(row.status).toBe("past_due");

    // Stripe's retry collects: subscription.updated arrives with status
    // active again, and Pro comes back without human intervention.
    await handleStripeEvent(
      db,
      subscriptionEvent({
        eventId: `evt_${randomUUID()}`,
        type: "customer.subscription.updated",
        subscriptionId: sub,
        customerId: cus,
        status: "active",
      })
    );
    expect(await planOf(userId)).toBe("pro");
  });

  describe("a failed invoice", () => {
    const failed = (customer: unknown, invoice: Record<string, unknown>) =>
      ({
        id: `evt_${randomUUID()}`,
        type: "invoice.payment_failed",
        data: { object: { id: "in_test", object: "invoice", customer, ...invoice } },
      }) as unknown as Stripe.Event;

    /** What Stripe answers about the subscription from now on. */
    const moveTo = (sub: string, status: Stripe.Subscription.Status) =>
      atStripe.set(sub, { ...atStripe.get(sub)!, status });

    async function proSubscriber() {
      const userId = await insertTestUser(db);
      const cus = `cus_${randomUUID().slice(0, 8)}`;
      const sub = `sub_${randomUUID().slice(0, 8)}`;
      await linkCustomer(userId, cus);
      await handleStripeEvent(
        db,
        subscriptionEvent({
          eventId: `evt_${randomUUID()}`,
          type: "customer.subscription.created",
          subscriptionId: sub,
          customerId: cus,
          status: "active",
        })
      );
      const status = async () => {
        const [row] = await db
          .select({ status: subscriptions.status })
          .from(subscriptions)
          .where(eq(subscriptions.stripeSubscriptionId, sub));
        return row.status;
      };
      return { userId, cus, sub, status };
    }

    it.each([
      ["no parent", { parent: null }],
      ["a parent that is not a subscription", { parent: { type: "quote_details", subscription_details: null } }],
    ])("for no subscription leaves the plan alone: %s", async (_what, invoice) => {
      const { userId, cus, status } = await proSubscriber();
      expect(await handleStripeEvent(db, failed(cus, invoice))).toEqual({
        duplicate: false,
        action: "payment failed, not for a subscription",
      });
      expect(await planOf(userId)).toBe("pro");
      expect(await status()).toBe("active");
    });

    const inParent = (subscription: unknown) => ({ parent: { subscription_details: { subscription } } });

    it.each([
      ["in its parent", (sub: string) => inParent(sub)],
      ["in its parent, as the whole object", (sub: string) => inParent({ id: sub, object: "subscription" })],
      ["on itself, as older API versions do", (sub: string) => ({ subscription: sub })],
      ["in both places", (sub: string) => ({ ...inParent(sub), subscription: sub })],
    ])("that names the subscription %s ends Pro", async (_where, invoiceFor) => {
      const { userId, cus, sub, status } = await proSubscriber();
      moveTo(sub, "past_due");
      expect(await handleStripeEvent(db, failed(cus, invoiceFor(sub)))).toEqual({
        duplicate: false,
        action: "payment failed: subscription past_due → plan free",
      });
      expect(await planOf(userId)).toBe("free");
      expect(await status()).toBe("past_due");
    });

    it("that carries the whole customer finds the person", async () => {
      const { userId, cus, sub } = await proSubscriber();
      moveTo(sub, "past_due");
      await handleStripeEvent(db, failed({ id: cus, object: "customer" }, inParent(sub)));
      expect(await planOf(userId)).toBe("free");
    });

    it("that arrives after a retry has collected leaves Pro alone", async () => {
      const { userId, cus, sub, status } = await proSubscriber();
      expect(await handleStripeEvent(db, failed(cus, inParent(sub)))).toEqual({
        duplicate: false,
        action: "payment failed: subscription active → plan pro",
      });
      expect(await planOf(userId)).toBe("pro");
      expect(await status()).toBe("active");
    });

    it("of a customer nobody here has changes nobody", async () => {
      const { userId, sub, status } = await proSubscriber();
      moveTo(sub, "past_due");
      expect(await handleStripeEvent(db, failed("cus_of_nobody", inParent(sub)))).toEqual({
        duplicate: false,
        action: "payment failed for unknown customer",
      });
      expect(await planOf(userId)).toBe("pro");
      expect(await status()).toBe("active");
    });

    it("for a subscription that Stripe does not have ends Pro, and says so in the log", async () => {
      const { userId, cus, sub, status } = await proSubscriber();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      retrieve.mockRejectedValueOnce(
        new Stripe.errors.StripeInvalidRequestError({
          type: "invalid_request_error",
          code: "resource_missing",
          message: `No such subscription: '${sub}'`,
          statusCode: 404,
        })
      );
      expect(await handleStripeEvent(db, failed(cus, inParent(sub)))).toEqual({
        duplicate: false,
        action: "payment failed: subscription missing → plan free",
      });
      expect(await planOf(userId)).toBe("free");
      expect(await status()).toBe("past_due");
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(sub));
      warn.mockRestore();
    });

    it("for a subscription that Stripe does not have leaves a canceled one canceled", async () => {
      const { userId, cus, sub, status } = await proSubscriber();
      await db.update(subscriptions).set({ status: "canceled" }).where(eq(subscriptions.stripeSubscriptionId, sub));
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      retrieve.mockRejectedValueOnce(
        new Stripe.errors.StripeInvalidRequestError({ type: "invalid_request_error", code: "resource_missing", message: "none" })
      );
      await handleStripeEvent(db, failed(cus, inParent(sub)));
      warn.mockRestore();
      expect(await status()).toBe("canceled");
      expect(await planOf(userId)).toBe("free");
    });

    it.each([
      ["does not answer", new Stripe.errors.StripeConnectionError({ type: "api_error", message: "no answer" })],
      ["says too many requests", new Stripe.errors.StripeRateLimitError({ type: "rate_limit_error", code: "rate_limit", message: "no answer", statusCode: 429 })],
      ["has a fault of its own", new Stripe.errors.StripeAPIError({ type: "api_error", message: "no answer", statusCode: 500 })],
    ])("fails when Stripe %s, and applies on redelivery", async (_what, error) => {
      const { userId, cus, sub } = await proSubscriber();
      moveTo(sub, "past_due");
      const event = failed(cus, inParent(sub));
      retrieve.mockRejectedValueOnce(error);
      await expect(handleStripeEvent(db, event)).rejects.toThrow("no answer");
      expect(await planOf(userId)).toBe("pro");
      await handleStripeEvent(db, event);
      expect(await planOf(userId)).toBe("free");
    });

    it("asks Stripe only once nobody else is changing the person's plan", async () => {
      const { userId, cus, sub } = await proSubscriber();
      moveTo(sub, "past_due");
      retrieve.mockClear();
      const delivery = await db.transaction(async (tx) => {
        await lockPlan(tx, userId);
        const started = handleStripeEvent(db, failed(cus, inParent(sub)));
        await untilWaitingOn(db, tx, 1);
        expect(retrieve).not.toHaveBeenCalled();
        return { started };
      });
      await delivery.started;
      expect(await planOf(userId)).toBe("free");
    });
  });

  it("checkout.session.completed backfills the customer link and never touches plan", async () => {
    const userId = await insertTestUser(db);
    const cus = `cus_${randomUUID().slice(0, 8)}`;
    const event = {
      id: `evt_${randomUUID()}`,
      type: "checkout.session.completed",
      data: {
        object: {
          id: `cs_${randomUUID().slice(0, 8)}`,
          object: "checkout.session",
          mode: "subscription",
          client_reference_id: userId,
          customer: cus,
        },
      },
    } as unknown as Stripe.Event;
    const outcome = await handleStripeEvent(db, event);
    expect(outcome).toEqual({ duplicate: false, action: "checkout completed" });
    const [row] = await db
      .select({ cus: users.stripeCustomerId, plan: users.plan })
      .from(users)
      .where(eq(users.id, userId));
    // Plan untouched: the subscription events own it, so delivery order
    // between checkout.session.completed and subscription.created is moot.
    expect(row).toEqual({ cus, plan: "free" });
  });

  it("a subscription for an unknown customer is acknowledged without touching anyone", async () => {
    const outcome = await handleStripeEvent(
      db,
      subscriptionEvent({
        eventId: `evt_${randomUUID()}`,
        type: "customer.subscription.created",
        subscriptionId: `sub_${randomUUID().slice(0, 8)}`,
        customerId: `cus_${randomUUID().slice(0, 8)}`,
        status: "active",
      })
    );
    expect(outcome).toEqual({ duplicate: false, action: "unknown-customer" });
  });

  it("a handler failure rolls back its event claim, so Stripe's retry is processed fresh", async () => {
    const userId = await insertTestUser(db);
    const cus = `cus_${randomUUID().slice(0, 8)}`;
    await linkCustomer(userId, cus);
    const eventId = `evt_${randomUUID()}`;
    const subId = `sub_${randomUUID().slice(0, 8)}`;

    // Malformed on purpose: no subscription items, so the period read throws
    // mid-transaction, AFTER the event id was claimed.
    const broken = {
      id: eventId,
      type: "customer.subscription.created",
      data: {
        object: {
          id: subId,
          object: "subscription",
          customer: cus,
          status: "active",
          cancel_at_period_end: false,
          metadata: {},
          items: { data: [] },
        },
      },
    } as unknown as Stripe.Event;
    await expect(handleStripeEvent(db, moved(broken))).rejects.toThrow();

    // The claim must have rolled back with the failure — otherwise the retry
    // below would be swallowed as a duplicate and the event lost forever.
    const claims = await db
      .select({ id: stripeEvents.id })
      .from(stripeEvents)
      .where(eq(stripeEvents.id, eventId));
    expect(claims).toEqual([]);

    // Stripe redelivers the same event id, now well-formed: it processes.
    const retried = await handleStripeEvent(
      db,
      subscriptionEvent({
        eventId,
        type: "customer.subscription.created",
        subscriptionId: subId,
        customerId: cus,
        status: "active",
      })
    );
    expect(retried.duplicate).toBe(false);
    expect(await planOf(userId)).toBe("pro");
  });

  it("a late, older event cannot undo a newer one: the subscription's current state is what applies", async () => {
    const userId = await insertTestUser(db);
    const cus = `cus_${randomUUID().slice(0, 8)}`;
    const sub = `sub_${randomUUID().slice(0, 8)}`;
    await linkCustomer(userId, cus);
    const make = (type: Parameters<typeof subscriptionEvent>[0]["type"], status: Stripe.Subscription.Status) =>
      subscriptionEvent({ eventId: `evt_${randomUUID()}`, type, subscriptionId: sub, customerId: cus, status });
    const rowStatus = async () =>
      (await db.select({ s: subscriptions.status }).from(subscriptions).where(eq(subscriptions.stripeSubscriptionId, sub)))[0].s;

    // Paid, and the event that says "incomplete" arrives last.
    const incomplete = make("customer.subscription.created", "incomplete");
    const active = make("customer.subscription.updated", "active");
    await handleStripeEvent(db, active);
    await handleStripeEvent(db, incomplete);
    expect(await planOf(userId)).toBe("pro");
    expect(await rowStatus()).toBe("active");

    // Cancelled, and an "active" update is retried after the deletion.
    const renewed = make("customer.subscription.updated", "active");
    const deleted = make("customer.subscription.deleted", "canceled");
    await handleStripeEvent(db, deleted);
    await handleStripeEvent(db, renewed);
    expect(await planOf(userId)).toBe("free");
    expect(await rowStatus()).toBe("canceled");
  });

  it("two deliveries at once: the state read first is not written last", async () => {
    const userId = await insertTestUser(db);
    const cus = `cus_${randomUUID().slice(0, 8)}`;
    const sub = `sub_${randomUUID().slice(0, 8)}`;
    await linkCustomer(userId, cus);
    const common = { subscriptionId: sub, customerId: cus };
    const updated = subscriptionEvent({
      ...common, eventId: `evt_${randomUUID()}`, type: "customer.subscription.updated", status: "active",
    });
    // Stripe answers the first read "active", and the answer is slow to arrive.
    let answer!: () => void;
    const slow = new Promise<void>((resolve) => { answer = resolve; });
    retrieve.mockImplementationOnce(async (id) => {
      const read = atStripe.get(id);
      await slow;
      return read;
    });
    retrieve.mockClear();
    const first = handleStripeEvent(db, updated);
    await vi.waitFor(() => expect(retrieve).toHaveBeenCalledTimes(1));

    const deleted = subscriptionEvent({
      ...common, eventId: `evt_${randomUUID()}`, type: "customer.subscription.deleted", status: "canceled",
    });
    const second = handleStripeEvent(db, deleted);
    // Long enough for the second to finish, if nothing holds it back.
    await Promise.race([second, new Promise((resolve) => setTimeout(resolve, 500))]);
    answer();
    await Promise.all([first, second]);
    expect(await planOf(userId)).toBe("free");
  });

  it("Stripe not answering fails the delivery and rolls back its claim, so the retry applies", async () => {
    const userId = await insertTestUser(db);
    const cus = `cus_${randomUUID().slice(0, 8)}`;
    await linkCustomer(userId, cus);
    const event = subscriptionEvent({
      eventId: `evt_${randomUUID()}`,
      type: "customer.subscription.created",
      subscriptionId: `sub_${randomUUID().slice(0, 8)}`,
      customerId: cus,
      status: "active",
    });
    retrieve.mockRejectedValueOnce(new Error("timeout"));
    await expect(handleStripeEvent(db, event)).rejects.toThrow("timeout");
    expect(await planOf(userId)).toBe("free");
    expect((await handleStripeEvent(db, event)).duplicate).toBe(false);
    expect(await planOf(userId)).toBe("pro");
  });

  it("resolves the user from subscription metadata when the customer link is missing", async () => {
    const userId = await insertTestUser(db);
    const outcome = await handleStripeEvent(
      db,
      subscriptionEvent({
        eventId: `evt_${randomUUID()}`,
        type: "customer.subscription.created",
        subscriptionId: `sub_${randomUUID().slice(0, 8)}`,
        customerId: `cus_${randomUUID().slice(0, 8)}`, // not linked to anyone
        status: "active",
        metadataUserId: userId,
      })
    );
    expect(outcome.duplicate).toBe(false);
    expect(await planOf(userId)).toBe("pro");
  });
});

/* SCRUM-144: the subscription lifecycle into PostHog. Real Postgres for the
 * same reason as above: "first time only" and "nothing on a replay" are both
 * decided by rows and by the transaction. */
describe.skipIf(!dockerAvailable)("subscription events (real db)", () => {
  beforeAll(async () => {
    db = await getTestDb();
  }, 120_000);
  afterAll(async () => {
    await stopTestDb();
  });
  beforeEach(() => {
    capture.mockClear();
  });

  async function customer() {
    const userId = await insertTestUser(db);
    const cus = `cus_${randomUUID().slice(0, 8)}`;
    await linkCustomer(userId, cus);
    return { userId, cus, sub: `sub_${randomUUID().slice(0, 8)}` };
  }

  type Args = Parameters<typeof subscriptionEvent>[0];
  function send(c: { cus: string; sub: string }, args: Omit<Args, "eventId" | "subscriptionId" | "customerId">) {
    return handleStripeEvent(
      db,
      subscriptionEvent({ eventId: `evt_${randomUUID()}`, subscriptionId: c.sub, customerId: c.cus, ...args })
    );
  }
  const sent = () => capture.mock.calls.map(([e]) => e);

  it("subscription_started: a first subscription created active, distinct id the user, plan and interval only", async () => {
    const c = await customer();
    await send(c, { type: "customer.subscription.created", status: "active", interval: "year" });
    expect(sent()).toEqual([
      { distinctId: c.userId, event: "subscription_started", properties: { plan: "pro", interval: "year" } },
    ]);
  });

  it("subscription_started: an incomplete checkout that was paid", async () => {
    const c = await customer();
    await send(c, { type: "customer.subscription.created", status: "incomplete" });
    expect(sent()).toEqual([]);
    await send(c, { type: "customer.subscription.updated", status: "active", previous: { status: "incomplete" } });
    expect(sent().map((e) => e.event)).toEqual(["subscription_started"]);
  });

  it("is not started again: a replay, a recovery from past_due, or a second subscription", async () => {
    const c = await customer();
    const event = subscriptionEvent({
      eventId: `evt_${randomUUID()}`,
      type: "customer.subscription.created",
      subscriptionId: c.sub,
      customerId: c.cus,
      status: "active",
    });
    await handleStripeEvent(db, event);
    await handleStripeEvent(db, event);
    await send(c, { type: "customer.subscription.updated", status: "active", previous: { status: "past_due" } });
    await send({ cus: c.cus, sub: `sub_${randomUUID().slice(0, 8)}` }, { type: "customer.subscription.created", status: "active" });
    expect(sent().map((e) => e.event)).toEqual(["subscription_started"]);
  });

  it("subscription_changed: the interval moved", async () => {
    const c = await customer();
    await send(c, { type: "customer.subscription.created", status: "active" });
    capture.mockClear();
    await send(c, {
      type: "customer.subscription.updated",
      status: "active",
      interval: "year",
      previous: { items: { data: [{ price: { id: "price_test_monthly", recurring: { interval: "month" } } }] } },
    });
    expect(sent()).toEqual([
      { distinctId: c.userId, event: "subscription_changed", properties: { plan: "pro", interval: "year" } },
    ]);
  });

  it("an update that moved neither interval nor cancellation sends nothing", async () => {
    const c = await customer();
    await send(c, { type: "customer.subscription.created", status: "active" });
    capture.mockClear();
    await send(c, { type: "customer.subscription.updated", status: "active", previous: { metadata: {} } });
    expect(sent()).toEqual([]);
  });

  it("subscription_cancelled: at period end by the boolean, or by cancel_at as the portal sends it", async () => {
    const a = await customer();
    await send(a, { type: "customer.subscription.created", status: "active" });
    capture.mockClear();
    await send(a, {
      type: "customer.subscription.updated",
      status: "active",
      cancelAtPeriodEnd: true,
      previous: { cancel_at_period_end: false },
    });
    const b = await customer();
    await send(b, { type: "customer.subscription.created", status: "active" });
    await send(b, {
      type: "customer.subscription.updated",
      status: "active",
      cancelAt: Math.floor(Date.now() / 1000) + 86400,
      previous: { cancel_at: null },
    });
    expect(sent().filter((e) => e.event === "subscription_cancelled").map((e) => e.distinctId)).toEqual([a.userId, b.userId]);
  });

  it("subscription_ended: a scheduled cancellation reaching its end sends ended alone", async () => {
    const c = await customer();
    await send(c, { type: "customer.subscription.created", status: "active" });
    capture.mockClear();
    await send(c, { type: "customer.subscription.deleted", status: "canceled", cancelAtPeriodEnd: true });
    expect(sent()).toEqual([
      { distinctId: c.userId, event: "subscription_ended", properties: { plan: "pro", interval: "month" } },
    ]);
  });

  it("an immediate cancel sends cancelled, then ended", async () => {
    const c = await customer();
    await send(c, { type: "customer.subscription.created", status: "active" });
    capture.mockClear();
    await send(c, { type: "customer.subscription.deleted", status: "canceled" });
    expect(sent().map((e) => e.event)).toEqual(["subscription_cancelled", "subscription_ended"]);
  });

  it("a delivery that rolled back sends nothing; its retry sends once", async () => {
    const c = await customer();
    const eventId = `evt_${randomUUID()}`;
    const broken = {
      id: eventId,
      type: "customer.subscription.created",
      data: {
        object: { id: c.sub, object: "subscription", customer: c.cus, status: "active", cancel_at_period_end: false, metadata: {}, items: { data: [] } },
      },
    } as unknown as Stripe.Event;
    await expect(handleStripeEvent(db, moved(broken))).rejects.toThrow();
    expect(sent()).toEqual([]);
    await handleStripeEvent(
      db,
      subscriptionEvent({ eventId, type: "customer.subscription.created", subscriptionId: c.sub, customerId: c.cus, status: "active" })
    );
    expect(sent().map((e) => e.event)).toEqual(["subscription_started"]);
  });
});
