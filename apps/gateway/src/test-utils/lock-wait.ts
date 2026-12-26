import { sql } from "drizzle-orm";
import { expect, vi } from "vitest";
import type { Database, Tx } from "@datatorag-mcp/db";

/** Waits until `count` other connections wait behind `holder`, for a lock it
 * holds or for one of those that wait for it, so a test can commit `holder`
 * at that moment. Nothing else on the same server counts.
 *
 * To fix the order of two writers, let both wait before the commit: one that
 * only starts then can take the lock ahead of one that has been waiting. */
export async function untilWaitingOn(db: Database, holder: Tx, count: number): Promise<void> {
  const [{ pid }] = await holder.execute(sql`SELECT pg_backend_pid() AS pid`);
  await vi.waitFor(
    async () => {
      const [row] = await db.execute(sql`
        WITH RECURSIVE behind AS (
          SELECT pid FROM pg_stat_activity WHERE ${pid}::int = ANY (pg_blocking_pids(pid))
          UNION
          SELECT a.pid FROM pg_stat_activity a JOIN behind b ON b.pid = ANY (pg_blocking_pids(a.pid))
        )
        SELECT count(*)::int AS n FROM behind
      `);
      expect(row.n).toBe(count);
    },
    { timeout: 5_000 }
  );
}
