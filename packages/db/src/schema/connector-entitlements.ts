import { pgTable, text, unique, uuid } from "drizzle-orm/pg-core";
import { organizations } from "./organizations";

/** Who a restricted connector, or one of its tools, is entitled to.
 * `organization` names one organization; `staff` is platform staff (the
 * `users.role` admin); `env_allowlist` is the configured allowlist. */
export const ENTITLEMENT_SUBJECT_KINDS = ["organization", "staff", "env_allowlist"] as const;
export type EntitlementSubjectKind = (typeof ENTITLEMENT_SUBJECT_KINDS)[number];

/**
 * Which connectors (or tools) are made available beyond the public set, and
 * to whom. An entitlement only makes a connector available; what members of
 * an organization may then use is the organization's access rules.
 *
 * `organization_id` is set only for `subject_kind = 'organization'`; `tool`
 * is null for the whole connector.
 */
export const connectorEntitlements = pgTable(
  "connector_entitlements",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    connectorId: text("connector_id").notNull(),
    subjectKind: text("subject_kind").$type<EntitlementSubjectKind>().notNull(),
    organizationId: uuid("organization_id").references(() => organizations.id, {
      onDelete: "cascade",
    }),
    tool: text("tool"),
  },
  (table) => [
    // NULLS NOT DISTINCT: a null organization or a null tool counts as one
    // value, so the same entitlement cannot be written twice.
    unique("connector_entitlements_unique")
      .on(table.connectorId, table.subjectKind, table.organizationId, table.tool)
      .nullsNotDistinct(),
  ]
);
