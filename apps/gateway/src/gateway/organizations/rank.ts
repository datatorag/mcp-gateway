/** The rank rule, on its own because the Team page asks it too: what the page
 * offers and what the server allows are one function. */
import type { OrganizationRole } from "@datatorag-mcp/db";

/** Whether someone with role `actor` may give, or take away, `target`.
 * Nobody manages a role equal to or above their own. */
export function mayManage(actor: OrganizationRole, target: OrganizationRole): boolean {
  if (actor === "owner") return target !== "owner";
  return actor === "admin" && target === "member";
}
