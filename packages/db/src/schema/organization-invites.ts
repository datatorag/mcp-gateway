import { sql } from "drizzle-orm";
import { check, index, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { users } from "./users";
import { organizations } from "./organizations";
import type { OrganizationRole } from "./organization-members";

/**
 * An invitation to join an organization, sent to one email address.
 *
 * An invite is open until it is accepted or cancelled, and there is at most
 * one open invite per organization and address. One past `expires_at` is
 * still open: it can no longer be accepted, and it has to be cancelled
 * before the address is invited again.
 */
export const organizationInvites = pgTable(
  "organization_invites",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    // Lowercase, held by a check, so one address has one spelling here.
    // `users.email` keeps the case Google sent, so compare with lower().
    email: text("email").notNull(),
    // The role the person gets by accepting.
    role: text("role").$type<OrganizationRole>().notNull(),
    // sha256 of the token in the link, as hex, held to that shape by a check
    // so the token itself cannot be stored here by mistake.
    tokenHash: text("token_hash").notNull().unique(),
    // The three user columns are nullable and SET NULL: deleting an account
    // keeps the invite.
    invitedBy: uuid("invited_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    acceptedBy: uuid("accepted_by").references(() => users.id, { onDelete: "set null" }),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    cancelledBy: uuid("cancelled_by").references(() => users.id, { onDelete: "set null" }),
  },
  (table) => [
    check("organization_invites_email_lowercase", sql`${table.email} = lower(${table.email})`),
    check("organization_invites_token_hash_shape", sql`${table.tokenHash} ~ '^[0-9a-f]{64}$'`),
    check("organization_invites_expires_after_created", sql`${table.expiresAt} > ${table.createdAt}`),
    check("organization_invites_one_ending", sql`${table.acceptedAt} is null or ${table.cancelledAt} is null`),
    uniqueIndex("organization_invites_one_open_uq")
      .on(table.organizationId, table.email)
      .where(sql`${table.acceptedAt} is null and ${table.cancelledAt} is null`),
    index("organization_invites_organization_created_idx").on(table.organizationId, table.createdAt),
  ]
);
