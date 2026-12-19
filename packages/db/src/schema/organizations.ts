import { pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { users } from "./users";

/** A company, or a household: the same machinery, a different word on the
 * page. Unconstrained text, like `users.role`: the read decides. */
export const ORGANIZATION_KINDS = ["company", "household"] as const;
export type OrganizationKind = (typeof ORGANIZATION_KINDS)[number];

/**
 * An organization: a space beside each member's personal space, with its own
 * address, its own connections and its own access rules.
 *
 * A row that carries `organization_id` null belongs to the personal space,
 * which is what every row written before organizations existed is.
 *
 * The slug is part of the organization's address and never changes once
 * set; nothing enforces that here, the write path does.
 */
export const organizations = pgTable("organizations", {
  id: uuid("id").primaryKey().defaultRandom(),
  kind: text("kind").$type<OrganizationKind>().notNull(),
  name: text("name").notNull(),
  slug: text("slug").notNull().unique(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  // Who made it. Nullable and SET NULL: the organization outlives the
  // account that created it, and deleting that account must not delete
  // every member's space with it.
  createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
});

/**
 * The `organization_id` on a row that lives in one space. Nullable with no
 * default: null is the personal space, which is every row written before
 * organizations existed, and an insert that does not name it stays personal.
 * `onDelete` is the table's choice: rows that belong to the organization go
 * with it, history refuses the delete.
 */
export const spaceOrganizationId = (onDelete: "cascade" | "no action") =>
  uuid("organization_id").references(() => organizations.id, { onDelete });
