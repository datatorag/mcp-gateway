import { index, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { users } from "./users";
import { organizations } from "./organizations";
import type { OrganizationRole } from "./organization-members";

export const ORGANIZATION_MEMBER_ACTIONS = ["added", "role_changed", "removed"] as const;
export type OrganizationMemberAction = (typeof ORGANIZATION_MEMBER_ACTIONS)[number];

/**
 * The audit trail of membership. Append-only: rows are inserted, never
 * updated or deleted by the product.
 *
 * `from_role` is null for `added`, `to_role` is null for `removed`.
 * `member_user_id` and `actor_id` are null once that account is deleted.
 */
export const organizationMemberEvents = pgTable(
  "organization_member_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // NO ACTION: the trail outlives the organization, so one with events
    // cannot be hard-deleted.
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "no action" }),
    // SET NULL: the trail keeps that a member joined or left on this date,
    // while a deleted account's identity goes with the account.
    memberUserId: uuid("member_user_id").references(() => users.id, { onDelete: "set null" }),
    action: text("action").$type<OrganizationMemberAction>().notNull(),
    fromRole: text("from_role").$type<OrganizationRole>(),
    toRole: text("to_role").$type<OrganizationRole>(),
    // SET NULL: the trail outlives the account that acted.
    actorId: uuid("actor_id").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("organization_member_events_organization_created_idx").on(
      table.organizationId,
      table.createdAt
    ),
  ]
);
