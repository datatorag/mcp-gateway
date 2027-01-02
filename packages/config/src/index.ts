import { z } from "zod";

/** The keys provider tokens are sealed with (SCRUM-442), parsed from
 * `CONNECTION_TOKEN_KEYS`: a comma-separated list of `<id>:<base64 of 32
 * bytes>`. The first entry seals; every entry opens. */
export type ConnectionTokenKeys = {
  sealing: { id: string; key: Buffer };
  byId: Map<string, Buffer>;
};

const KEY_ID = /^[a-z0-9]{1,16}$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** Parse the key list, or throw a sentence naming the variable and the entry's
 * position. Never a value: this is a secret, and the error reaches the log. */
export function parseConnectionTokenKeys(raw: string): ConnectionTokenKeys {
  const fail = (why: string): never => {
    throw new Error(`CONNECTION_TOKEN_KEYS ${why}`);
  };
  if (raw.trim() === "") fail("is empty");
  const byId = new Map<string, Buffer>();
  raw.split(",").forEach((entry, i) => {
    const at = `entry ${i + 1}`;
    const colon = entry.indexOf(":");
    if (colon < 0) fail(`${at} is not <id>:<base64 key>`);
    const id = entry.slice(0, colon).trim();
    const encoded = entry.slice(colon + 1).trim();
    if (!KEY_ID.test(id)) fail(`${at} has an id that is not 1 to 16 of a-z and 0-9`);
    if (byId.has(id)) fail(`${at} repeats an id`);
    if (!BASE64.test(encoded)) fail(`${at} is not base64`);
    const key = Buffer.from(encoded, "base64");
    if (key.length !== 32) fail(`${at} is not a 32-byte key`);
    byId.set(id, key);
  });
  const [id, key] = byId.entries().next().value as [string, Buffer];
  return { sealing: { id, key }, byId };
}

const envSchema = z.object({
  DATABASE_URL: z.string().url(),
  GATEWAY_PORT: z.coerce.number().default(8285),
  GATEWAY_BASE_URL: z.string().default("http://localhost:8285"),
  NODE_ENV: z
    .enum(["development", "production", "test"])
    .default("development"),
  // Google OAuth — web login (minimal scopes)
  GOOGLE_CLIENT_ID: z.string().default(""),
  GOOGLE_CLIENT_SECRET: z.string().default(""),
  // Google OAuth — GWS connection (Workspace scopes)
  GOOGLE_GWS_CLIENT_ID: z.string().default(""),
  GOOGLE_GWS_CLIENT_SECRET: z.string().default(""),
  // Atlassian OAuth — Jira + Confluence
  ATLASSIAN_CLIENT_ID: z.string().default(""),
  ATLASSIAN_CLIENT_SECRET: z.string().default(""),
  // Notion OAuth (SCRUM-366). Optional like the Atlassian pair, so a deploy
  // without them still boots.
  NOTION_OAUTH_CLIENT_ID: z.string().default(""),
  NOTION_OAUTH_CLIENT_SECRET: z.string().default(""),
  // Brevo OAuth (SCRUM-468): a user's connection, not BREVO_API_KEY's
  // lifecycle email. Optional, so a deploy without them still boots.
  BREVO_OAUTH_CLIENT_ID: z.string().default(""),
  BREVO_OAUTH_CLIENT_SECRET: z.string().default(""),
  // Slack connector OAuth (SCRUM-454): the internal app's user-token flow,
  // for the company workspace only. Not the notification bot's
  // SLACK_BOT_TOKEN. Without all three the connect answers not configured.
  SLACK_CONNECTOR_CLIENT_ID: z.string().default(""),
  SLACK_CONNECTOR_CLIENT_SECRET: z.string().default(""),
  SLACK_CONNECTOR_TEAM_ID: z.string().default(""),
  // PostHog connector (SCRUM-471): the regional host a user's PostHog
  // connection talks to. Not the analytics keys below. Only the two regional
  // hosts, because the PostHog plugin is handed this as where to send a token.
  POSTHOG_CONNECTOR_BASE_URL: z
    .enum(["https://us.posthog.com", "https://eu.posthog.com"])
    .default("https://us.posthog.com"),
  // PostHog
  POSTHOG_API_KEY: z.string().default(""),
  /** SCRUM-228: analytics is off outside production unless this is "1". */
  POSTHOG_ALLOW_NONPRODUCTION: z.string().default(""),
  // Stripe
  STRIPE_API_KEY: z.string().default(""),
  STRIPE_WEBHOOK_SECRET: z.string().default(""),
  STRIPE_PRO_MONTHLY_PRICE_ID: z.string().default(""),
  STRIPE_PRO_YEARLY_PRICE_ID: z.string().default(""),
  /** The price of one seat on a team, and the portal settings for a team,
   * without changes of quantity or price. Until all are set, no team can buy. */
  STRIPE_SEAT_MONTHLY_PRICE_ID: z.string().default(""),
  STRIPE_SEAT_YEARLY_PRICE_ID: z.string().default(""),
  STRIPE_SEAT_PORTAL_CONFIGURATION_ID: z.string().default(""),
  STRIPE_PAYG_PRICE_ID: z.string().default(""),
  /** SCRUM-231: the Stripe promotion code id (promo_...) the campaign banner
   * applies at checkout. Empty = the hosted page shows the code field instead. */
  STRIPE_PROMOTION_CODE_ID: z.string().default(""),
  STRIPE_METER_ID: z.string().default(""),
  STRIPE_METER_EVENT_NAME: z.string().default("tool_calls"),
  // Cron auth — Bearer token required to hit /api/cron/* externally
  CRON_SECRET: z.string().default(""),
  // Public URLs for Checkout return
  PUBLIC_APP_URL: z.string().default("http://localhost:8285"),
  // Salt for hashing visitor IPs in the leads table — avoids storing raw PII
  LEADS_IP_SALT: z.string().default(""),
  // Slack notifications — Dara bot token + channel ids; empty = disabled
  SLACK_BOT_TOKEN: z.string().default(""),
  SLACK_CHANNEL_LEADS: z.string().default(""),
  SLACK_CHANNEL_DIGEST: z.string().default(""),
  SLACK_CHANNEL_ALERTS: z.string().default(""),
  // PostHog Query API (daily digest) — personal API key (NOT the ingestion key)
  POSTHOG_PERSONAL_API_KEY: z.string().default(""),
  POSTHOG_PROJECT_ID: z.string().default(""),
  // Brevo (lifecycle emails: welcome + no-activation follow-up); empty = disabled
  BREVO_API_KEY: z.string().default(""),
  // From/reply-to on the contact-form confirmation. MUST be a verified Brevo
  // sender or the API rejects the send. Replies are that email's primary ask,
  // so this has to be an inbox someone actually reads — hence a personal
  // address rather than a role one.
  LEADS_CONFIRMATION_FROM: z.string().default("manuel@datatorag.com"),
  // Internal/test traffic excluded from analytics queries (daily digest).
  // Comma-separated; values live in env/SSM only — never in this public repo.
  // Keep mirrored with the PostHog "Internal / Test users" cohort.
  INTERNAL_EXCLUDE_EMAILS: z.string().default(""),
  /** The gateway build's own sha (SCRUM-303), baked into the image as a
   * BUILD ARGUMENT rather than rendered into `.env`: the container has never
   * known which commit it is, because the deploy script writes the sha to a
   * file on the HOST, outside it. A run records this beside each plugin's
   * sha, which is what makes "these eleven results changed between X and Y"
   * answerable. Empty in a local build, and a run then stores null rather
   * than guessing. `/health` does not expose it. */
  GATEWAY_SHA: z.string().default(""),
  /** Which environment a test run says it executed in (SCRUM-303). Defaults
   * to `local` and is set to `prod` only in the production compose file, so
   * a forgotten value can never mislabel a local run as the prod baseline.
   * Never inferred from a hostname. */
  TEST_RUNNER_ENVIRONMENT: z.enum(["local", "prod"]).default("local"),
  /** JSON, parsed by `gateway/tests/fixtures.ts`. Maps the roles and fixture
   * keys a case declares onto real accounts and ids. It is NOT in this repo
   * and never can be: a case names `reader` and `sheet`, never a mailbox or
   * a file id. Absent means every case needing a mapping skips with the
   * reason named; it never falls back to a default account. */
  TEST_RUNNER_FIXTURES: z.string().default(""),
  /** Dev only: the host plugin calls go to instead of localhost, for a
   * gateway run against plugins on another machine. Empty = localhost. */
  DOCKER_HOST_OVERRIDE: z.string().default(""),
  /** Read by test suites that run only when it is set, never by the running
   * gateway. A path to the private skills denylist, one entry per line. */
  SKILLS_DENYLIST: z.string().default(""),
  /** Read by test suites that run only when it is set, never by the running
   * gateway. `slug=url` pairs, comma-separated, naming live plugin endpoints
   * for the registry ground-truth check. */
  PLUGIN_MCP_URLS: z.string().default(""),
  INTERNAL_EXCLUDE_IDS: z.string().default(""),
  /** Scraping (SCRUM-510): the company's Apify token, sent only to Apify's
   * API host. Optional: without it, or without the host hash key below, the
   * scrape tools are neither listed nor callable. */
  APIFY_API_TOKEN: z.string().default(""),
  /** The key the target host of a scrape is hashed under (HMAC-SHA256, hex)
   * in `scrape_runs`. Empty, or at least 32 characters. */
  SCRAPE_HOST_HASH_KEY: z
    .string()
    .default("")
    .refine((v) => v === "" || v.length >= 32, "SCRAPE_HOST_HASH_KEY must be empty or at least 32 characters"),
  /** The whole scraping service's spend a UTC day, in US dollars; at it,
   * every scrape refuses until midnight UTC. */
  SCRAPE_DAILY_CEILING_USD: z.coerce.number().positive().default(25),
  /** How `scrape_fetch`'s actor reaches a page: from Apify's own addresses,
   * or through a residential proxy, which is billed by data transferred.
   * Never the agent's choice. */
  SCRAPE_FETCH_PROXY: z.enum(["none", "residential"]).default("none"),
  // Dashboard playground (capped LLM chat). Empty ANTHROPIC_API_KEY = playground disabled.
  ANTHROPIC_API_KEY: z.string().default(""),
  PLAYGROUND_MODEL: z.string().default("claude-sonnet-5-5"),
  PLAYGROUND_MESSAGE_CAP: z.coerce.number().default(20),
  // Slack channel for playground feedback (Dara bot); empty = disabled
  SLACK_CHANNEL_FEEDBACK: z.string().default(""),
  /** Whether a skill run a person started and is watching asks them, through
   * the approval card, before a call that reaches someone other than them.
   * Off by default: such a call is refused, as it is in a run nobody is
   * watching. Exactly the text `true` turns it on. Every other value is
   * off, as with POSTHOG_ALLOW_NONPRODUCTION above: a value nobody can read
   * never turns anything on. */
  SKILL_RUN_APPROVAL_CARD: z
    .string()
    .default("false")
    .transform((value) => value === "true"),
  /** Whether the "Ask me first" setting exists: a call from the user's own
   * client that would reach somebody else waits for their approval, for a
   * user who turned it on. Exactly the text `true` turns it on. */
  ASK_FIRST: z
    .string()
    .default("false")
    .transform((value) => value === "true"),
  /** The keys provider OAuth tokens are sealed with (SCRUM-442). Required,
   * with no default: a gateway that cannot seal must not start, and one
   * that cannot open would refuse every connected service. The format is
   * `parseConnectionTokenKeys`'s; the message names the variable alone. */
  CONNECTION_TOKEN_KEYS: z
    .string({ required_error: "CONNECTION_TOKEN_KEYS is required" })
    .superRefine((raw, ctx) => {
      try {
        parseConnectionTokenKeys(raw);
      } catch (e) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: (e as Error).message });
      }
    }),
});

export type Env = z.infer<typeof envSchema>;

let _env: Env | undefined;

export function getEnv(): Env {
  if (!_env) {
    const result = envSchema.safeParse(process.env);
    if (!result.success) {
      console.error("Invalid environment variables:", result.error.format());
      process.exit(1);
    }
    _env = result.data;
  }
  return _env!;
}

/**
 * One variable, validated by its own schema entry when it is read, with the
 * schema's default. For code that reads a value at call time rather than at
 * start (a token refresh reading its client credentials): one source for the
 * default, the schema's, and the same validation `getEnv()` applies, without
 * `getEnv()`'s memo. Throws a zod error when a value does not parse; for an
 * enum key that error includes the value it received, so a caller never logs
 * it for a key that holds a secret.
 */
export function envValue<K extends keyof Env>(key: K): Env[K] {
  return envSchema.shape[key].parse(process.env[key]) as Env[K];
}

/** A connector's OAuth client credentials, by the prefix its registry entry
 * names: `<prefix>_CLIENT_ID` and `<prefix>_CLIENT_SECRET`, read at call
 * time. Empty strings when unset, as the schema defaults them. */
export function connectorCredentials(prefix: ConnectorCredentialPrefix): { clientId: string; clientSecret: string } {
  return {
    clientId: envValue(`${prefix}_CLIENT_ID`),
    clientSecret: envValue(`${prefix}_CLIENT_SECRET`),
  };
}

/** The prefixes whose `_CLIENT_ID` and `_CLIENT_SECRET` the schema declares. */
export type ConnectorCredentialPrefix = {
  [K in keyof Env]: K extends `${infer P}_CLIENT_ID` ? (`${P}_CLIENT_SECRET` extends keyof Env ? P : never) : never;
}[keyof Env];

export { envSchema };
