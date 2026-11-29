import { and, eq, gte, sql } from "drizzle-orm";
import { scrapeRuns, type Database } from "@datatorag-mcp/db";

/**
 * The scrape limits (SCRUM-510), counted from `scrape_runs` and checked
 * before a run starts. Per user: 5 a minute and 50 a UTC day; per user per
 * host (by the host's keyed hash): 10 a UTC day; for the whole service: a
 * daily spend ceiling from config. Internal accounts are held to the same
 * limits; nothing here reads a role or an exemption.
 *
 * Two runs checked at the same moment can both pass, so a limit can be
 * passed by the calls in flight; the row each call inserts before its run
 * starts is what keeps that to the calls in flight.
 */
export const SCRAPE_LIMITS = { perMinute: 5, perDay: 50, perHostPerDay: 10 } as const;

export type LimitRefusal = { reason: "ceiling" | "minute" | "day" | "host"; retryAt: Date };

function startOfUtcDay(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

function nextUtcMidnight(now: Date): Date {
  return new Date(startOfUtcDay(now).getTime() + 24 * 60 * 60 * 1000);
}

/** Null when a run may start; otherwise which limit refused it and when to
 * try again. The service's ceiling is checked first. A run whose cost is
 * not recorded yet counts at `pendingReserveUsd`, the record's maximum. */
export async function checkScrapeLimits(
  db: Database,
  opts: { userId: string; hostHash: string; now: Date; ceilingUsd: number; pendingReserveUsd: number }
): Promise<LimitRefusal | null> {
  const dayStart = startOfUtcDay(opts.now);
  const minuteStart = new Date(opts.now.getTime() - 60_000);
  const midnight = nextUtcMidnight(opts.now);

  const [spend] = await db
    .select({
      usd: sql<string>`coalesce(sum(coalesce(${scrapeRuns.costUsd}, ${opts.pendingReserveUsd})), 0)`,
    })
    .from(scrapeRuns)
    .where(gte(scrapeRuns.startedAt, dayStart));
  if (Number(spend?.usd ?? 0) >= opts.ceilingUsd) return { reason: "ceiling", retryAt: midnight };

  const windowStart = minuteStart < dayStart ? minuteStart : dayStart;
  const [mine] = await db
    .select({
      minute: sql<number>`count(*) filter (where ${scrapeRuns.startedAt} > ${minuteStart.toISOString()})::int`,
      oldestInMinute: sql<string | null>`min(${scrapeRuns.startedAt}) filter (where ${scrapeRuns.startedAt} > ${minuteStart.toISOString()})`,
      day: sql<number>`count(*) filter (where ${scrapeRuns.startedAt} >= ${dayStart.toISOString()})::int`,
      host: sql<number>`count(*) filter (where ${scrapeRuns.startedAt} >= ${dayStart.toISOString()} and ${scrapeRuns.hostHash} = ${opts.hostHash})::int`,
    })
    .from(scrapeRuns)
    .where(and(eq(scrapeRuns.userId, opts.userId), gte(scrapeRuns.startedAt, windowStart)));

  if ((mine?.minute ?? 0) >= SCRAPE_LIMITS.perMinute && mine?.oldestInMinute) {
    return { reason: "minute", retryAt: new Date(new Date(mine.oldestInMinute).getTime() + 60_000) };
  }
  if ((mine?.day ?? 0) >= SCRAPE_LIMITS.perDay) return { reason: "day", retryAt: midnight };
  if ((mine?.host ?? 0) >= SCRAPE_LIMITS.perHostPerDay) return { reason: "host", retryAt: midnight };
  return null;
}

const clock = (d: Date) => d.toISOString().slice(11, 19);

/** The words of a limit's refusal: which limit, and when to try again. */
export function limitRefusalText(refusal: LimitRefusal): string {
  switch (refusal.reason) {
    case "ceiling":
      return "Scraping has reached its daily spending limit for the whole service, so every scrape is refused until midnight UTC. Nothing was fetched.";
    case "minute":
      return `You have started ${SCRAPE_LIMITS.perMinute} scrapes in the last minute, which is the limit. Try again after ${clock(refusal.retryAt)} UTC. Nothing was fetched.`;
    case "day":
      return `You have started ${SCRAPE_LIMITS.perDay} scrapes today, which is the daily limit. Try again after midnight UTC. Nothing was fetched.`;
    case "host":
      return `You have scraped this site ${SCRAPE_LIMITS.perHostPerDay} times today, which is the limit for one site. Try again after midnight UTC. Nothing was fetched.`;
  }
}
