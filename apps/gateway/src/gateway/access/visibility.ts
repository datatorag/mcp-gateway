/**
 * Who an item is for, declared in code beside the item: a connector record,
 * a built-in, or a row of the restricted plugin tool table.
 *
 * `visibility` is `"public"` (the default when absent) or `"restricted"`. A
 * public item is for everyone. A restricted item is for the users who match
 * one of its `entitledTo` entries, and for nobody when it names none:
 *
 * - `staff`: `users.role` is `admin`, read through `isAdmin`.
 * - `env_allowlist`: the login email is on `GWS_RUN_ALLOWED_ACCOUNTS`, read
 *   through `gws-run-access.ts`.
 *
 * The access view (`access.ts`) resolves the entitlements for a user. A
 * public surface (open discovery, `/tools`, the sitemap, the status page, a
 * public count) reads only `isRestricted`, never a user.
 *
 * Pure types and one predicate: the connector registry, which the browser
 * bundle imports, imports this module.
 */

export type Visibility = "public" | "restricted";

export type Entitlement = "staff" | "env_allowlist";

export interface VisibilityDecl {
  readonly visibility?: Visibility;
  readonly entitledTo?: readonly Entitlement[];
}

/** True when only entitled users may see the item. */
export function isRestricted(item: VisibilityDecl): boolean {
  return item.visibility === "restricted";
}
