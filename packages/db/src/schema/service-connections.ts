import { index, integer, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { users } from "./users";
import { organizations } from "./organizations";

export const serviceConnections = pgTable(
  "service_connections",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    // The organization this row belongs to; null is the personal space,
    // which is every row written before organizations existed.
    organizationId: uuid("organization_id").references(() => organizations.id, {
      onDelete: "cascade",
    }),
    service: text("service").notNull(), // e.g. "google-workspace"
    // SCRUM-442: the tokens, sealed (apps/gateway token-crypto.ts). The only
    // copy there is: the plain columns were dropped (SCRUM-505).
    accessTokenSealed: text("access_token_sealed"),
    refreshTokenSealed: text("refresh_token_sealed"),
    scopes: text("scopes"),
    tokenExpiresAt: timestamp("token_expires_at", { withTimezone: true }),
    connectedAt: timestamp("connected_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // SCRUM-190: what the last provider refresh said. A reason code only
    // (gateway refresh-failure.ts), never a token or a provider's body.
    lastRefreshAt: timestamp("last_refresh_at", { withTimezone: true }),
    lastRefreshError: text("last_refresh_error"),
    refreshPermanentFailures: integer("refresh_permanent_failures").notNull().default(0),
  },
  // Every plugin CallTool resolves the user's token by (user_id, service); the
  // dashboard/setup routes scan by user_id alone (covered by the leftmost
  // prefix). Non-unique: a user can hold multiple connections for one service
  // (multi-account), mapped via connected_accounts.
  (table) => [
    index("idx_service_connections_user_service").on(
      table.userId,
      table.service
    ),
  ]
);
