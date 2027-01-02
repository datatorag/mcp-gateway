/**
 * Seats, from Stripe's event to the plan a person has, on a real Postgres:
 * who holds one, what joining, leaving, and paying do to it, and that the
 * plan a person brought is the plan they leave with.
 */
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, inArray, sql } from "drizzle-orm";
import Stripe from "stripe";
import {
  organizationBilling,
  organizationInvites,
  organizationMembers,
  organizations,
  subscriptions,
  users,
  type Database,
  type Plan,
} from "@datatorag-mcp/db";
import { getTestDb, insertTestUser, isDockerAvailable, stopTestDb } from "@/test-utils/db";
import { untilWaitingOn } from "@/test-utils/lock-wait";

process.env.STRIPE_SEAT_MONTHLY_PRICE_ID = "price_seat";
const sendSlack = vi.fn();
vi.mock("../../lib/slack", () => ({ sendSlack }));
const capture = vi.fn();
vi.mock("../../lib/posthog-server", () => ({ getPosthog: () => ({ capture }) }));
/** The subscriptions as Stripe holds them now. */
const atStripe = new Map<string, Stripe.Subscription>();
const retrieve = vi.fn(async (id: string) => atStripe.get(id));
vi.mock("../../lib/stripe", () => ({ getStripe: () => ({ subscriptions: { retrieve } }) }));

const { handleStripeEvent } = await import("./webhook-handlers");
const { seatOf, settleEverybody } = await import("./seats");
const { lockPlan } = await import("./own-plan");
const { acceptInvite, createTeam, inviteMember } = await import("../organizations/invites");
const { lockOrganization, removeMember } = await import("../organizations/store");

const DAY = 24 * 60 * 60;
const id = (prefix: string) => `${prefix}_${randomUUID()}`;
const PERIOD_START = Math.floor(Date.UTC(2027, 0, 1) / 1000);

function subscription(subId: string, customer: string, over: Record<string, unknown>, quantity: number): Stripe.Subscription {
  return {
    id: subId,
    object: "subscription",
    customer,
    status: "active",
    cancel_at_period_end: false,
    cancel_at: null,
    metadata: {},
    items: {
      data: [
        {
          quantity,
          current_period_start: PERIOD_START,
          current_period_end: PERIOD_START + 31 * DAY,
          price: { id: "price_seat", recurring: { interval: "month" } },
        },
      ],
    },
    ...over,
  } as unknown as Stripe.Subscription;
}

describe.skipIf(!isDockerAvailable())("seats on a team", () => {
  let db: Database;

  beforeAll(async () => {
    db = await getTestDb();
  }, 120_000);
  afterAll(async () => {
    await stopTestDb();
  });
  beforeEach(() => {
    capture.mockClear();
    retrieve.mockClear();
    sendSlack.mockClear();
  });

  async function person(plan: Plan = "free", calls = 0): Promise<string> {
    const userId = await insertTestUser(db);
    await db
      .update(users)
      .set({ plan, currentPeriodCalls: calls, currentPeriodAgentRuns: 3, currentPeriodStart: new Date(Date.now() - 5 * DAY * 1000) })
      .where(eq(users.id, userId));
    return userId;
  }
  const row = async (userId: string) => (await db.select().from(users).where(eq(users.id, userId)))[0];
  const plans = (...people: string[]) =>
    Promise.all(people.map(async (p) => (await row(p)).plan + ((await row(p)).planWithoutSeat ? `, own ${(await row(p)).planWithoutSeat}` : "")));
  const emailOf = async (userId: string) => (await row(userId)).email;
  const billing = async (team: string) =>
    (await db.select().from(organizationBilling).where(eq(organizationBilling.organizationId, team)))[0];

  /** A team staff created, whose owner has accepted. */
  async function team(owner: string): Promise<string> {
    const made = await createTeam(db, { creatorId: await person(), name: "Fixture team", ownerAddress: await emailOf(owner) });
    if ("refused" in made) throw new Error(made.refused);
    await acceptInvite(db, { token: made.invite.token, userId: owner });
    return made.organizationId;
  }
  async function join(teamId: string, owner: string, who: string): Promise<void> {
    const sent = await inviteMember(db, { organizationId: teamId, actorId: owner, address: await emailOf(who), role: "member" });
    if ("refused" in sent) throw new Error(sent.refused);
    expect(await acceptInvite(db, { token: sent.invite.token, userId: who })).toMatchObject({ joined: true });
  }
  const leave = (teamId: string, who: string) => removeMember(db, { organizationId: teamId, memberId: who, actorId: who });

  const deliver = (type: string, object: unknown) =>
    handleStripeEvent(db, { id: id("evt"), type, data: { object } } as unknown as Stripe.Event);

  /** What Stripe holds for the team from now on, and the event saying that it
   * changed. */
  async function teamPays(teamId: string, seats: number, over: Record<string, unknown> = {}, subId?: string) {
    let row = await billing(teamId);
    if (!row) {
      await db.insert(organizationBilling).values({ organizationId: teamId, stripeCustomerId: id("cus") });
      row = await billing(teamId);
    }
    const sub = subscription(subId ?? row.stripeSubscriptionId ?? id("sub"), row.stripeCustomerId, over, seats);
    atStripe.set(sub.id, sub);
    return deliver("customer.subscription.updated", sub);
  }

  async function teamOf(...others: string[]) {
    const owner = await person();
    const teamId = await team(owner);
    for (const other of others) await join(teamId, owner, other);
    return { owner, teamId };
  }

  describe("who holds one", () => {
    it("everybody, when there are enough, and each keeps the plan they came with", async () => {
      const [free, pro] = [await person("free"), await person("pro")];
      const { owner, teamId } = await teamOf(free, pro);
      expect(await plans(owner, free, pro)).toEqual(["free", "free", "pro"]);
      expect(await teamPays(teamId, 3)).toEqual({ duplicate: false, action: "team subscription active, 3 seats" });
      expect(await plans(owner, free, pro)).toEqual(["pro, own free", "pro, own free", "pro, own pro"]);
      expect(await billing(teamId)).toMatchObject({
        seats: 3,
        status: "active",
        stripePriceId: "price_seat",
        currentPeriodEnd: new Date((PERIOD_START + 31 * DAY) * 1000),
        endsAt: null,
      });
    });

    it("the owner, then the others in the order they joined", async () => {
      const [first, second] = [await person(), await person()];
      const { owner, teamId } = await teamOf(first, second);
      await db
        .update(organizationMembers)
        .set({ createdAt: new Date(Date.now() + 1000) })
        .where(eq(organizationMembers.userId, owner));
      await teamPays(teamId, 2);
      expect(await plans(owner, first, second)).toEqual(["pro, own free", "pro, own free", "free"]);
    });

    it("fewer, when the number goes down: the last to join lose theirs", async () => {
      const [first, second] = [await person(), await person()];
      const { owner, teamId } = await teamOf(first, second);
      await teamPays(teamId, 3);
      await teamPays(teamId, 1);
      expect(await plans(owner, first, second)).toEqual(["pro, own free", "free", "free"]);
    });

    it("nobody on a team that is deleted", async () => {
      const { owner, teamId } = await teamOf();
      await db.update(organizations).set({ deletedAt: new Date() }).where(eq(organizations.id, teamId));
      await teamPays(teamId, 1);
      expect(await plans(owner)).toEqual(["free"]);
      expect(await billing(teamId)).toMatchObject({ seats: 1, status: "active" });
    });
  });

  describe("joining and leaving", () => {
    it("takes a free seat, or none when there is none, and asks Stripe nothing", async () => {
      const { owner, teamId } = await teamOf();
      await teamPays(teamId, 2);
      retrieve.mockClear();
      const [first, second] = [await person(), await person()];
      await join(teamId, owner, first);
      await join(teamId, owner, second);
      expect(await plans(first, second)).toEqual(["pro, own free", "free"]);

      expect(await leave(teamId, first)).toBe("removed");
      expect(await plans(first, second)).toEqual(["free", "pro, own free"]);
      expect(retrieve).not.toHaveBeenCalled();
    });

    it("gives back the plan they came with: Free with a fresh allowance, Pro as it was", async () => {
      const [free, pro] = [await person("free", 200), await person("pro", 900)];
      const { owner, teamId } = await teamOf(free, pro);
      await teamPays(teamId, 3);
      expect(await row(free)).toMatchObject({ currentPeriodCalls: 200, currentPeriodAgentRuns: 3 });
      const before = await row(pro);
      for (const who of [free, pro]) await removeMember(db, { organizationId: teamId, memberId: who, actorId: owner });

      const after = await row(free);
      expect(after).toMatchObject({ plan: "free", planWithoutSeat: null, currentPeriodCalls: 0, currentPeriodAgentRuns: 0 });
      expect(Date.now() - after.currentPeriodStart.getTime()).toBeLessThan(60_000);
      expect(await row(pro)).toMatchObject({
        plan: "pro",
        planWithoutSeat: null,
        currentPeriodCalls: 900,
        currentPeriodStart: before.currentPeriodStart,
      });
    });

    it("gives a fresh allowance once a month, and after that the counts stay", async () => {
      const who = await person("free", 200);
      const { owner, teamId } = await teamOf(who);
      await teamPays(teamId, 2);
      /** Takes the seat of somebody who has used it, and gives it back. */
      const loseSeat = async () => {
        await db.update(users).set({ currentPeriodCalls: 700, currentPeriodAgentRuns: 400 }).where(eq(users.id, who));
        await leave(teamId, who);
        const { currentPeriodCalls: calls, currentPeriodAgentRuns: runs, currentPeriodStart: start } = await row(who);
        // Invitations to one address are limited by the day.
        await db.update(organizationInvites).set({ createdAt: new Date(Date.now() - 2 * DAY * 1000) });
        await join(teamId, owner, who);
        expect(await plans(who)).toEqual(["pro, own free"]);
        return { calls, runs, start };
      };
      const first = await loseSeat();
      expect(first).toMatchObject({ calls: 0, runs: 0 });
      expect(await loseSeat()).toEqual({ calls: 700, runs: 400, start: first.start });

      /** A minute short of a month ago, as Postgres counts one, or past it. */
      const aMonthAgo = (minutes: number) =>
        db
          .update(users)
          .set({ freshAllowanceAt: sql`now() - interval '1 month' + ${minutes} * interval '1 minute'` })
          .where(eq(users.id, who));
      await aMonthAgo(1);
      expect(await loseSeat()).toMatchObject({ calls: 700, runs: 400 });
      await aMonthAgo(-1);
      expect(await loseSeat()).toMatchObject({ calls: 0, runs: 0 });
      expect(Date.now() - (await row(who)).freshAllowanceAt!.getTime()).toBeLessThan(60_000);
    });

    it("keeps Pro until the last seat of two is gone", async () => {
      const who = await person();
      const [a, b] = [await teamOf(who), await teamOf(who)];
      await teamPays(a.teamId, 2);
      await teamPays(b.teamId, 2);
      await leave(a.teamId, who);
      expect(await plans(who)).toEqual(["pro, own free"]);
      await leave(b.teamId, who);
      expect(await plans(who)).toEqual(["free"]);
    });

    it("leaves everybody as they are on a team that never paid", async () => {
      const who = await person("free", 200);
      const before = await row(who);
      const { teamId } = await teamOf(who);
      await leave(teamId, who);
      expect(await row(who)).toEqual(before);
    });

    it("of two teams left at once, the later one sees the other", async () => {
      const who = await person();
      const [a, b] = [await teamOf(who), await teamOf(who)];
      await teamPays(a.teamId, 2);
      await teamPays(b.teamId, 2);
      const { both } = await db.transaction(async (tx) => {
        await lockPlan(tx, who);
        const both = Promise.all([leave(a.teamId, who), leave(b.teamId, who)]);
        // Each has taken the person off its team, and waits for their plan.
        await untilWaitingOn(db, tx, 2);
        return { both };
      });
      expect(await both).toEqual(["removed", "removed"]);
      expect(await plans(who)).toEqual(["free"]);
    });
  });

  describe("a person's own subscription, while they have a seat", () => {
    async function subscriber() {
      const userId = await person("pro");
      const customer = id("cus");
      await db.update(users).set({ stripeCustomerId: customer }).where(eq(users.id, userId));
      const own = (status: string) => {
        const sub = subscription(`sub_own_${userId}`, customer, { status }, 1);
        atStripe.set(sub.id, sub);
        return deliver("customer.subscription.updated", sub);
      };
      await own("active");
      return { userId, own };
    }

    it("ends without ending Pro, and they leave with Free", async () => {
      const { userId, own } = await subscriber();
      const { teamId } = await teamOf(userId);
      await teamPays(teamId, 2);
      await own("canceled");
      expect(await plans(userId)).toEqual(["pro, own free"]);
      await leave(teamId, userId);
      expect(await plans(userId)).toEqual(["free"]);
    });

    it("starts, and they leave with Pro", async () => {
      const { userId, own } = await subscriber();
      await own("canceled");
      const { teamId } = await teamOf(userId);
      await teamPays(teamId, 2);
      await own("active");
      expect(await plans(userId)).toEqual(["pro, own pro"]);
      await leave(teamId, userId);
      expect(await plans(userId)).toEqual(["pro"]);
    });

    it("is told apart from what the team pays, for the Billing page", async () => {
      const { userId, own } = await subscriber();
      expect(await seatOf(db, userId)).toBeUndefined();
      const { teamId, owner } = await teamOf(userId);
      await teamPays(teamId, 2);
      expect(await seatOf(db, userId)).toEqual({ teams: ["Fixture team"], hasOwn: true });
      expect(await seatOf(db, owner)).toEqual({ teams: ["Fixture team"], hasOwn: false });
      // Stripe still has it, and may still charge: they must be able to cancel.
      for (const status of ["past_due", "unpaid", "paused", "incomplete"]) {
        await own(status);
        expect(await seatOf(db, userId), status).toMatchObject({ hasOwn: true });
      }
      await own("canceled");
      expect(await seatOf(db, userId)).toEqual({ teams: ["Fixture team"], hasOwn: false });
      await teamPays(teamId, 1);
      expect(await seatOf(db, userId)).toBeUndefined();
    });

    it("is not touched by what the team pays, even for the owner", async () => {
      const { userId } = await subscriber();
      const teamId = await team(userId);
      capture.mockClear();
      await teamPays(teamId, 1);
      await teamPays(teamId, 1, { status: "canceled" });
      expect(await plans(userId)).toEqual(["pro"]);
      const rows = await db.select().from(subscriptions).where(eq(subscriptions.userId, userId));
      expect(rows.map((r) => [r.stripeSubscriptionId, r.status])).toEqual([[`sub_own_${userId}`, "active"]]);
      expect(capture).not.toHaveBeenCalled();
    });
  });

  describe("paying", () => {
    it.each([
      ["past_due", "pro, own free"],
      ["trialing", "pro, own free"],
      ["unpaid", "free"],
      ["canceled", "free"],
      ["incomplete", "free"],
      ["paused", "free"],
    ])("%s: %s", async (status, plan) => {
      const { owner, teamId } = await teamOf();
      await teamPays(teamId, 1);
      await teamPays(teamId, 1, { status });
      expect(await plans(owner)).toEqual([plan]);
    });

    it("a failed renewal keeps the seats while Stripe tries again", async () => {
      const { owner, teamId } = await teamOf();
      await teamPays(teamId, 1);
      const { stripeCustomerId: customer, stripeSubscriptionId: subId } = await billing(teamId);
      atStripe.set(subId!, { ...atStripe.get(subId!)!, status: "past_due" });
      const invoice = { object: "invoice", customer, parent: { subscription_details: { subscription: subId } } };
      expect(await deliver("invoice.payment_failed", invoice)).toMatchObject({
        action: "payment failed: team subscription past_due, 1 seats",
      });
      expect(await billing(teamId)).toMatchObject({ status: "past_due" });
      expect(await plans(owner)).toEqual(["pro, own free"]);
    });

    it.each([
      ["the portal's way", { cancel_at: PERIOD_START + 31 * DAY }],
      ["the other way", { cancel_at_period_end: true }],
    ])("a cancellation scheduled %s keeps the seats until then, and says when", async (_how, over) => {
      const { owner, teamId } = await teamOf();
      await teamPays(teamId, 1, over);
      expect((await billing(teamId)).endsAt).toEqual(new Date((PERIOD_START + 31 * DAY) * 1000));
      expect(await plans(owner)).toEqual(["pro, own free"]);
    });

    it("a second subscription changes nothing while the first counts, and replaces it once it has ended", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const { owner, teamId } = await teamOf();
      await teamPays(teamId, 1);
      const first = (await billing(teamId)).stripeSubscriptionId!;
      const second = id("sub");
      await teamPays(teamId, 9, {}, second);
      expect(await billing(teamId)).toMatchObject({ stripeSubscriptionId: first, seats: 1 });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("pays twice"));
      warn.mockRestore();

      await teamPays(teamId, 1, { status: "canceled" }, first);
      await teamPays(teamId, 2, {}, second);
      expect(await billing(teamId)).toMatchObject({ stripeSubscriptionId: second, seats: 2 });
      await teamPays(teamId, 1, { status: "canceled" }, first);
      expect(await billing(teamId)).toMatchObject({ stripeSubscriptionId: second, status: "active" });
      expect(await plans(owner)).toEqual(["pro, own free"]);
    });

    it("a subscription that Stripe does not have ends the seats; no answer fails the delivery", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const { owner, teamId } = await teamOf();
      await teamPays(teamId, 1);
      retrieve.mockRejectedValueOnce(new Stripe.errors.StripeConnectionError({ type: "api_error", message: "no answer" }));
      await expect(teamPays(teamId, 1, { status: "canceled" })).rejects.toThrow("no answer");
      expect(await plans(owner)).toEqual(["pro, own free"]);
      retrieve.mockRejectedValueOnce(
        new Stripe.errors.StripeInvalidRequestError({ type: "invalid_request_error", code: "resource_missing", message: "none" })
      );
      expect(await teamPays(teamId, 1)).toMatchObject({ action: "team subscription missing → no seats" });
      expect(await plans(owner)).toEqual(["free"]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(teamId));
      warn.mockRestore();
    });

    it("a team's checkout never makes its customer a person's, even when the event names one", async () => {
      const { owner, teamId } = await teamOf();
      await teamPays(teamId, 1);
      const { stripeCustomerId: customer } = await billing(teamId);
      const session = { object: "checkout.session", mode: "subscription", client_reference_id: owner, customer };
      expect(await deliver("checkout.session.completed", session)).toMatchObject({ action: "team checkout completed" });
      expect((await row(owner)).stripeCustomerId).toBeNull();
    });

    it("asks Stripe only once nobody else is changing the team", async () => {
      const { owner, teamId } = await teamOf();
      await teamPays(teamId, 1);
      retrieve.mockClear();
      const { delivery } = await db.transaction(async (tx) => {
        await lockOrganization(tx, teamId);
        const delivery = teamPays(teamId, 1, { status: "canceled" });
        await untilWaitingOn(db, tx, 1);
        expect(retrieve).not.toHaveBeenCalled();
        return { delivery };
      });
      await delivery;
      expect(await plans(owner)).toEqual(["free"]);
    });

    describe("a price that is not a seat's", () => {
      const priced = (price: string, quantity: number) => ({
        items: {
          data: [{ quantity, current_period_start: PERIOD_START, current_period_end: PERIOD_START + 31 * DAY, price: { id: price } }],
        },
      });
      let warn: { mockRestore: () => void };
      beforeEach(() => {
        warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      });
      afterEach(() => warn.mockRestore());

      it("gives no seats", async () => {
        const { owner, teamId } = await teamOf();
        expect(await teamPays(teamId, 1, priced("price_other", 9))).toMatchObject({ action: "team subscription has no seat price" });
        expect(await plans(owner)).toEqual(["free"]);
        expect(await billing(teamId)).toMatchObject({ seats: 0, stripeSubscriptionId: null });
      });

      it("put on a team's subscription later leaves its seats as they were, and the subscription can still end", async () => {
        const { owner, teamId } = await teamOf();
        await teamPays(teamId, 1);
        await teamPays(teamId, 1, priced("price_other", 9));
        expect(await billing(teamId)).toMatchObject({ seats: 1, stripePriceId: "price_seat", status: "active" });
        await teamPays(teamId, 1, { ...priced("price_other", 9), status: "canceled" });
        expect(await plans(owner)).toEqual(["free"]);
      });

      it("that was one when the team bought still is", async () => {
        const { teamId } = await teamOf();
        await teamPays(teamId, 1);
        vi.stubEnv("STRIPE_SEAT_MONTHLY_PRICE_ID", "price_new");
        await teamPays(teamId, 4);
        vi.unstubAllEnvs();
        expect(await billing(teamId)).toMatchObject({ seats: 4 });
      });
    });

    it("a person whose Pro was set by hand keeps it after the seat", async () => {
      const who = await person("pro");
      const { teamId } = await teamOf(who);
      await teamPays(teamId, 2);
      await teamPays(teamId, 2, { status: "canceled" });
      expect(await plans(who)).toEqual(["pro"]);
    });
  });

  describe("the nightly pass", () => {
    it("gives a deleted person's seat to the next one", async () => {
      const [first, second] = [await person(), await person()];
      const { teamId } = await teamOf(first, second);
      await teamPays(teamId, 2);
      await db.delete(users).where(eq(users.id, first));
      expect(await plans(second)).toEqual(["free"]);
      expect(await settleEverybody(db)).toMatchObject({ failed: 0 });
      expect(await plans(second)).toEqual(["pro, own free"]);
    });

    it("takes back a seat that is not there, and touches nobody who is right", async () => {
      const { owner, teamId } = await teamOf();
      await teamPays(teamId, 1);
      const right = await row(owner);
      const wrong = await person("pro");
      await db.update(users).set({ planWithoutSeat: "free" }).where(eq(users.id, wrong));
      const apart = await person("free", 200);
      const before = await row(apart);
      await settleEverybody(db);
      expect(await plans(wrong)).toEqual(["free"]);
      expect(await row(owner)).toEqual(right);
      expect(await row(apart)).toEqual(before);
    });

    it("takes no seat when it would take many at once, says so, and still gives the ones that are due", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const wrong = await Promise.all(Array.from({ length: 20 }, () => person("pro")));
      await db.update(users).set({ planWithoutSeat: "free" }).where(inArray(users.id, wrong));
      const { owner, teamId } = await teamOf();
      await teamPays(teamId, 1);
      await db.update(users).set({ plan: "free", planWithoutSeat: null }).where(eq(users.id, owner));

      expect(await settleEverybody(db)).toMatchObject({ failed: 0, refused: 20 });
      expect(new Set(await plans(...wrong))).toEqual(new Set(["pro, own free"]));
      expect(await plans(owner)).toEqual(["pro, own free"]);
      expect(sendSlack).toHaveBeenCalledWith("alerts", { text: expect.stringContaining("20 people") });
      error.mockRestore();
      await db.delete(users).where(inArray(users.id, wrong));
    });

    it("goes on past a person it cannot settle", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const { owner, teamId } = await teamOf();
      await teamPays(teamId, 1);
      await db.update(users).set({ plan: "free", planWithoutSeat: null }).where(eq(users.id, owner));
      let calls = 0;
      const flaky = new Proxy(db, {
        get: (target, key) =>
          key === "transaction"
            ? (run: Parameters<Database["transaction"]>[0]) =>
                calls++ === 0 ? Promise.reject(new Error("once")) : target.transaction(run)
            : Reflect.get(target, key),
      });
      const result = await settleEverybody(flaky);
      expect(result.failed).toBe(1);
      expect(calls).toBe(result.checked);
      error.mockRestore();
    });
  });
});
