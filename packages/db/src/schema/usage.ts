import {
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uuid,
  date,
  primaryKey,
} from "drizzle-orm/pg-core";
import { users } from "./users";
import { organizations } from "./organizations";

export const usageEvents = pgTable(
  "usage_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    // The organization this row belongs to; null is the personal space,
    // which is every row written before organizations existed. NO ACTION:
    // history outlives an organization, so one with usage rows cannot be
    // hard-deleted (SET NULL would relabel the rows as personal).
    organizationId: uuid("organization_id").references(() => organizations.id, {
      onDelete: "no action",
    }),
    toolName: text("tool_name").notNull(),
    connector: text("connector"),
    accountEmail: text("account_email"),
    status: text("status").notNull(),
    latencyMs: integer("latency_ms").notNull(),
    responseSizeBytes: integer("response_size_bytes"),
    errorMessage: text("error_message"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    idempotencyKey: text("idempotency_key"),
    costUnits: integer("cost_units"),
    argumentsSizeBytes: integer("arguments_size_bytes"),
    client: text("client"),
    /** For gws_run only (SCRUM-227): which raw API call it was, as the
     * service and the method names. Never the arguments or a body. Null for
     * every other tool, so a filter on either field is exact. */
    service: text("service"),
    method: text("method"),
    /** For gws_run only (SCRUM-419): the API resource path the method was
     * called on ("users.messages.attachments", "calendarList"). Service and
     * method alone do not name the call: one method name exists on several
     * resources of a service. Kept only when it has the shape of a resource
     * name (dotted segments of letters); null otherwise. */
    resource: text("resource"),
    /** For gws_run only (SCRUM-419): the names of the parameters the call
     * passed (top-level keys of params and of the body), sorted and
     * comma-joined, "calendarId,maxResults,timeMin". Names only, never a
     * value; null for every other tool and for a call that passed none. */
    paramNames: text("param_names"),
    /** Every tool (SCRUM-520): the names of the call's top-level arguments,
     * account included, sorted and comma-joined, "account,max_results,query".
     * Names only, never a value. A key not shaped like a name is never stored,
     * only counted ("+2 invalid"), and names past 32 are counted as "+N more".
     * Null for a call that passed none. */
    argumentNames: text("argument_names"),
  },
  (table) => [
    index("idx_usage_events_user_created").on(
      table.userId,
      table.createdAt.desc()
    ),
    index("idx_usage_events_user_tool_created").on(
      table.userId,
      table.toolName,
      table.createdAt.desc()
    ),
    // A poll across every user, newest first: "created_at > $1 order by
    // created_at". The two above lead with user_id, so without this the
    // poll is a sequential scan.
    index("idx_usage_events_created_at").on(table.createdAt.desc()),
  ]
);

export const usageEventsDaily = pgTable(
  "usage_events_daily",
  {
    day: date("day").notNull(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    toolName: text("tool_name").notNull(),
    connector: text("connector"),
    calls: integer("calls").notNull(),
    errors: integer("errors").notNull(),
    p50Ms: integer("p50_ms").notNull(),
    p95Ms: integer("p95_ms").notNull(),
    totalBytes: integer("total_bytes").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.day, table.userId, table.toolName] }),
    index("idx_usage_daily_user_day").on(table.userId, table.day),
  ]
);
