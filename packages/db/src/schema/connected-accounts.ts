import { sql } from "drizzle-orm";
import {
  boolean,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { users } from "./users";
import { spaceOrganizationId } from "./organizations";
import { serviceConnections } from "./service-connections";

export const connectedAccounts = pgTable(
  "connected_accounts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    organizationId: spaceOrganizationId("cascade"),
    connectorType: text("connector_type").notNull(), // "google-workspace", "atlassian"
    label: text("label"), // display label: "work", "personal"
    accountEmail: text("account_email").notNull(), // routing key
    // The provider's own id for what one grant covers, where one login can
    // hold several: a Notion workspace id. Null for Google and Atlassian, so
    // their rows stay unique on (user, connector, email) exactly as before
    // (SCRUM-366).
    externalAccountId: text("external_account_id"),
    serviceConnectionId: uuid("service_connection_id")
      .notNull()
      .references(() => serviceConnections.id, { onDelete: "cascade" }),
    isDefault: boolean("is_default").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    // One row per account per space. NULLS NOT DISTINCT: a null counts as
    // one value. For the organization that means two personal rows for the
    // same account collide, while the same account in an organization is a
    // row of its own. For the external id it means two Google rows with the
    // same email collide; two Notion workspaces under one email do not.
    // organization_id is second so a read by user and space can use the
    // key's index.
    unique("connected_accounts_space_account_unique")
      .on(
        table.userId,
        table.organizationId,
        table.connectorType,
        table.accountEmail,
        table.externalAccountId
      )
      .nullsNotDistinct(),
    // At most one default account per login, space, and service: a call
    // that names no account runs as the default, so there must never be two
    // to choose between. In the database this index is NULLS NOT DISTINCT,
    // so a login's personal rows, whose organization_id is null, are one
    // group per service. An index cannot say that here, so the migration
    // that creates it adds the words by hand, and a test pins the result.
    uniqueIndex("connected_accounts_one_default_uq")
      .on(table.userId, table.organizationId, table.connectorType)
      .where(sql`${table.isDefault}`),
  ]
);
