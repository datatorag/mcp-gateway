/**
 * What a team pays for, as Stripe says it.
 *
 * A team is its own Stripe customer, never its owner's: an event for a
 * person's customer decides that person's own plan (`webhook-handlers.ts`).
 * An event for a team's customer is a signal to read the subscription and
 * record it here, and then to bring everybody on the team in line
 * (`seats.ts`).
 */
import type Stripe from "stripe";
import { eq } from "drizzle-orm";
import { envValue } from "@datatorag-mcp/config";
import { organizationBilling, organizations, type SubscriptionStatus, type Tx } from "@datatorag-mcp/db";
import { isMissing, readSubscription, subscriptionPeriod } from "./read-subscription";
import { SEATS_COUNT, settleTeam } from "./seats";

/** The team this Stripe customer is, or null when it is not a team's. */
export async function teamOfCustomer(tx: Tx, customerId: string | null | undefined): Promise<string | null> {
  if (!customerId) return null;
  const [row] = await tx
    .select({ id: organizationBilling.organizationId })
    .from(organizationBilling)
    .where(eq(organizationBilling.stripeCustomerId, customerId));
  return row?.id ?? null;
}

/** The prices of a seat, where they are set. */
function seatPrices(): string[] {
  return [envValue("STRIPE_SEAT_MONTHLY_PRICE_ID"), envValue("STRIPE_SEAT_YEARLY_PRICE_ID")].filter(Boolean);
}

const counts = (status: string | null) => SEATS_COUNT.includes(status as SubscriptionStatus);

/** When a cancellation takes effect. The portal schedules one with
 * `cancel_at` and leaves the boolean false. */
function endsAt(sub: Stripe.Subscription, periodEnd: Date): Date | null {
  if (sub.cancel_at != null) return new Date(sub.cancel_at * 1000);
  return sub.cancel_at_period_end ? periodEnd : null;
}

/** Reads the team's subscription from Stripe, records it, and gives or takes
 * the seats. */
export async function applyTeamSubscription(tx: Tx, organizationId: string, subscriptionId: string): Promise<string> {
  // The team's row first, the order every other writer to a team takes. Not
  // `lockOrganization`, which answers no for a deleted team: Stripe may still
  // be charging for one.
  await tx.select({ id: organizations.id }).from(organizations).where(eq(organizations.id, organizationId)).for("update");
  const [stored] = await tx
    .select({
      subscriptionId: organizationBilling.stripeSubscriptionId,
      priceId: organizationBilling.stripePriceId,
      status: organizationBilling.status,
      seats: organizationBilling.seats,
    })
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, organizationId));
  const isStored = stored.subscriptionId === subscriptionId;
  const write = (values: Partial<typeof organizationBilling.$inferInsert>) =>
    tx
      .update(organizationBilling)
      .set({ ...values, updatedAt: new Date() })
      .where(eq(organizationBilling.organizationId, organizationId));

  let sub: Stripe.Subscription;
  try {
    sub = await readSubscription(subscriptionId);
  } catch (err) {
    // As for a person: asking again would most likely get the same answer, and
    // the seats would stay for good. A key for another account or mode gets it
    // too, hence the line.
    if (!isMissing(err)) throw err;
    console.warn(`[stripe-webhook] Stripe has no subscription ${subscriptionId}, of team ${organizationId}`);
    if (!isStored) return "team subscription missing, not the one recorded";
    await write({ status: "canceled" });
    await settleTeam(tx, organizationId);
    return "team subscription missing → no seats";
  }

  // A team has one subscription. One that ended makes room for the next, and
  // its own late events must not undo that one.
  if (!isStored && counts(stored.status)) {
    if (counts(sub.status)) {
      console.warn(`[stripe-webhook] team ${organizationId} pays twice: ${sub.id} beside ${stored.subscriptionId}`);
    }
    return `team subscription ${sub.status}, not the one recorded`;
  }
  const period = subscriptionPeriod(sub);
  const item = sub.items.data[0];
  // Only a seat's price buys seats. The one that the team bought at stays one
  // after the configured prices change. With any other, what is recorded
  // stands, and the subscription can still end.
  const isSeat = seatPrices().includes(item.price.id) || (isStored && item.price.id === stored.priceId);
  if (!isSeat) {
    console.warn(`[stripe-webhook] ${sub.id} of team ${organizationId} has the price ${item.price.id}, which is not a seat's`);
    if (!isStored) return "team subscription has no seat price";
  }
  // More seats count once they are paid for. Ours are paid before Stripe takes
  // them; a number raised in its dashboard may not be.
  const unpaid = isStored && sub.status === "past_due" && (item.quantity ?? 0) > stored.seats;
  const seats = isSeat && !unpaid ? (item.quantity ?? 0) : stored.seats;
  await write({
    stripeSubscriptionId: sub.id,
    stripePriceId: isSeat ? item.price.id : stored.priceId,
    status: sub.status as SubscriptionStatus,
    seats,
    currentPeriodStart: period.start,
    currentPeriodEnd: period.end,
    endsAt: endsAt(sub, period.end),
  });
  await settleTeam(tx, organizationId);
  return `team subscription ${sub.status}, ${counts(sub.status) ? seats : 0} seats`;
}
