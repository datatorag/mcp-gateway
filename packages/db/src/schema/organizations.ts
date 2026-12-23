import { sql } from "drizzle-orm";
import { check, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { users } from "./users";

/** The organization's kind; text with a TS union, like `users.role`. */
export const ORGANIZATION_KINDS = ["company", "household"] as const;
export type OrganizationKind = (typeof ORGANIZATION_KINDS)[number];

/**
 * The shape of `organizations.slug`: lowercase consonants and digits, with
 * no vowel and no digit that reads as one, so a slug never spells a word,
 * and no character that is easily mistaken for another.
 */
export const ORGANIZATION_SLUG_ALPHABET = "256789bcdfghjkmnpqrstvwxz";
export const ORGANIZATION_SLUG_LENGTH = 12;

/**
 * An organization. Rows in other tables point at it through
 * `spaceOrganizationId`; null there means the personal space. No code reads
 * these tables yet.
 */
export const organizations = pgTable(
  "organizations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    kind: text("kind").$type<OrganizationKind>().notNull(),
    // The display name, which can change.
    name: text("name").notNull(),
    // The organization's address code: generated, never changed, and never
    // given to another organization.
    slug: text("slug").notNull().unique(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    // Who made it. Nullable and SET NULL: deleting an account must not delete
    // an organization.
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    // Set when the organization is deleted. The row stays, so the unique key
    // on `slug` keeps its code from being issued again and the history rows
    // that point at it still have a row to point at.
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    check(
      "organizations_slug_shape",
      sql`${table.slug} ~ ${sql.raw(`'^[${ORGANIZATION_SLUG_ALPHABET}]{${ORGANIZATION_SLUG_LENGTH}}$'`)}`
    ),
  ]
);

/**
 * The `organization_id` column, nullable with no default. Null means the
 * personal space, which is every existing row and every row an insert that
 * does not name it writes. `onDelete` is the table's: access rows cascade
 * with the organization, history refuses the delete.
 */
export const spaceOrganizationId = (onDelete: "cascade" | "no action") =>
  uuid("organization_id").references(() => organizations.id, { onDelete });
