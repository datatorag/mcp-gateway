import { boolean, integer, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

// Binary by decision: the free tier IS the trial. A time-boxed trial plan
// existed here once and was retired — it promised an expiry nothing enforced.
export const PLAN_VALUES = ["free", "pro", "payg"] as const;
export type Plan = (typeof PLAN_VALUES)[number];

/** The first authorization primitive in this schema (SCRUM-302).
 *
 * Deliberately not a check constraint, for the same reason `plan` has none:
 * the READ decides, and it treats any value other than the exact string
 * "admin" as an ordinary user. A typo, a future value this build has never
 * heard of, or a hand-edited row therefore grants nothing.
 *
 * It exists because the internal-email predicate in usage/period.ts is a
 * domain heuristic, not an authorization rule, and reusing it for one would
 * make every account at our domain an admin. `role` grants the admin
 * surfaces and NOTHING else: it does not lift the call cap, the agent-run
 * allowance or any rate limit. */
export const ROLE_VALUES = ["user", "admin"] as const;
export type Role = (typeof ROLE_VALUES)[number];

/** Whether the user is asked before their own MCP client sends mail, shares a
 * file, invites other people, or deletes for good. */
export const ASK_FIRST_VALUES = ["off", "on"] as const;
export type AskFirst = (typeof ASK_FIRST_VALUES)[number];

/** What happens to an item an agent reads that looks like it holds planted
 * instructions: nothing, a mark beside it, or the item is held back. */
export const CONTENT_CHECK_VALUES = ["off", "mark", "block"] as const;
export type ContentCheck = (typeof CONTENT_CHECK_VALUES)[number];

export const users = pgTable("users", {
  id: uuid("id").primaryKey().defaultRandom(),
  email: text("email").notNull().unique(),
  name: text("name"),
  emailVerified: boolean("email_verified").notNull().default(false),
  avatarUrl: text("avatar_url"),
  stripeCustomerId: text("stripe_customer_id").unique(),
  // Denormalized from subscriptions.status for hot-path reads — every tool call
  // checks plan in the tier gate, and joining to subscriptions per call is too
  // expensive. Written only in the gateway's billing/own-plan.ts.
  plan: text("plan").$type<Plan>().notNull().default("free"),
  // Null for everybody without a seat on a team, and `plan` is then their own.
  // With a seat, `plan` is what the seat gives and this is their own, to go
  // back to when they lose it.
  planWithoutSeat: text("plan_without_seat").$type<Plan>(),
  // When losing a seat last gave them a fresh allowance, which it does once a
  // month at most. Null when it never did.
  freshAllowanceAt: timestamp("fresh_allowance_at", { withTimezone: true }),
  // SCRUM-302. Set by hand for the founder accounts, never by the product:
  // nothing in the application writes this column, so there is no path that
  // grants it. See ROLE_VALUES above for why it is unconstrained.
  role: text("role").$type<Role>().notNull().default("user"),
  // Gateway tool calls in the current period, and agent runs in the same
  // period. Both are COUNTERS, not a ledger: incremented in place, approximate
  // is fine, a little lag is harmless. Billing needs dedup and an audit trail
  // and will get its own rows; these exist to enforce an allowance.
  //
  // They roll together, lazily, off `currentPeriodStart` — see
  // `gateway/usage/period.ts`. Nothing schedules the reset, so the roll happens
  // on the next increment after the period lapses. Two counters sharing one
  // start is the reason the roll must reset both at once: resetting either on
  // its own would leave the pair describing different windows.
  currentPeriodCalls: integer("current_period_calls").notNull().default(0),
  currentPeriodAgentRuns: integer("current_period_agent_runs").notNull().default(0),
  currentPeriodStart: timestamp("current_period_start", { withTimezone: true })
    .notNull()
    .defaultNow(),
  // Activation milestone: set once on the user's first successful tool call
  // (see trackToolCall) so the funnel has a durable first_tool_call marker.
  firstToolCallAt: timestamp("first_tool_call_at", { withTimezone: true }),
  /** First AGENT RUN, kept separate from `first_tool_call_at` on purpose.
   *
   * The two markers answer different questions. `first_tool_call_at` means "a
   * real (non-builtin) plugin tool call succeeded for this user" — since
   * SCRUM-78 on EITHER surface, because an agent that read the user's own
   * mailbox is activation by any honest reading, and the no-activation email
   * must not nag a user it happened to. This one means only "an agent turn
   * ran", which a model can do with no connected account and no tool call at
   * all — the exact fails-while-appearing-to-succeed state SCRUM-78 exists to
   * close — so it must never be read as activation.
   *
   * A column rather than deriving it from `current_period_agent_runs > 0`,
   * because that counter resets: a user who ran the agent in March and came
   * back in June would read as never activated. */
  firstAgentRunAt: timestamp("first_agent_run_at", { withTimezone: true }),
  // Set when the no-activation follow-up email is claimed for sending
  // (see lifecycle.ts) — the IS NULL guard makes double-sends impossible.
  noActivationFollowupSentAt: timestamp("no_activation_followup_sent_at", {
    withTimezone: true,
  }),
  // SCRUM-410. When this user dismissed the one-line note under the Google
  // connect button (what the button opens, which boxes to tick). NULL means
  // show it. Kept on the server so a dismissal follows the account across
  // browsers, and CLEARED by the connect callback when Google comes back
  // having granted nothing: the user it was written for has just shown it is
  // needed again. A preference, never read by anything that decides access.
  connectHelperDismissedAt: timestamp("connect_helper_dismissed_at", { withTimezone: true }),
  // Two separate choices, each off until the user turns it on. Turning one on
  // needs a plan that includes it; a plan that ends turns neither off. Neither
  // has a check constraint, so a new value needs no migration.
  askFirst: text("ask_first").$type<AskFirst>().notNull().default("off"),
  contentCheck: text("content_check").$type<ContentCheck>().notNull().default("off"),
  // First-touch acquisition snapshot, captured from the browser at signup.
  // Server-side events cannot be attributed without a session id, and a
  // session id only joins for as long as the analytics session row is
  // retained — these columns are the durable copy, so "which channel and
  // campaign produced this user" stays answerable past any retention window.
  // Every column is nullable: the visitor may have the SDK blocked, and the
  // rows that predate this were never captured.
  acquisitionSessionId: text("acquisition_session_id"),
  acquisitionDistinctId: text("acquisition_distinct_id"),
  acquisitionChannel: text("acquisition_channel"),
  acquisitionUtmSource: text("acquisition_utm_source"),
  acquisitionUtmMedium: text("acquisition_utm_medium"),
  acquisitionUtmCampaign: text("acquisition_utm_campaign"),
  acquisitionGclid: text("acquisition_gclid"),
  acquisitionReferringDomain: text("acquisition_referring_domain"),
  acquisitionEntryUrl: text("acquisition_entry_url"),
  // SCRUM-480: what the user said when asked "How did you find DataToRAG?" on
  // their signup landing, the self-reported answer beside the measured one.
  // Null until answered, and after a skip. The state says where the prompt
  // is: null (never asked), "shown", "answered" or "skipped"; it moves from
  // null to "shown" once and from "shown" to a final state once, which is
  // what keeps the prompt and its event to one each per user.
  acquisitionSelfReported: text("acquisition_self_reported"),
  acquisitionSelfReportState: text("acquisition_self_report_state"),
  // Lifetime count of playground chat messages sent (dashboard playground).
  // Capped by PLAYGROUND_MESSAGE_CAP; deliberately NOT part of billing/credits.
  playgroundMessagesUsed: integer("playground_messages_used").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  /** When the account's billing or settings last changed: set by the Stripe
   * webhook handlers. Deliberately NOT bumped by metering (SCRUM-363), which
   * would make it a second last-activity time and useless for this question. */
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});
