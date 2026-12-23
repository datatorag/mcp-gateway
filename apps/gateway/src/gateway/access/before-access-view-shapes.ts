/**
 * The registries as the rules before the access view read them
 * (`before-access-view.ts`): today's entries, each carrying the `audience`
 * key it had before visibility replaced audience.
 *
 * The audience values are written out here, not derived from `visibility` or
 * `entitledTo`, so the before rules decide from the declarations of the code
 * the access view replaced and today's code from the new ones. A change to
 * either side's declarations makes the parity test and the zero-diff command
 * report a difference instead of moving both sides together.
 *
 * Before visibility replaced audience, `audience: "admin"` was declared on
 * the connectors Brevo, Slack, and PostHog, on the three runner built-ins,
 * on every scrape tool, and on `scrape_result`.
 *
 * One exception: a built-in that did not exist then has no declaration from
 * that code to copy, and is named in one of the two lists of
 * `before-access-view-later-builtins.ts`: `STAFF_BUILTINS_ADDED_LATER` when
 * it is for staff only, `PUBLIC_BUILTINS_ADDED_LATER` when it is for
 * everyone. That module says why and what a name there lets pass.
 *
 * This module does not load, and so the zero-diff command does not run, when
 * the lists contradict each other or the registry:
 *
 * - a name read as staff only is also on a public list
 *   (`MAIN_PUBLIC_BUILTINS` or `PUBLIC_BUILTINS_ADDED_LATER`);
 * - a name on a public list is not served at plain `/mcp` on the before
 *   side: it is gone from the registry, or kept off the MCP surface;
 * - a name on `MAIN_PUBLIC_BUILTINS` declares an availability check.
 */

import { BUILT_IN_TOOLS as SERVED_BUILTINS } from "../mcp-server";
import { SCRAPE_TOOLS } from "../scrape/tools";
import { CONNECTABLE_SERVICES as SERVED_SERVICES } from "@/app/dashboard/connections/service-registry";
import { PUBLIC_BUILTINS_ADDED_LATER, STAFF_BUILTINS_ADDED_LATER } from "./before-access-view-later-builtins";

const MAIN_ADMIN_SERVICES: readonly string[] = ["brevo", "slack", "posthog"];

const MAIN_ADMIN_BUILTINS: readonly string[] = [
  "tests_run",
  "tests_status",
  "tests_results",
  ...SCRAPE_TOOLS.map((record) => record.name),
  "scrape_result",
  // The documented exception: staff built-ins added since, by name.
  ...STAFF_BUILTINS_ADDED_LATER,
];

/**
 * The built-ins that were for everyone when the access view shipped: the
 * entries of that code's registry with no `audience`, written out from it
 * and from the answers captured from it. Not derived from today's entries,
 * and not to be edited to follow the product.
 *
 * With `PUBLIC_BUILTINS_ADDED_LATER` it bounds what the before rules may
 * read as staff only. Were a name on either public list read as staff only,
 * the before rules would agree with a change that took the built-in from
 * every user who is not staff, and the zero-diff command would pass it.
 */
export const MAIN_PUBLIC_BUILTINS: readonly string[] = [
  "skills_search",
  "skills_get",
  "skills_create",
  "skills_update",
  "skills_fork",
  "skills_delete",
  "connect",
  "list_connected_accounts",
  "file_download_link",
  "file_upload_link",
  "echo",
];

/** A built-in on a public list is named as staff only on the before side.
 * The class name is all the zero-diff command prints of it. */
export class PublicBuiltinNamedStaffOnly extends Error {
  override name = "PublicBuiltinNamedStaffOnly";
}

/** A built-in on a public list is not served at plain `/mcp` on the before
 * side, or one of `MAIN_PUBLIC_BUILTINS` is gated by configuration. The
 * class name is all the zero-diff command prints of it. */
export class PublicBuiltinNotServed extends Error {
  override name = "PublicBuiltinNotServed";
}

const PUBLIC_BUILTINS: readonly string[] = [...MAIN_PUBLIC_BUILTINS, ...PUBLIC_BUILTINS_ADDED_LATER];

const staffAndPublic = MAIN_ADMIN_BUILTINS.filter((name) => PUBLIC_BUILTINS.includes(name));
if (staffAndPublic.length > 0) {
  throw new PublicBuiltinNamedStaffOnly(
    `${staffAndPublic.join(", ")}: on a public list (MAIN_PUBLIC_BUILTINS or PUBLIC_BUILTINS_ADDED_LATER) and also read as staff only by the rules before the access view. ` +
      "A built-in does not move from a public list to STAFF_BUILTINS_ADDED_LATER: taking it from the users who are not staff is a change at plain /mcp, and the zero-diff command has to report it."
  );
}

type MainBuiltin = (typeof SERVED_BUILTINS)[number] & { audience?: "admin" };
type MainService = (typeof SERVED_SERVICES)[number] & { audience?: "admin" };

export const BUILT_IN_TOOLS: MainBuiltin[] = SERVED_BUILTINS.map((t) =>
  MAIN_ADMIN_BUILTINS.includes(t.definition.name) ? { ...t, audience: "admin" as const } : t
);

/**
 * Every built-in on a public list is served at plain `/mcp` on the before
 * side: in the registry, and not kept off the MCP surface. Without this, a
 * built-in for everyone that is removed, or moved to another surface, is
 * listed on neither side, and the comparison has nothing to report.
 *
 * A name on `MAIN_PUBLIC_BUILTINS` must also declare no availability check,
 * whatever the check answers. None of the eleven had one, and the command's
 * process is given no configuration, so a gated one is built on neither side
 * there and its loss could not be told from its being switched off. A
 * built-in on `PUBLIC_BUILTINS_ADDED_LATER` may be gated by configuration;
 * the command then does not compare it.
 */
const servedAtMcp = (name: string) => {
  const entry = BUILT_IN_TOOLS.find((t) => t.definition.name === name);
  return entry !== undefined && !entry.audience && (!entry.surfaces || entry.surfaces.includes("mcp"));
};
const notServed = PUBLIC_BUILTINS.filter((name) => !servedAtMcp(name));
const gated = MAIN_PUBLIC_BUILTINS.filter((name) => BUILT_IN_TOOLS.some((t) => t.definition.name === name && t.available !== undefined));
if (notServed.length > 0 || gated.length > 0) {
  throw new PublicBuiltinNotServed(
    [
      notServed.length > 0 ? `${notServed.join(", ")}: on a public list and not served at plain /mcp (gone from BUILT_IN_TOOLS, or kept off the MCP surface).` : "",
      gated.length > 0 ? `${gated.join(", ")}: on MAIN_PUBLIC_BUILTINS and declares an availability check.` : "",
      "A built-in for everyone that leaves plain /mcp is a change there, and the zero-diff command has to report it.",
    ]
      .filter((part) => part !== "")
      .join(" ")
  );
}

export const CONNECTABLE_SERVICES: MainService[] = SERVED_SERVICES.map((s) =>
  MAIN_ADMIN_SERVICES.includes(s.id) ? { ...s, audience: "admin" as const } : s
);

/** Main's derivation: every service with no audience. */
export const PUBLIC_SERVICE_IDS: readonly string[] = CONNECTABLE_SERVICES.filter((s) => !s.audience).map((s) => s.id);
