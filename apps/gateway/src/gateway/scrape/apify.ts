import type { ScrapeLimits } from "./tools";

/**
 * Apify's REST API, the three calls a scrape needs (SCRUM-510): start a run
 * and wait a short bound in the same request, read a run, read a run's
 * dataset items. Paths and options are from Apify's published API reference
 * (`POST /v2/actors/{actorId}/runs`, `GET /v2/actor-runs/{runId}`, `GET
 * /v2/actor-runs/{runId}/dataset/items`).
 *
 * The company token is sent as a bearer to Apify's API host, which is a
 * literal here and the only host this module talks to. Nothing here logs,
 * and a failure carries a kind and a status, never a body or the token.
 * Nothing here retries: a second start would be a second paid run.
 */
export const APIFY_API_BASE = "https://api.apify.com";

/** The statuses a run ends in; any other is still going. */
const TERMINAL = new Set(["SUCCEEDED", "FAILED", "TIMED-OUT", "ABORTED"]);

export type ApifyRun = { id: string; status: string; usageTotalUsd: number | null };

export type ApifyFailure = {
  /** unreachable: no answer, or not Apify's; timeout: our own deadline;
   * auth: the token refused; account-limit: the account's usage limit
   * (HTTP 402); rate-limited: 429; server: 5xx; refused: any other 4xx. */
  kind: "unreachable" | "timeout" | "auth" | "account-limit" | "rate-limited" | "server" | "refused";
  status?: number;
};

export type ApifyResult<T> = { ok: true; value: T } | { ok: false; failure: ApifyFailure };

export function runEnded(run: ApifyRun): boolean {
  return TERMINAL.has(run.status);
}

function failureFor(status: number): ApifyFailure {
  if (status === 401 || status === 403) return { kind: "auth", status };
  if (status === 402) return { kind: "account-limit", status };
  if (status === 429) return { kind: "rate-limited", status };
  if (status >= 500) return { kind: "server", status };
  return { kind: "refused", status };
}

async function call(
  token: string,
  method: "GET" | "POST",
  path: string,
  query: Record<string, string>,
  opts: { body?: unknown; deadlineMs: number }
): Promise<ApifyResult<unknown>> {
  const url = new URL(path, APIFY_API_BASE);
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      redirect: "error",
      signal: AbortSignal.timeout(opts.deadlineMs),
    });
  } catch (err) {
    const name = (err as { name?: string } | null)?.name;
    return { ok: false, failure: { kind: name === "TimeoutError" || name === "AbortError" ? "timeout" : "unreachable" } };
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    return { ok: false, failure: failureFor(res.status) };
  }
  try {
    return { ok: true, value: await res.json() };
  } catch {
    return { ok: false, failure: { kind: "unreachable", status: res.status } };
  }
}

function runFrom(value: unknown): ApifyRun | null {
  const data = (value as { data?: Record<string, unknown> } | null)?.data;
  if (!data || typeof data.id !== "string" || typeof data.status !== "string") return null;
  return {
    id: data.id,
    status: data.status,
    usageTotalUsd: typeof data.usageTotalUsd === "number" ? data.usageTotalUsd : null,
  };
}

const asRun = (result: ApifyResult<unknown>): ApifyResult<ApifyRun> => {
  if (!result.ok) return result;
  const run = runFrom(result.value);
  return run ? { ok: true, value: run } : { ok: false, failure: { kind: "unreachable" } };
};

/** Start one run of `actor` with the record's limits, and wait up to
 * `waitSecs` for it to end, in one request. */
export async function startRun(
  token: string,
  actor: string,
  input: Record<string, unknown>,
  limits: ScrapeLimits,
  waitSecs: number
): Promise<ApifyResult<ApifyRun>> {
  return asRun(
    await call(
      token,
      "POST",
      `/v2/actors/${encodeURIComponent(actor)}/runs`,
      {
        waitForFinish: String(waitSecs),
        timeout: String(limits.timeoutSecs),
        memory: String(limits.memoryMb),
        maxItems: String(limits.maxItems),
        maxTotalChargeUsd: String(limits.maxChargeUsd),
      },
      // The wait plus room for the start and the answer.
      { body: input, deadlineMs: (waitSecs + 10) * 1000 }
    )
  );
}

/** A run as it stands now. */
export async function getRun(token: string, runId: string): Promise<ApifyResult<ApifyRun>> {
  return asRun(await call(token, "GET", `/v2/actor-runs/${encodeURIComponent(runId)}`, {}, { deadlineMs: 10_000 }));
}

/** A run's dataset items, only `fields`, at most `limit`. */
export async function getItems(
  token: string,
  runId: string,
  fields: readonly string[],
  limit: number
): Promise<ApifyResult<Record<string, unknown>[]>> {
  const result = await call(
    token,
    "GET",
    `/v2/actor-runs/${encodeURIComponent(runId)}/dataset/items`,
    { format: "json", clean: "true", limit: String(limit), fields: fields.join(",") },
    { deadlineMs: 15_000 }
  );
  if (!result.ok) return result;
  if (!Array.isArray(result.value)) return { ok: false, failure: { kind: "unreachable" } };
  return { ok: true, value: result.value.filter((v): v is Record<string, unknown> => !!v && typeof v === "object") };
}
