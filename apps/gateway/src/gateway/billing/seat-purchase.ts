/**
 * What a team's owner does about seats: buy the first ones, see what more
 * would cost, change the number, and open Stripe's portal for the team.
 *
 * Nothing here gives anybody a seat. Stripe takes the change, and then the
 * subscription is read back and recorded the way an event does it
 * (`team-billing.ts`). No lock is held and no transaction is open while Stripe
 * is asked, but for that one read.
 *
 * WHAT KEEPS A TEAM'S SUBSCRIPTION FROM BEING TAKEN FOR ITS OWNER'S OWN: the
 * team's customer is in its row before a checkout is opened, so it is known
 * for the team's when the first event comes. And nothing sent to Stripe
 * carries a user id, which is how an event finds a person whose customer is
 * not known.
 */
import Stripe from "stripe";
import { count, eq } from "drizzle-orm";
import { hashToken } from "@datatorag-mcp/auth";
import { envValue } from "@datatorag-mcp/config";
import { organizationBilling, organizationMembers, users, type Database } from "@datatorag-mcp/db";
import { getStripe } from "../../lib/stripe";
import { MAX_TEAM_SIZE } from "../organizations/limits";
import { roleIn } from "../organizations/store";
import { readSubscription } from "./read-subscription";
import { seatsCountIn } from "./seats";
import { applyTeamSubscription } from "./team-billing";

export type SeatInterval = "monthly" | "yearly";

/**
 * - `seats_off`: seats are not for sale, because something is not configured.
 * - `not_found`: the person is not on the team.
 * - `owner_only`: they are, and do not own it.
 * - `bad_seats`: not a number, fewer than the people on the team, or more than
 *   a team can have.
 * - `has_seats`, `no_seats`: the team pays already, or does not.
 * - `seats_changed`: the number is not what the page showed any more.
 * - `payment_due`: a payment has failed, so nothing can be added until it is made.
 * - `payment_pending`: a purchase may be going through right now.
 * - `declined`: the payment did not go through, and nothing changed.
 */
export type SeatRefusal =
  | "seats_off"
  | "not_found"
  | "owner_only"
  | "bad_seats"
  | "has_seats"
  | "no_seats"
  | "seats_changed"
  | "payment_due"
  | "payment_pending"
  | "declined";
type Refused = { refused: SeatRefusal };

/** How long the amount that the owner was shown stands. */
const PREVIEW_STANDS_S = 15 * 60;

const settings = () => ({
  monthly: envValue("STRIPE_SEAT_MONTHLY_PRICE_ID"),
  yearly: envValue("STRIPE_SEAT_YEARLY_PRICE_ID"),
  portal: envValue("STRIPE_SEAT_PORTAL_CONFIGURATION_ID"),
  key: envValue("STRIPE_API_KEY"),
});

/** Whether seats can be bought. All four settings, the portal's too: with
 * Stripe's usual portal the owner could change the number and the price
 * without anything here being asked. */
export const seatsForSale = (): boolean => Object.values(settings()).every(Boolean);

/** The team as its owner may act on it, or why not. */
async function asOwner(
  db: Database,
  organizationId: string,
  actorId: string
): Promise<{ people: number; billing: typeof organizationBilling.$inferSelect | undefined } | Refused> {
  if (!seatsForSale()) return { refused: "seats_off" };
  const role = await roleIn(db, organizationId, actorId);
  if (role === null) return { refused: "not_found" };
  if (role !== "owner") return { refused: "owner_only" };
  const [[people], [billing]] = await Promise.all([
    db.select({ n: count() }).from(organizationMembers).where(eq(organizationMembers.organizationId, organizationId)),
    db.select().from(organizationBilling).where(eq(organizationBilling.organizationId, organizationId)),
  ]);
  return { people: people.n, billing };
}

const isSeats = (seats: unknown, people: number): seats is number =>
  Number.isInteger(seats) && (seats as number) >= people && (seats as number) <= MAX_TEAM_SIZE;

/** The team's own Stripe customer, in its row before this returns. */
async function ensureTeamCustomer(db: Database, organizationId: string, ownerId: string): Promise<string> {
  const [owner] = await db.select({ email: users.email }).from(users).where(eq(users.id, ownerId));
  // The key makes two purchases started at once get the same customer. Stripe
  // refuses a key that comes back with another address, so it is part of it.
  const customer = await getStripe().customers.create(
    { email: owner.email, metadata: { organization_id: organizationId } },
    { idempotencyKey: `team-customer-${organizationId}-${hashToken(owner.email)}` }
  );
  await db.insert(organizationBilling).values({ organizationId, stripeCustomerId: customer.id }).onConflictDoNothing();
  const [row] = await db
    .select({ id: organizationBilling.stripeCustomerId })
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, organizationId));
  return row.id;
}

/** Starts the first purchase, or one after the last subscription ended, and
 * answers where to pay. */
export async function buySeats(
  db: Database,
  input: { organizationId: string; actorId: string; seats: unknown; interval: unknown }
): Promise<{ url: string } | Refused> {
  const { organizationId, actorId, seats, interval } = input;
  const team = await asOwner(db, organizationId, actorId);
  if ("refused" in team) return { refused: team.refused };
  if (!isSeats(seats, team.people) || (interval !== "monthly" && interval !== "yearly")) return { refused: "bad_seats" };
  if (seatsCountIn(team.billing?.status)) return { refused: "has_seats" };

  const customer = team.billing?.stripeCustomerId ?? (await ensureTeamCustomer(db, organizationId, actorId));
  const stripe = getStripe();
  // A page for paying that was opened earlier would still take money for a
  // second subscription, so it is closed first. Stripe refuses to close one
  // that was just paid, and knows of its payment before the event is here.
  const open = await stripe.checkout.sessions.list({ customer, status: "open", limit: 100 });
  let pending = false;
  for (const session of open.data) {
    try {
      await stripe.checkout.sessions.expire(session.id);
    } catch (err) {
      if (!(err instanceof Stripe.errors.StripeInvalidRequestError)) throw err;
      pending = true;
    }
  }
  const left = await stripe.subscriptions.list({ customer, limit: 100 });
  if (left.data.some((sub) => seatsCountIn(sub.status))) return { refused: "has_seats" };
  if (pending || left.data.some((sub) => sub.status === "incomplete")) return { refused: "payment_pending" };
  // It gives no seats, and if it were paid after all, the team would pay twice.
  for (const sub of left.data) {
    if (sub.status === "unpaid") await stripe.subscriptions.cancel(sub.id);
  }

  const back = `${envValue("GATEWAY_BASE_URL")}/dashboard/team`;
  const session = await stripe.checkout.sessions.create({
    mode: "subscription",
    customer,
    line_items: [{ price: settings()[interval], quantity: seats }],
    subscription_data: { metadata: { organization_id: organizationId } },
    success_url: `${back}?seats=${organizationId}`,
    cancel_url: back,
  });
  if (!session.url) throw new Error("[seats] Stripe answered a checkout without an address");
  return { url: session.url };
}

type Change = { organizationId: string; actorId: string; from: unknown; to: unknown };

/** The subscription as Stripe has it, when it is the owner's to change from
 * `from` to `to` seats. */
async function changeable(
  db: Database,
  { organizationId, actorId, from, to }: Change
): Promise<{ sub: Stripe.Subscription; item: Stripe.SubscriptionItem; now: number; to: number; customer: string } | Refused> {
  const team = await asOwner(db, organizationId, actorId);
  if ("refused" in team) return { refused: team.refused };
  const { billing, people } = team;
  if (!billing?.stripeSubscriptionId || !seatsCountIn(billing.status)) return { refused: "no_seats" };
  if (!isSeats(to, people) || to === from) return { refused: "bad_seats" };
  const sub = await readSubscription(billing.stripeSubscriptionId);
  if (!seatsCountIn(sub.status)) return { refused: "no_seats" };
  const item = sub.items.data[0];
  const now = item.quantity ?? 0;
  if (now !== from) return { refused: "seats_changed" };
  if (to > now && sub.status === "past_due") return { refused: "payment_due" };
  return { sub, item, now, to, customer: billing.stripeCustomerId };
}

export type SeatPreview = {
  /** Charged now, in the currency's smallest unit. */
  dueNow: number;
  /** Each period from the next one on, before tax. Null when there is none,
   * because the seats end, or when the price is not one amount a seat. */
  each: number | null;
  currency: string;
  interval: SeatInterval;
  /** To be sent back, so that the amount charged is the one shown. */
  at: number;
};

/** What more seats would cost. Changes nothing. */
export async function previewSeats(db: Database, input: Change, now = new Date()): Promise<SeatPreview | Refused> {
  const change = await changeable(db, input);
  if ("refused" in change) return { refused: change.refused };
  const { sub, item, to, customer } = change;
  if (to < change.now) return { refused: "bad_seats" };
  const at = Math.floor(now.getTime() / 1000);
  const invoice = await getStripe().invoices.createPreview({
    customer,
    subscription: sub.id,
    subscription_details: {
      items: [{ id: item.id, quantity: to }],
      proration_behavior: "always_invoice",
      proration_date: at,
    },
  });
  const ending = sub.cancel_at !== null || sub.cancel_at_period_end;
  return {
    dueNow: invoice.amount_due,
    each: ending || item.price.unit_amount === null ? null : item.price.unit_amount * to,
    currency: invoice.currency,
    interval: item.price.recurring?.interval === "year" ? "yearly" : "monthly",
    at,
  };
}

/** Changes the number of seats. More are charged at once, and when that fails
 * nothing changes. Fewer are a credit on the next invoice. */
export async function changeSeats(
  db: Database,
  input: Change & { at?: unknown },
  now = new Date()
): Promise<{ seats: number } | Refused> {
  const change = await changeable(db, input);
  if ("refused" in change) return { refused: change.refused };
  const { sub, item, to } = change;
  const items = [{ id: item.id, quantity: to }];
  if (to > change.now) {
    const { at } = input;
    const age = typeof at === "number" && Number.isInteger(at) ? now.getTime() / 1000 - at : -1;
    if (age < 0 || age > PREVIEW_STANDS_S) return { refused: "seats_changed" };
    try {
      await getStripe().subscriptions.update(sub.id, {
        items,
        proration_behavior: "always_invoice",
        payment_behavior: "error_if_incomplete",
        proration_date: at as number,
      });
    } catch (err) {
      // 402: the card was declined, or its bank wants the owner to confirm.
      if (err instanceof Stripe.errors.StripeError && err.statusCode === 402) return { refused: "declined" };
      throw err;
    }
  } else {
    await getStripe().subscriptions.update(sub.id, { items, proration_behavior: "create_prorations" });
  }
  // The event does the same. This is so that the page is right at once, and a
  // failure here must not say that the change failed.
  try {
    await db.transaction((tx) => applyTeamSubscription(tx, input.organizationId, sub.id));
  } catch (err) {
    console.error("[seats] changed at Stripe, not yet recorded:", err instanceof Error ? err.message : err);
  }
  return { seats: to };
}

/** Where the owner changes the team's card, sees its invoices, and stops. */
export async function openTeamPortal(
  db: Database,
  input: { organizationId: string; actorId: string }
): Promise<{ url: string } | Refused> {
  const team = await asOwner(db, input.organizationId, input.actorId);
  if ("refused" in team) return { refused: team.refused };
  if (!team.billing) return { refused: "no_seats" };
  const session = await getStripe().billingPortal.sessions.create({
    customer: team.billing.stripeCustomerId,
    configuration: settings().portal,
    return_url: `${envValue("GATEWAY_BASE_URL")}/dashboard/team`,
  });
  return { url: session.url };
}
