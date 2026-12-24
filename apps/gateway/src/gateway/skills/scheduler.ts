import { eq } from "drizzle-orm";
import type { Database } from "@datatorag-mcp/db";
import { users } from "@datatorag-mcp/db";
import { getEnv } from "@datatorag-mcp/config";
import { getSkillBySlug } from "@/lib/skills";
import { hasBrevoKey, sendBrevoEmail } from "@/lib/brevo";
import { planLimits } from "../billing/plans";
import { capExempt, claimAgentRun } from "../usage/period";
import { trackSkillEvent } from "../track";
import { mastraEngine } from "./engine";
import { RUN_EMAIL_SENDER_NAME } from "./notify";
import { runSchedule, type RunDeps } from "./run";
import { SCHEDULING_UI } from "./scheduling-flag";
import { drizzleScheduleStore, type ScheduleStore } from "./store";

/**
 * The per-minute tick (SCRUM-225). Claims what is due, runs each schedule
 * in turn, and never lets one user's failure stop another's run.
 *
 * SAFE TO RUN TWICE. The claim in the store is the guarantee: a second
 * process or an overlapping tick advances nothing and runs nothing for a row
 * the first one took. The module flag below only stops one process from
 * stacking ticks on itself while a slow turn is in flight. A tick it skips
 * is logged, because until the slow one ends nobody's schedule runs.
 *
 * While scheduling is off (`scheduling-flag.ts`) a tick does nothing at all.
 */

let inFlight = false;

/** Whether this process has failed the runs an earlier one left `running`. */
let swept = false;

/** Runs die with their process, so the first tick closes the rows a restart
 * left open. A failure here is logged, retried on the next tick, and does not
 * stop this one. */
async function sweepInterruptedRuns(store: ScheduleStore, now: Date): Promise<void> {
  if (swept) return;
  try {
    const failed = await store.failInterruptedRuns(now);
    swept = true;
    if (failed > 0) console.warn(`[skills] failed ${failed} scheduled run(s) left running by a restart`);
  } catch (err) {
    console.error("[skills] could not close scheduled runs left running by a restart", err);
  }
}

/**
 * The runner's real dependencies. `over` exists for tests and for nothing
 * else: it can replace `baseUrl`, which is the allowlist the run email
 * anchors, so it must never be reachable from a request. It is not: this
 * module is imported by `server.ts` (the cron entrypoint, which passes only
 * the database) and by its own tests, and `scheduler.test.ts` asserts both
 * facts against the source tree so a future importer under `src/app` fails
 * the suite.
 */
export function buildRunDeps(db: Database, over: Partial<RunDeps> = {}): RunDeps {
  const env = getEnv();
  return {
    store: drizzleScheduleStore(db),
    engine: mastraEngine(db),
    claim: async (userId) => {
      const [row] = await db.select({ plan: users.plan }).from(users).where(eq(users.id, userId)).limit(1);
      const cap = (await capExempt(db, userId)) ? null : planLimits(row?.plan ?? "free").agentRuns;
      return claimAgentRun(db, userId, cap);
    },
    user: async (userId) => {
      const [row] = await db
        .select({ email: users.email, name: users.name })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);
      return row ? { email: row.email, name: row.name ?? null } : null;
    },
    sendEmail: async (email) => {
      if (!hasBrevoKey()) {
        console.log("[skills] email not configured; run recorded as thread_only");
        return false;
      }
      return sendBrevoEmail({
        to: email.to,
        ...(email.toName ? { toName: email.toName } : {}),
        subject: email.subject,
        textContent: email.text,
        htmlContent: email.html,
        senderEmail: env.LEADS_CONFIRMATION_FROM,
        senderName: RUN_EMAIL_SENDER_NAME,
      });
    },
    track: (event, userId, props) => {
      void trackSkillEvent(db, userId, event, props);
    },
    baseUrl: env.PUBLIC_APP_URL.replace(/\/$/, ""),
    now: () => new Date(),
    ...over,
  };
}

export async function runDueSchedules(
  db: Database,
  opts: { now?: Date; deps?: Partial<RunDeps> } = {}
): Promise<{ claimed: number; ran: number }> {
  if (!SCHEDULING_UI) return { claimed: 0, ran: 0 };
  if (inFlight) {
    console.warn("[skills] tick skipped: an earlier one is still running, so no schedule is claimed until it ends");
    return { claimed: 0, ran: 0 };
  }
  inFlight = true;
  try {
    const deps = buildRunDeps(db, opts.deps);
    const now = opts.now ?? deps.now();
    await sweepInterruptedRuns(deps.store, now);
    const due = await deps.store.claimDue(now);
    let ran = 0;
    for (const schedule of due) {
      // The owner's own version wins the slug (SCRUM-226): a scheduled run of a
      // forked skill runs the fork, the same as a manual run would.
      const skill = await getSkillBySlug(schedule.skillSlug, schedule.userId);
      if (!skill) {
        // A schedule for a skill that left the catalogue: pause it with the
        // failure reason rather than run nothing forever in silence.
        await deps.store.patchSchedule(schedule.id, { paused: true, pausedReason: "failures" });
        console.warn(`[skills] schedule ${schedule.id} names an unpublished skill; paused`);
        continue;
      }
      try {
        const report = await runSchedule(schedule, skill, deps);
        ran += 1;
        console.log(
          `[skills] scheduled run ${report.runRowId} for ${schedule.skillSlug}: ${report.status}, ${report.delivered}`
        );
      } catch (err) {
        // The runner records every outcome it knows about; this is the one it
        // does not, a failure of the recording itself. Log and continue to the
        // next user's schedule.
        console.error(`[skills] scheduled run for schedule ${schedule.id} crashed`, err);
      }
    }
    return { claimed: due.length, ran };
  } finally {
    inFlight = false;
  }
}
