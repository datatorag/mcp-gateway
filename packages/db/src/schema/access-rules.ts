import { index, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { users } from "./users";
import { organizations } from "./organizations";

/** Who a rule is about, inside one organization. `subject_id` is null for
 * `organization` and `everyone`, a group id for `group`, a user id for
 * `member`. */
export const ACCESS_RULE_SUBJECT_KINDS = ["organization", "everyone", "group", "member"] as const;
export type AccessRuleSubjectKind = (typeof ACCESS_RULE_SUBJECT_KINDS)[number];

/** What a rule is about: a whole connector, a grouping of its tools (reads,
 * writes), or one tool. `target` names it. */
export const ACCESS_RULE_TARGET_KINDS = ["connector", "grouping", "tool"] as const;
export type AccessRuleTargetKind = (typeof ACCESS_RULE_TARGET_KINDS)[number];

export const ACCESS_RULE_STATES = ["available", "blocked", "allowed", "ask", "off"] as const;
export type AccessRuleState = (typeof ACCESS_RULE_STATES)[number];

/**
 * One access rule in one organization. A rule is never updated, only
 * replaced: the write path removes the old row and inserts a new one, and
 * records both in `access_rule_events`.
 *
 * All the kinds are unconstrained text with TS unions, like `users.role`:
 * the reader decides, and a value it does not know grants nothing.
 */
export const accessRules = pgTable(
  "access_rules",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    subjectKind: text("subject_kind").$type<AccessRuleSubjectKind>().notNull(),
    // No foreign key: it names a user or a group depending on the kind.
    subjectId: uuid("subject_id"),
    targetKind: text("target_kind").$type<AccessRuleTargetKind>().notNull(),
    target: text("target").notNull(),
    state: text("state").$type<AccessRuleState>().notNull(),
    // SET NULL: a rule stays in force after the admin who wrote it leaves.
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("access_rules_organization_idx").on(table.organizationId)]
);
