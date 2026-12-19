import { pgTable, text, unique, uuid } from "drizzle-orm/pg-core";
import { organizations } from "./organizations";

/** The subject of an entitlement row; text with a TS union, like
 * `users.role`. */
export const ENTITLEMENT_SUBJECT_KINDS = ["organization", "staff", "env_allowlist"] as const;
export type EntitlementSubjectKind = (typeof ENTITLEMENT_SUBJECT_KINDS)[number];

/**
 * Connector entitlements: a connector, optionally one tool (`tool` null
 * means the whole connector), and a subject. `organization_id` names the
 * organization for `subject_kind = 'organization'` and cascades with it.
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
