/**
 * What a team's owner and admins see of its members' use: two whole numbers
 * each, tool calls and agent runs, for this month.
 *
 * This is the whole of it. Nothing here selects a tool, a service, an
 * account, an error, an argument, or a time, and nothing is broken down.
 * A team has no space of its own, so these are the member's personal calls:
 * the rows with no organization, which their own Usage page counts too.
 * They count from the day the person joined, never from before it.
 */
import { and, eq, isNull, sql } from "drizzle-orm";
import {
  agentRunUsage,
  organizationMembers,
  organizations,
  usageEvents,
  type Database,
} from "@datatorag-mcp/db";

export type MemberTotals = { userId: string; toolCalls: number; agentRuns: number };

/** Each member's totals. It does not ask who is reading: only an owner or an
 * admin may be shown these. */
export async function memberTotals(db: Database, organizationId: string, now = new Date()): Promise<MemberTotals[]> {
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
  const from = sql`greatest(${monthStart}::timestamptz, ${organizationMembers.createdAt})`;
  return db
    .select({
      userId: organizationMembers.userId,
      toolCalls: sql<number>`(
        SELECT count(*)::int FROM ${usageEvents}
        WHERE ${usageEvents.userId} = ${organizationMembers.userId}
          AND ${usageEvents.organizationId} IS NULL
          AND ${usageEvents.createdAt} >= ${from}
      )`,
      agentRuns: sql<number>`(
        SELECT count(*)::int FROM ${agentRunUsage}
        WHERE ${agentRunUsage.userId} = ${organizationMembers.userId}
          AND ${agentRunUsage.organizationId} IS NULL
          AND ${agentRunUsage.startedAt} >= ${from}
      )`,
    })
    .from(organizationMembers)
    .innerJoin(organizations, eq(organizations.id, organizationMembers.organizationId))
    .where(and(eq(organizationMembers.organizationId, organizationId), isNull(organizations.deletedAt)));
}
