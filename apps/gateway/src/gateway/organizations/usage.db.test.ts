/**
 * What a team's owner and admins see of a member's use, on a real Postgres:
 * two numbers, from the day the person joined, and nothing a call contained.
 *
 * Gated on a Docker daemon the way the other db suites are.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import {
  agentRunUsage,
  organizationMembers,
  organizations,
  usageEvents,
  type Database,
} from "@datatorag-mcp/db";
import { getTestDb, insertTestUser, isDockerAvailable, stopTestDb } from "../../test-utils/db";
import { seedOrganization } from "../../test-utils/seed-connection";
import { memberTotals } from "./usage";

const dockerAvailable = isDockerAvailable();

const NOW = new Date("2026-11-20T12:00:00Z");
const at = (day: string) => new Date(`${day}T12:00:00Z`);

describe.skipIf(!dockerAvailable)("memberTotals", () => {
  let db: Database;

  beforeAll(async () => {
    db = await getTestDb();
  }, 120_000);

  afterAll(async () => {
    await stopTestDb();
  });

  async function member(organizationId: string, joined: Date): Promise<string> {
    const userId = await insertTestUser(db);
    await db.insert(organizationMembers).values({ organizationId, userId, role: "member", createdAt: joined });
    return userId;
  }

  const call = (userId: string, createdAt: Date, over: Partial<typeof usageEvents.$inferInsert> = {}) =>
    db.insert(usageEvents).values({ userId, createdAt, toolName: "tool", status: "success", latencyMs: 1, ...over });

  const run = (userId: string, startedAt: Date, over: Partial<typeof agentRunUsage.$inferInsert> = {}) =>
    db.insert(agentRunUsage).values({ runId: randomUUID(), userId, startedAt, threadId: "thread", model: "model", ...over });

  it("counts from the first of the month, or from the day the person joined when that is later", async () => {
    const organizationId = await seedOrganization(db);
    const early = await member(organizationId, at("2026-09-01"));
    const late = await member(organizationId, at("2026-11-10"));
    for (const userId of [early, late]) {
      for (const day of ["2026-10-31", "2026-11-01", "2026-11-09", "2026-11-11"]) {
        await call(userId, at(day));
        await run(userId, at(day));
      }
      await call(userId, at("2026-11-12"));
    }
    // The month turns at midnight UTC.
    await call(early, new Date("2026-10-31T23:59:59Z"));
    await call(early, new Date("2026-11-01T00:00:00Z"));
    const totals = await memberTotals(db, organizationId, NOW);
    expect(totals).toHaveLength(2);
    expect(totals).toContainEqual({ userId: early, toolCalls: 5, agentRuns: 3 });
    expect(totals).toContainEqual({ userId: late, toolCalls: 2, agentRuns: 1 });
  });

  it("counts failed calls too, a member with none as zero, and nobody outside the team", async () => {
    const organizationId = await seedOrganization(db);
    const busy = await member(organizationId, at("2026-11-01"));
    const quiet = await member(organizationId, at("2026-11-01"));
    const stranger = await insertTestUser(db);
    await call(busy, at("2026-11-05"), { status: "user_error" });
    await call(stranger, at("2026-11-05"));
    const totals = await memberTotals(db, organizationId, NOW);
    expect(totals).toHaveLength(2);
    expect(totals).toContainEqual({ userId: busy, toolCalls: 1, agentRuns: 0 });
    expect(totals).toContainEqual({ userId: quiet, toolCalls: 0, agentRuns: 0 });
  });

  it("leaves out what was done in any organization's space", async () => {
    const organizationId = await seedOrganization(db);
    const userId = await member(organizationId, at("2026-11-01"));
    await call(userId, at("2026-11-05"));
    await call(userId, at("2026-11-05"), { organizationId: await seedOrganization(db) });
    await run(userId, at("2026-11-05"), { organizationId: await seedOrganization(db) });
    expect(await memberTotals(db, organizationId, NOW)).toEqual([{ userId, toolCalls: 1, agentRuns: 0 }]);
  });

  it("answers nothing for a deleted team", async () => {
    const organizationId = await seedOrganization(db);
    await member(organizationId, at("2026-11-01"));
    await db.update(organizations).set({ deletedAt: NOW }).where(eq(organizations.id, organizationId));
    expect(await memberTotals(db, organizationId, NOW)).toEqual([]);
  });

  it("carries nothing a call contained", async () => {
    const marker = `marker-${randomUUID()}`;
    const organizationId = await seedOrganization(db);
    const userId = await member(organizationId, at("2026-11-01"));
    await call(userId, at("2026-11-05"), {
      toolName: marker,
      connector: marker,
      accountEmail: marker,
      errorMessage: marker,
      client: marker,
      service: marker,
      method: marker,
      resource: marker,
      paramNames: marker,
      argumentNames: marker,
    });
    await run(userId, at("2026-11-05"), { threadId: marker, skill: marker, model: marker });

    const totals = await memberTotals(db, organizationId, NOW);
    expect(JSON.stringify(totals)).not.toContain(marker);
    expect(totals.map((t) => Object.keys(t).sort())).toEqual([["agentRuns", "toolCalls", "userId"]]);
    // The control: the rows it counted do hold the marker, so a search that
    // could not find it would fail here.
    expect(totals).toEqual([{ userId, toolCalls: 1, agentRuns: 1 }]);
    const calls = await db.select().from(usageEvents).where(eq(usageEvents.userId, userId));
    const runs = await db.select().from(agentRunUsage).where(eq(agentRunUsage.userId, userId));
    expect(JSON.stringify(calls)).toContain(marker);
    expect(JSON.stringify(runs)).toContain(marker);
  });
});
