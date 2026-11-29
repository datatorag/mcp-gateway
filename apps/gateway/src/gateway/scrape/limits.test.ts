import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { scrapeRuns, type Database } from "@datatorag-mcp/db";
import { getTestDb, insertTestUser, isDockerAvailable, stopTestDb } from "@/test-utils/db";
import { checkScrapeLimits, limitRefusalText, SCRAPE_LIMITS } from "./limits";

/* SCRUM-510: the limits are counted from scrape_runs, so they are tested
 * against real SQL: the windows, the per-host count by hash, and the
 * service's spend, where a run that has not reported a cost yet counts at
 * its record's maximum. */

const docker = isDockerAvailable();
const NOW = new Date("2026-11-28T15:30:00Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const HOST = "a".repeat(64);
const OTHER_HOST = "b".repeat(64);

describe.skipIf(!docker)("checkScrapeLimits (real Postgres)", () => {
  let db: Database;
  let userId: string;
  let otherUser: string;

  beforeAll(async () => {
    db = await getTestDb();
    userId = await insertTestUser(db);
    otherUser = await insertTestUser(db);
  }, 120_000);

  afterAll(async () => {
    await stopTestDb();
  });

  beforeEach(async () => {
    await db.delete(scrapeRuns);
  });

  async function runs(n: number, over: Partial<typeof scrapeRuns.$inferInsert> = {}) {
    for (let i = 0; i < n; i += 1) {
      await db.insert(scrapeRuns).values({
        userId,
        toolName: "scrape_fetch",
        hostHash: over.hostHash ?? `${i}`.padStart(64, "c"),
        startedAt: over.startedAt ?? ago(10 * 60_000),
        outcome: "succeeded",
        costUsd: "0.000300",
        ...over,
      });
    }
  }

  const check = (over: Partial<Parameters<typeof checkScrapeLimits>[1]> = {}) =>
    checkScrapeLimits(db, { userId, hostHash: HOST, now: NOW, ceilingUsd: 25, pendingReserveUsd: 0.05, ...over });

  it("allows a user with no runs", async () => {
    expect(await check()).toBeNull();
  });

  it("holds the per-minute limit, and says when the oldest run in the window leaves it", async () => {
    expect(SCRAPE_LIMITS.perMinute).toBe(5);
    await runs(4, { startedAt: ago(20_000) });
    await runs(1, { startedAt: ago(50_000) });
    const refused = await check();
    expect(refused).toMatchObject({ reason: "minute" });
    expect(refused!.retryAt.toISOString()).toBe(new Date(ago(50_000).getTime() + 60_000).toISOString());
  });

  it("does not count a run older than a minute toward the minute", async () => {
    await runs(5, { startedAt: ago(61_000) });
    expect(await check()).toBeNull();
  });

  it("holds the daily limit for the UTC day, until midnight UTC", async () => {
    expect(SCRAPE_LIMITS.perDay).toBe(50);
    await runs(50, { startedAt: new Date("2026-11-28T00:00:01Z") });
    expect(await check()).toMatchObject({ reason: "day", retryAt: new Date("2026-11-29T00:00:00Z") });
  });

  it("does not count yesterday's runs toward today", async () => {
    await runs(50, { startedAt: new Date("2026-11-27T23:59:59Z") });
    expect(await check()).toBeNull();
  });

  it("holds the per-host limit by the host's hash, and another host is still open", async () => {
    expect(SCRAPE_LIMITS.perHostPerDay).toBe(10);
    await runs(10, { hostHash: HOST, startedAt: new Date("2026-11-28T01:00:00Z") });
    expect(await check()).toMatchObject({ reason: "host", retryAt: new Date("2026-11-29T00:00:00Z") });
    expect(await check({ hostHash: OTHER_HOST })).toBeNull();
  });

  it("counts only the caller's runs toward the caller's limits", async () => {
    await runs(50, { userId: otherUser, startedAt: new Date("2026-11-28T01:00:00Z"), hostHash: HOST });
    expect(await check()).toBeNull();
  });

  it("holds the service's daily spend ceiling over every user, until midnight UTC", async () => {
    await runs(2, { userId: otherUser, costUsd: "12.600000", startedAt: new Date("2026-11-28T02:00:00Z") });
    expect(await check()).toMatchObject({ reason: "ceiling", retryAt: new Date("2026-11-29T00:00:00Z") });
  });

  it("counts a run with no cost yet at the record's maximum", async () => {
    await runs(1, { userId: otherUser, costUsd: "24.960000", startedAt: new Date("2026-11-28T02:00:00Z") });
    expect(await check()).toBeNull();
    await runs(1, { userId: otherUser, costUsd: null, outcome: null, startedAt: new Date("2026-11-28T03:00:00Z") });
    expect(await check()).toMatchObject({ reason: "ceiling" });
  });

  it("does not count yesterday's spend toward today's ceiling", async () => {
    await runs(1, { userId: otherUser, costUsd: "30.000000", startedAt: new Date("2026-11-27T22:00:00Z") });
    expect(await check()).toBeNull();
  });

  it("checks the ceiling first: when the service is closed, that is the answer", async () => {
    await runs(5, { startedAt: ago(5_000), costUsd: "5.000000" });
    expect(await check()).toMatchObject({ reason: "ceiling" });
  });
});

describe("limitRefusalText", () => {
  it("says when to try again, and which limit it was", () => {
    const at = new Date("2026-11-29T00:00:00Z");
    expect(limitRefusalText({ reason: "ceiling", retryAt: at })).toMatch(/whole service.*midnight UTC/);
    expect(limitRefusalText({ reason: "day", retryAt: at })).toMatch(/50 .*today.*midnight UTC/);
    expect(limitRefusalText({ reason: "host", retryAt: at })).toMatch(/this site.*midnight UTC/);
    expect(limitRefusalText({ reason: "minute", retryAt: new Date("2026-11-28T15:30:40Z") })).toMatch(/5 .*minute.*15:30:40 UTC/);
    for (const reason of ["ceiling", "day", "host", "minute"] as const) {
      expect(limitRefusalText({ reason, retryAt: at })).not.toMatch(/[–—]/);
    }
  });
});
