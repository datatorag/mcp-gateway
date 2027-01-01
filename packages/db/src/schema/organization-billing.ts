import { sql } from "drizzle-orm";
import { check, integer, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { organizations } from "./organizations";
import type { SubscriptionStatus } from "./subscriptions";

/**
 * What an organization pays for: seats, each of which is Pro for one member.
 *
 * One row per organization that has ever started a purchase; none means that
 * nobody in it has a seat. The organization is its own Stripe customer and
 * never shares its owner's: an event for a person's customer decides that
 * person's own plan.
 *
 * The subscription's columns say what Stripe held when it was last read, and
 * are null until there is a subscription.
 */
export const organizationBilling = pgTable(
  "organization_billing",
  {
    // NO ACTION: the row of an organization that may still be charged cannot be
    // deleted. Setting `deleted_at` does not stop a charge.
    organizationId: uuid("organization_id")
      .primaryKey()
      .references(() => organizations.id, { onDelete: "no action" }),
    stripeCustomerId: text("stripe_customer_id").notNull().unique(),
    stripeSubscriptionId: text("stripe_subscription_id").unique(),
    stripePriceId: text("stripe_price_id"),
    status: text("status").$type<SubscriptionStatus>(),
    // Seats paid for. Who holds one is worked out from the members.
    seats: integer("seats").notNull().default(0),
    currentPeriodStart: timestamp("current_period_start", { withTimezone: true }),
    currentPeriodEnd: timestamp("current_period_end", { withTimezone: true }),
    // When a cancellation takes effect; null when none is scheduled.
    endsAt: timestamp("ends_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check("organization_billing_seats_not_negative", sql`${table.seats} >= 0`),
    check(
      "organization_billing_seats_need_subscription",
      sql`${table.seats} = 0 or (${table.stripeSubscriptionId} is not null and ${table.status} is not null)`
    ),
  ]
);
