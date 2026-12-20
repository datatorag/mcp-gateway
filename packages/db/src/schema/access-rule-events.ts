import { index, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { users } from "./users";
import { organizations } from "./organizations";
import type { AccessRuleState, AccessRuleSubjectKind, AccessRuleTargetKind } from "./access-rules";

/** What an event records happened to a rule. */
export const ACCESS_RULE_ACTIONS = ["created", "removed"] as const;
export type AccessRuleAction = (typeof ACCESS_RULE_ACTIONS)[number];

/**
 * The audit trail of access rules. Each row copies the rule's fields, so it
 * still reads after the rule is deleted; `rule_id` is therefore not a
 * foreign key.
 */
export const accessRuleEvents = pgTable(
  "access_rule_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // NO ACTION: history must not be erased, so an organization with events
    // cannot be deleted.
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "no action" }),
    ruleId: uuid("rule_id").notNull(),
    action: text("action").$type<AccessRuleAction>().notNull(),
    subjectKind: text("subject_kind").$type<AccessRuleSubjectKind>().notNull(),
    subjectId: uuid("subject_id"),
    targetKind: text("target_kind").$type<AccessRuleTargetKind>().notNull(),
    target: text("target").notNull(),
    state: text("state").$type<AccessRuleState>().notNull(),
    // SET NULL: deleting the account that acted keeps the event.
    actorId: uuid("actor_id").references(() => users.id, { onDelete: "set null" }),
    note: text("note"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("access_rule_events_organization_created_idx").on(table.organizationId, table.createdAt),
  ]
);
