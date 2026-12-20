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
 */

import { BUILT_IN_TOOLS as SERVED_BUILTINS } from "../mcp-server";
import { SCRAPE_TOOLS } from "../scrape/tools";
import { CONNECTABLE_SERVICES as SERVED_SERVICES } from "@/app/dashboard/connections/service-registry";

const MAIN_ADMIN_SERVICES: readonly string[] = ["brevo", "slack", "posthog"];

const MAIN_ADMIN_BUILTINS: readonly string[] = [
  "tests_run",
  "tests_status",
  "tests_results",
  ...SCRAPE_TOOLS.map((record) => record.name),
  "scrape_result",
];

type MainBuiltin = (typeof SERVED_BUILTINS)[number] & { audience?: "admin" };
type MainService = (typeof SERVED_SERVICES)[number] & { audience?: "admin" };

export const BUILT_IN_TOOLS: MainBuiltin[] = SERVED_BUILTINS.map((t) =>
  MAIN_ADMIN_BUILTINS.includes(t.definition.name) ? { ...t, audience: "admin" as const } : t
);

export const CONNECTABLE_SERVICES: MainService[] = SERVED_SERVICES.map((s) =>
  MAIN_ADMIN_SERVICES.includes(s.id) ? { ...s, audience: "admin" as const } : s
);

/** Main's derivation: every service with no audience. */
export const PUBLIC_SERVICE_IDS: readonly string[] = CONNECTABLE_SERVICES.filter((s) => !s.audience).map((s) => s.id);
