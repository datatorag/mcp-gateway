import type Stripe from "stripe";
import { getStripe } from "../../lib/stripe";

/** How long a delivery waits for Stripe. It holds a database connection
 * meanwhile, and Stripe redelivers, so it makes one attempt. */
const RETRIEVE_OPTIONS = { timeout: 10_000, maxNetworkRetries: 0 } as const;

/** The subscription as Stripe holds it now. The caller holds the lock on what
 * it will write, taken before this read. */
export function readSubscription(subscriptionId: string): Promise<Stripe.Subscription> {
  return getStripe().subscriptions.retrieve(subscriptionId, {}, RETRIEVE_OPTIONS);
}

/** Whether Stripe answered that it has no such object. */
export function isMissing(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === "resource_missing";
}

/** Since API version 2025-03-31 (SDK v18+), the billing period lives on the
 * subscription ITEM, not the subscription. Ours carry exactly one price, so
 * the first item is the subscription's period. */
export function subscriptionPeriod(sub: Stripe.Subscription): { start: Date; end: Date } {
  const item = sub.items.data[0];
  return {
    start: new Date(item.current_period_start * 1000),
    end: new Date(item.current_period_end * 1000),
  };
}
