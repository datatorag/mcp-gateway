import { sql } from "drizzle-orm";
import { expect, vi } from "vitest";
import type { Database, Tx } from "@datatorag-mcp/db";

/** Waits until one other connection waits for a lock that `holder` holds, so
 * a test can commit `holder` at that moment. Only waits on `holder` count,
 * whatever else runs on the same server. */
export async function untilOneWaitsOn(db: Database, holder: Tx): Promise<void> {
  const [{ pid }] = await holder.execute(sql`SELECT pg_backend_pid() AS pid`);
  await vi.waitFor(
    async () => {
      const [row] = await db.execute(sql`
        SELECT count(*)::int AS n FROM pg_stat_activity WHERE ${pid}::int = ANY (pg_blocking_pids(pid))
      `);
      expect(row.n).toBe(1);
    },
    { timeout: 5_000 }
  );
}
