import { index, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { users } from "./users";
import { organizations } from "./organizations";

/** The kind of a rule's subject. `subject_id` holds the id the kind names,
 * if any. */
export const ACCESS_RULE_SUBJECT_KINDS = ["organization", "everyone", "group", "member"] as const;
export type AccessRuleSubjectKind = (typeof ACCESS_RULE_SUBJECT_KINDS)[number];

/** The kind of a rule's target; `target` holds its name. */
export const ACCESS_RULE_TARGET_KINDS = ["connector", "grouping", "tool"] as const;
export type AccessRuleTargetKind = (typeof ACCESS_RULE_TARGET_KINDS)[number];

export const ACCESS_RULE_STATES = ["available", "blocked", "allowed", "ask", "off"] as const;
export type AccessRuleState = (typeof ACCESS_RULE_STATES)[number];

/**
 * One access rule in one organization; it cascades with the organization.
 * Every kind and state is text with a TS union, like `users.role`.
 */
export const accessRules = pgTable(
  "access_rules",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    subjectKind: text("subject_kind").$type<AccessRuleSubjectKind>().notNull(),
    // No foreign key: what it names depends on the kind.
    subjectId: uuid("subject_id"),
    targetKind: text("target_kind").$type<AccessRuleTargetKind>().notNull(),
    target: text("target").notNull(),
    state: text("state").$type<AccessRuleState>().notNull(),
    // SET NULL: deleting the account that wrote a rule keeps the rule.
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("access_rules_organization_idx").on(table.organizationId)]
);
