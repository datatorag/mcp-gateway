import { createHmac } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { envValue } from "@datatorag-mcp/config";
import { scrapeRuns, type Database } from "@datatorag-mcp/db";
import { sendSlack } from "@/lib/slack";
import { capUpstreamResult } from "../upstream-call";
import { PLUGIN_ERROR_META_KEY, type PluginFailure } from "../usage/classify";
import { checkScrapeAddress, hostOf, type ScrapeAddressRefusal } from "./address-guard";
import { getItems, getRun, runEnded, startRun, type ApifyFailure, type ApifyRun } from "./apify";
import { checkScrapeLimits, limitRefusalText } from "./limits";
import { SCRAPE_TOOLS, type ScrapeProxy, type ScrapeToolRecord } from "./tools";

/**
 * One call of a scrape tool, and `scrape_result` (SCRUM-510).
 *
 * A call: the record maps the arguments to the actor's input; the address
 * guard and the limits refuse before anything is spent; a `scrape_runs` row
 * is written; one run starts and is waited on for a short bound in the same
 * request. Finished: the dataset item is read and shaped. Still going: the
 * answer is a handle (the row's id, never Apify's run id) for
 * `scrape_result`. Nothing is retried, so one call is never two paid runs.
 *
 * A failure on Apify's side or ours carries the failure marker the usage
 * classifier reads, so it is not counted against the user; a refusal (bad
 * arguments, the guard, a per-user limit, the actor's own refusal item) is
 * the request's own. Nothing here logs the token, the address or a result.
 */

/** How long a call waits for its run before answering with a handle. */
export const SCRAPE_WAIT_SECS = 20;

export type ScrapeConfig = {
  token: string;
  hashKey: string;
  ceilingUsd: number;
  proxy: ScrapeProxy;
  /** The gateway's own hosts, refused by name. */
  ownHosts: string[];
};

export type ScrapeAnswer = {
  content: { type: "text"; text: string }[];
  isError?: boolean;
  _meta?: Record<string, unknown>;
};

type Ctx = { db: Database; userId: string; config: ScrapeConfig; now?: () => Date };

/**
 * The scrape settings, or null when the token or the host hash key is
 * absent: then the scrape tools are neither listed nor callable. Read when
 * called, not memoised, so a test can set them.
 */
export function scrapeConfig(): ScrapeConfig | null {
  let hashKey: string;
  try {
    hashKey = envValue("SCRAPE_HOST_HASH_KEY");
  } catch {
    // The value is a secret, so the line names the variable alone.
    console.warn("[scrape] SCRAPE_HOST_HASH_KEY is set but is not a usable key; the scrape tools are off");
    return null;
  }
  const token = envValue("APIFY_API_TOKEN");
  if (!token || !hashKey) return null;
  const ownHosts = [envValue("GATEWAY_BASE_URL"), envValue("PUBLIC_APP_URL")]
    .map((u) => hostOf(u))
    .filter((h): h is string => !!h);
  return {
    token,
    hashKey,
    ceilingUsd: envValue("SCRAPE_DAILY_CEILING_USD"),
    proxy: envValue("SCRAPE_FETCH_PROXY"),
    ownHosts: [...new Set(ownHosts)],
  };
}

/** HMAC-SHA256 of a host under the server's key, hex. */
export function hostHash(key: string, host: string): string {
  return createHmac("sha256", key).update(host.toLowerCase()).digest("hex");
}

const text = (t: string) => [{ type: "text" as const, text: t }];

const refusal = (t: string): ScrapeAnswer => ({ content: text(t), isError: true });

/** Ours or Apify's, never the user's: carries the marker the classifier reads. */
const ourFailure = (t: string, failure: PluginFailure): ScrapeAnswer => ({
  content: text(t),
  isError: true,
  _meta: { [PLUGIN_ERROR_META_KEY]: failure },
});

/** The actor's refusal words, and the guard's, which are the same. */
const REFUSAL_WORDS: Record<string, string> = {
  "not-a-url": "That is not a web address.",
  "url-too-long": "That address is too long to fetch.",
  scheme: "Only http and https addresses can be fetched.",
  "credentials-in-url": "An address with a user name or password in it is not fetched.",
  port: "Only addresses on the standard web ports, 80 and 443, can be fetched.",
  "not-a-public-address": "That address is not a public web address, so it was not fetched.",
  "no-such-host": "That site's name does not resolve to any address.",
  "too-many-redirects": "The page redirected more than five times, so it was not read.",
  "not-text": "That address answered with a file that is not text, so it was not read.",
  timeout: "The site did not answer in time.",
  "fetch-failed": "The site could not be reached.",
  "proxy-unavailable": "The proxy the page is fetched through was not available.",
  "no-url": "No address was given.",
};

function refusalText(word: string, detail?: unknown): string {
  const sentence = REFUSAL_WORDS[word] ?? "The page was not read.";
  // A detail is a short code (a port, an error code); anything else is left out.
  const extra = typeof detail === "string" && /^[A-Za-z0-9:._-]{1,40}$/.test(detail) ? ` (${detail})` : "";
  return `${sentence} Refused: ${word}${extra}.`;
}

function apifyFailureAnswer(failure: ApifyFailure): ScrapeAnswer {
  switch (failure.kind) {
    case "account-limit":
      return ourFailure(
        "Scraping is unavailable: our scraping provider, Apify, has reached the account's monthly usage limit. This is not the service's daily limit, and nothing was fetched.",
        { kind: "transient", reason: "apify-account-limit" }
      );
    case "timeout":
    case "unreachable":
      return ourFailure("Our scraping provider, Apify, did not answer. Try again in a moment.", { kind: failure.kind === "timeout" ? "transient" : "unreachable" });
    default:
      return ourFailure(
        `Our scraping provider, Apify, refused to start the run${failure.status ? ` (HTTP ${failure.status})` : ""}. Nothing was fetched.`,
        { kind: "http", status: failure.status ?? 502 }
      );
  }
}

/* ONE SLACK LINE A UTC DAY when the ceiling first refuses. Kept in this
 * process: a restart on the same day can send it once more. */
let ceilingAlertedOn: string | null = null;

export function resetCeilingAlertForTests(): void {
  ceilingAlertedOn = null;
}

function alertCeilingOnce(now: Date, ceilingUsd: number): void {
  const day = now.toISOString().slice(0, 10);
  if (ceilingAlertedOn === day) return;
  ceilingAlertedOn = day;
  void sendSlack("alerts", {
    text: `Scraping reached its daily spend ceiling of ${ceilingUsd} USD. Every scrape is refused until midnight UTC.`,
  });
}

function recordFor(toolName: string): ScrapeToolRecord | undefined {
  return SCRAPE_TOOLS.find((t) => t.name === toolName);
}

const OUTCOME_OF: Record<string, string> = { FAILED: "failed", "TIMED-OUT": "timed-out", ABORTED: "aborted" };

/** The dataset item as the caller's answer: the facts, then the text, then
 * the links, cut at the answer cap. */
function shapeItem(record: ScrapeToolRecord, item: Record<string, unknown>): ScrapeAnswer {
  if (item.ok !== true) {
    if (typeof item.refused === "string") return refusal(refusalText(item.refused, item.detail));
    if (typeof item.status === "number") {
      return refusal(`The site answered HTTP ${item.status} for this page, so its text was not returned.`);
    }
    return refusal("The page was not read.");
  }
  const facts: Record<string, unknown> = {};
  for (const field of record.fields) {
    if (field === "text" || field === "links" || field === "ok" || field === "refused" || field === "detail") continue;
    if (item[field] !== undefined && item[field] !== null) facts[field] = item[field];
  }
  const parts: string[] = [];
  const waited = item.waitedFor as { found?: unknown } | undefined;
  if (waited && waited.found === false) {
    parts.push("The text to wait for did not appear in time, so the page was read as it stood.");
  }
  parts.push(JSON.stringify(facts));
  if (typeof item.text === "string") parts.push(item.text);
  // The actor sends `links` only when it was asked for them, so an empty list
  // is an answer ("none"), told apart from links not asked for (no section).
  if (Array.isArray(item.links)) {
    const lines = item.links
      .filter((l): l is { url: string; text?: unknown } => !!l && typeof (l as { url?: unknown }).url === "string")
      .map((l) => (typeof l.text === "string" && l.text ? `${l.text} ${l.url}` : l.url));
    parts.push(lines.length > 0 ? `Links:\n${lines.join("\n")}` : "Links: none");
  }
  return capUpstreamResult({ content: text(parts.join("\n\n")) }) as ScrapeAnswer;
}

const runningAnswer = (handle: string): ScrapeAnswer => ({
  content: text(
    JSON.stringify({
      status: "running",
      handle,
      note: "The page is still being read. Call scrape_result with this handle in a few seconds.",
    })
  ),
});

/** A run that has ended: record how and what it cost (unless its row
 * already says), and answer its item. */
async function finish(
  ctx: Ctx,
  record: ScrapeToolRecord,
  rowId: string,
  run: ApifyRun,
  recordEnd = true
): Promise<ScrapeAnswer> {
  const now = ctx.now?.() ?? new Date();
  const cost = run.usageTotalUsd === null ? null : run.usageTotalUsd.toFixed(6);
  if (run.status !== "SUCCEEDED") {
    if (recordEnd) await ctx.db
      .update(scrapeRuns)
      .set({ outcome: OUTCOME_OF[run.status] ?? "failed", endedAt: now, costUsd: cost })
      .where(eq(scrapeRuns.id, rowId));
    return ourFailure("The scraping run did not finish, so the page was not read. Try again in a moment.", { kind: "transient", reason: run.status });
  }
  const items = await getItems(ctx.config.token, run.id, record.fields, record.maxItemsReturned);
  const item = items.ok ? items.value[0] : undefined;
  if (recordEnd) await ctx.db
    .update(scrapeRuns)
    .set({ outcome: item && item.ok !== true ? "refused" : "succeeded", endedAt: now, costUsd: cost })
    .where(eq(scrapeRuns.id, rowId));
  if (!items.ok) {
    console.warn(`[scrape] reading a finished run's items failed: ${items.failure.kind}${items.failure.status ? ` HTTP ${items.failure.status}` : ""}`);
    return ourFailure(
      `The page was read, but its text could not be fetched from our scraping provider just now. Call scrape_result with the handle below.\n${JSON.stringify({ handle: rowId })}`,
      { kind: "transient" }
    );
  }
  if (!item) return ourFailure("The scraping run finished without a result.", { kind: "transient" });
  return shapeItem(record, item);
}

/** One call of a scrape tool. */
export async function runScrapeTool(
  record: ScrapeToolRecord,
  args: Record<string, unknown> | undefined,
  ctx: Ctx
): Promise<ScrapeAnswer> {
  const mapped = record.toActorInput(args, { proxy: ctx.config.proxy });
  if (!mapped.ok) return refusal(mapped.message);

  const address = checkScrapeAddress(String(mapped.input.url), { ownHosts: ctx.config.ownHosts });
  if (!address.ok) return refusal(refusalText(address.refused satisfies ScrapeAddressRefusal));
  const input = { ...mapped.input, url: address.url };
  const hash = hostHash(ctx.config.hashKey, address.host);

  const now = ctx.now?.() ?? new Date();
  const limited = await checkScrapeLimits(ctx.db, {
    userId: ctx.userId,
    hostHash: hash,
    now,
    ceilingUsd: ctx.config.ceilingUsd,
    pendingReserveUsd: record.limits.maxChargeUsd,
  });
  if (limited) {
    if (limited.reason === "ceiling") {
      alertCeilingOnce(now, ctx.config.ceilingUsd);
      return ourFailure(limitRefusalText(limited), { kind: "transient", reason: "scrape-daily-ceiling" });
    }
    return refusal(limitRefusalText(limited));
  }

  // The row exists before the run, so a concurrent call's limit check sees it.
  const [row] = await ctx.db
    .insert(scrapeRuns)
    .values({ userId: ctx.userId, toolName: record.name, hostHash: hash, startedAt: now })
    .returning({ id: scrapeRuns.id });
  const rowId = row!.id;

  const started = await startRun(ctx.config.token, record.actor, input, record.limits, SCRAPE_WAIT_SECS);
  if (!started.ok) {
    const { kind, status } = started.failure;
    console.warn(`[scrape] starting a run failed: ${kind}${status ? ` HTTP ${status}` : ""}`);
    // An answer with a status means no run was made. With none, the run may
    // have started where we cannot see it, so its cost stays unknown and the
    // ceiling counts it at the record's maximum.
    await ctx.db
      .update(scrapeRuns)
      .set({ outcome: "start-failed", endedAt: ctx.now?.() ?? new Date(), costUsd: status ? "0" : null })
      .where(eq(scrapeRuns.id, rowId));
    return apifyFailureAnswer(started.failure);
  }

  await ctx.db.update(scrapeRuns).set({ apifyRunId: started.value.id }).where(eq(scrapeRuns.id, rowId));
  if (!runEnded(started.value)) return runningAnswer(rowId);
  return finish(ctx, record, rowId, started.value);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `scrape_result`: a run the caller started, by its handle. */
export async function scrapeResult(args: Record<string, unknown> | undefined, ctx: Ctx): Promise<ScrapeAnswer> {
  const handle = args?.handle;
  if (typeof handle !== "string" || !UUID.test(handle)) {
    return refusal("scrape_result: handle is required. Pass the handle a scrape tool answered with.");
  }
  const [row] = await ctx.db
    .select()
    .from(scrapeRuns)
    .where(and(eq(scrapeRuns.id, handle), eq(scrapeRuns.userId, ctx.userId)))
    .limit(1);
  if (!row) return refusal("No scrape of yours has that handle.");
  const record = recordFor(row.toolName);
  if (!record || !row.apifyRunId) {
    return refusal("That scrape never started, so there is nothing to read.");
  }
  if (row.outcome === null) {
    const run = await getRun(ctx.config.token, row.apifyRunId);
    if (!run.ok) return apifyFailureAnswer(run.failure);
    if (!runEnded(run.value)) return runningAnswer(row.id);
    return finish(ctx, record, row.id, run.value);
  }
  if (row.outcome === "succeeded" || row.outcome === "refused") {
    return finish(ctx, record, row.id, { id: row.apifyRunId, status: "SUCCEEDED", usageTotalUsd: null }, false);
  }
  return ourFailure(`That scrape ended without a result (${row.outcome}).`, { kind: "transient", reason: row.outcome });
}
