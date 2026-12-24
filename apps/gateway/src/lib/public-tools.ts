import { and, eq, sql } from "drizzle-orm";
import type { Database } from "@datatorag-mcp/db";
import { mcpServers, tools } from "@datatorag-mcp/db";
import { publiclyListedTool } from "@/gateway/gws-run-access";
import { RESTRICTED_PLUGIN_SLUGS } from "@/app/dashboard/connections/service-registry";

/**
 * The public pages' reads of the tools table, in one place so each carries
 * the same filter: a restricted tool on RESTRICTED_PLUGIN_TOOL_NAMES (gws_run, SCRUM-419)
 * exists in the registry but is never advertised or counted in public, and
 * neither is a tool that is switched off, which no session is served.
 */

/** Whether a plugin may have a public page (`/tools/<slug>`, the sitemap).
 * Not one whose service is restricted (SCRUM-454): its row is active so
 * entitled users can use it, and that alone must not advertise it. */
export function isPublicServerSlug(slug: string): boolean {
  return !RESTRICTED_PLUGIN_SLUGS.includes(slug);
}

/** A read a public page can do without: on a failure the page renders with
 * `fallback`, and the log gets the label and the message. */
export async function publicRead<T, F>(read: () => Promise<T>, fallback: F, label: string): Promise<T | F> {
  try {
    return await read();
  } catch (err) {
    console.warn(`[public-read] ${label} failed:`, err instanceof Error ? err.message : err);
    return fallback;
  }
}

/** Tools on active servers, as the home and pricing pages state the count. */
export async function publicToolCount(db: Database): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(${tools.id})::int` })
    .from(tools)
    .innerJoin(mcpServers, eq(tools.mcpServerId, mcpServers.id))
    .where(and(eq(mcpServers.status, "active"), eq(tools.enabled, true), publiclyListedTool()));
  return row?.count ?? 0;
}

/** How long a count answers for, and how long a failed read does: a database
 * that is slow to refuse is then waited on twice a minute, not on every view. */
const COUNT_TTL_MS = 5 * 60_000;
const FAILED_COUNT_TTL_MS = 30_000;
/** The longest a page waits for the count. Views share one read, so a read that
 * never came back would hold all of them. */
const COUNT_WAIT_MS = 3_000;

async function countInTime(db: Database): Promise<number> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer in ${COUNT_WAIT_MS} ms`)), COUNT_WAIT_MS);
  });
  try {
    return await Promise.race([publicToolCount(db), late]);
  } finally {
    clearTimeout(timer);
  }
}

let heldCount: { value: Promise<number | null>; expiresAt: number } | null = null;

/** The count for a page: one read for every view in a few minutes, views that
 * arrive during it included. Null when it could not be read, and the copy then
 * names no number. */
export function publicToolCountOrNull(db: Database): Promise<number | null> {
  if (heldCount && Date.now() < heldCount.expiresAt) return heldCount.value;
  const held = { value: publicRead(() => countInTime(db), null, "tool count"), expiresAt: Infinity };
  heldCount = held;
  void held.value.then((count) => {
    held.expiresAt = Date.now() + (count === null ? FAILED_COUNT_TTL_MS : COUNT_TTL_MS);
  });
  return held.value;
}

/** One server's tools as /tools/<slug> lists them, in name order. */
export async function publicServerTools(db: Database, serverId: string) {
  return db
    .select()
    .from(tools)
    .where(and(eq(tools.mcpServerId, serverId), eq(tools.enabled, true), publiclyListedTool()))
    .orderBy(tools.namespacedName);
}
