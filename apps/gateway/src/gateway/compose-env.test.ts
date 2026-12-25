import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { envSchema } from "@datatorag-mcp/config";

/* SCRUM-76: the production compose file lists the container's environment
 * one name at a time, so a setting the config schema declares and the file
 * leaves out never reaches the process. The deploy still succeeds and the
 * health check stays green: the salt was missing that way for months, and
 * every salted key in production was null.
 *
 * So every name the schema declares is either passed through, or named
 * below with the reason it is not. A new setting fails here until someone
 * decides which. */
const NOT_PASSED: Record<string, string> = {
  GATEWAY_SHA: "baked into the image at build time (Dockerfile ENV)",
  GATEWAY_PORT: "set to 80 in the file itself",
  NODE_ENV: "set to production in the file itself",
  TEST_RUNNER_ENVIRONMENT: "set to prod in the file itself",
  CRON_SECRET: "read by nothing",
  SKILLS_DENYLIST: "read only by a test, on a laptop",
  PLUGIN_MCP_URLS: "read only by a test, on a laptop",
  DOCKER_HOST_OVERRIDE: "development against remote plugins only",
  POSTHOG_ALLOW_NONPRODUCTION: "lets a non-production process send analytics; production sends without it",
  STRIPE_METER_ID: "metered billing, not built",
  STRIPE_METER_EVENT_NAME: "metered billing, not built",
  STRIPE_PAYG_PRICE_ID: "metered billing, not built",
  LEADS_CONFIRMATION_FROM:
    "the schema's default is the production sender; an empty pass-through would replace it with nothing, so it is added only with a value",
};

const compose = readFileSync(path.resolve(process.cwd(), "../../docker/docker-compose.prod.yml"), "utf8");
/** The value the file gives a name in the gateway's `environment`. */
const passed = (name: string) => compose.match(new RegExp(`^      ${name}: (.+)$`, "m"))?.[1];

describe("the production compose file passes the config through (SCRUM-76)", () => {
  it.each(Object.keys(envSchema.shape))("%s is passed through, or excluded with a reason", (name) => {
    if (name in NOT_PASSED) return;
    expect(passed(name), `${name} is declared by the config schema and missing from docker-compose.prod.yml`).toBeDefined();
  });

  it("names nothing as excluded that the schema no longer declares", () => {
    for (const name of Object.keys(NOT_PASSED)) expect(envSchema.shape).toHaveProperty(name);
  });

  it("passes the salt from the host with no fallback value", () => {
    expect(passed("LEADS_IP_SALT")).toBe("${LEADS_IP_SALT:-}");
  });

  /* SCRUM-510. A compose fallback overrides the schema's default, so the
   * ceiling and the proxy fall back to the schema's own values, and the two
   * secrets to nothing. */
  it("passes the scrape settings, with the schema's defaults as fallbacks", () => {
    expect(passed("APIFY_API_TOKEN")).toBe("${APIFY_API_TOKEN:-}");
    expect(passed("SCRAPE_HOST_HASH_KEY")).toBe("${SCRAPE_HOST_HASH_KEY:-}");
    expect(passed("SCRAPE_DAILY_CEILING_USD")).toBe("${SCRAPE_DAILY_CEILING_USD:-25}");
    expect(passed("SCRAPE_FETCH_PROXY")).toBe("${SCRAPE_FETCH_PROXY:-none}");
  });

  it("the scrape settings' schema: optional secrets, a positive ceiling of 25, a proxy of none or residential", () => {
    const parse = (key: "APIFY_API_TOKEN" | "SCRAPE_HOST_HASH_KEY" | "SCRAPE_DAILY_CEILING_USD" | "SCRAPE_FETCH_PROXY", value: string | undefined) =>
      envSchema.shape[key].safeParse(value);
    expect(parse("APIFY_API_TOKEN", undefined)).toMatchObject({ success: true, data: "" });
    expect(parse("SCRAPE_HOST_HASH_KEY", undefined)).toMatchObject({ success: true, data: "" });
    expect(parse("SCRAPE_HOST_HASH_KEY", "short").success).toBe(false);
    expect(parse("SCRAPE_HOST_HASH_KEY", "k".repeat(32)).success).toBe(true);
    expect(parse("SCRAPE_DAILY_CEILING_USD", undefined)).toMatchObject({ success: true, data: 25 });
    expect(parse("SCRAPE_DAILY_CEILING_USD", "7.5")).toMatchObject({ success: true, data: 7.5 });
    expect(parse("SCRAPE_DAILY_CEILING_USD", "0").success).toBe(false);
    expect(parse("SCRAPE_FETCH_PROXY", undefined)).toMatchObject({ success: true, data: "none" });
    expect(parse("SCRAPE_FETCH_PROXY", "residential")).toMatchObject({ success: true, data: "residential" });
    expect(parse("SCRAPE_FETCH_PROXY", "datacenter").success).toBe(false);
  });

  /* The switch for a watched skill run's approval card. On only when the
   * host says exactly `true`. Every other value is off, as with the schema's
   * other on-or-off key, POSTHOG_ALLOW_NONPRODUCTION: a value nobody can
   * read never turns anything on, and never keeps the gateway from starting. */
  it("passes the skill-run approval card switch, off by default in the file and in the schema", () => {
    expect(passed("SKILL_RUN_APPROVAL_CARD")).toBe("${SKILL_RUN_APPROVAL_CARD:-false}");
    const parse = (value: string | undefined) => envSchema.shape.SKILL_RUN_APPROVAL_CARD.safeParse(value);
    expect(parse(undefined)).toEqual({ success: true, data: false });
    expect(parse("false")).toEqual({ success: true, data: false });
    expect(parse("true")).toEqual({ success: true, data: true });
    for (const other of ["", " ", "TRUE", "True", " true", "true ", "1", "on", "yes", "enabled", "truthy", "false,true"]) {
      expect(parse(other), JSON.stringify(other)).toEqual({ success: true, data: false });
    }
    // The schema's other on-or-off key takes any text too.
    expect(envSchema.shape.POSTHOG_ALLOW_NONPRODUCTION.safeParse("anything")).toEqual({ success: true, data: "anything" });
  });

  it("falls back to the gateway's own base URL for the links in emails, never the localhost default", () => {
    expect(passed("PUBLIC_APP_URL")).toBe("${PUBLIC_APP_URL:-${GATEWAY_BASE_URL:-http://localhost}}");
  });
});
