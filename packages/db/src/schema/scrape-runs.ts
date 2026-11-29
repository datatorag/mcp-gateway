import { index, numeric, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { users } from "./users";

/**
 * One scrape (SCRUM-510): who started which run of our own scraping actors,
 * when, how it ended and what it cost. The limits are counted from here
 * (per user a minute and a day, per user per host a day, the whole service's
 * spend a day), and `scrape_result` reads only a run whose row is the
 * caller's.
 *
 * Behavior, not content: no address, no path, no input and no result. The
 * target is kept only as a keyed hash of its host (HMAC-SHA256 under a server
 * key, hex), which cannot be turned back into the name but counts the same
 * host as the same value, so a per-host limit can be held and an abuse report
 * naming a host can be matched to runs without the name being stored.
 */
export const scrapeRuns = pgTable(
  "scrape_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** The tool that started the run, `scrape_fetch` and the like. */
    toolName: text("tool_name").notNull(),
    /** Apify's run id. Null until the start request answers, and for good
     * when it never did. */
    apifyRunId: text("apify_run_id"),
    /** HMAC-SHA256 of the lowercased host under the server's key, hex. */
    hostHash: text("host_hash").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    /** Null while running; then succeeded, refused (the actor's own refusal
     * item), failed, timed-out, aborted, or start-failed. */
    outcome: text("outcome"),
    /** What Apify reported the run cost. Null until it ends. */
    costUsd: numeric("cost_usd", { precision: 12, scale: 6 }),
  },
  (t) => [
    index("scrape_runs_user_started_idx").on(t.userId, t.startedAt),
    index("scrape_runs_user_host_started_idx").on(t.userId, t.hostHash, t.startedAt),
    index("scrape_runs_started_idx").on(t.startedAt),
    uniqueIndex("scrape_runs_apify_run_uq").on(t.apifyRunId),
  ]
);
