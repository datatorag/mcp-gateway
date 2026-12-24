/**
 * Atlassian REST API client.
 *
 * Authentication is via OAuth 2.0 access token passed in the X-User-Token
 * header by the DataToRAG gateway.  The token is a standard Atlassian
 * OAuth 2.0 (3LO) access token.
 *
 * After obtaining the token we must resolve the Atlassian "cloud ID" for the
 * user's site so that all subsequent API calls target the correct tenant:
 *   GET https://api.atlassian.com/oauth/token/accessible-resources
 *
 * Jira REST v3:       https://api.atlassian.com/ex/jira/{cloudId}/rest/api/3/...
 * Confluence v2:      https://api.atlassian.com/ex/confluence/{cloudId}/wiki/api/v2/...
 * Confluence v1:      https://api.atlassian.com/ex/confluence/{cloudId}/wiki/rest/api/...
 *   (used only for CQL search, which has no v2 equivalent; Atlassian has deprecated
 *   other v1 operations, and its OpenAPI document does not mark GET /search
 *   deprecated)
 */

import { MAX_ATTEMPTS, isRateLimited, retryAfterMs, retryClock, retryWaitMs } from "./rate-limit-retry.js";

/** One request's limit, its answer included. Under the 60 seconds the gateway
 * gives a whole call, so a request that hangs is answered in our words. */
const REQUEST_TIMEOUT_MS = 45_000;
/** A file upload's limit. A large file can need longer than the rest, and the
 * gateway says in its own words when a transfer runs out of time. */
const UPLOAD_TIMEOUT_MS = 60_000;

/** The most of Atlassian's own text an error relays. */
const RELAY_MAX = 500;

export interface AtlassianClientOptions {
  accessToken?: string;
}

/** An Atlassian call that was answered, and answered no. Kept apart from a plain
 * Error so a caller can tell a refusal (the status is known) from a request
 * that never completed (nothing is known). */
export class AtlassianHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** The response body as Atlassian sent it, for a caller that words the
     * refusal from it (confluence_search, SCRUM-536). */
    readonly body?: string
  ) {
    super(message);
    this.name = "AtlassianHttpError";
  }
}

/** A request to Atlassian that got no answer (a dropped connection, a host
 * that could not be reached). A write in this state may or may not have been
 * applied. */
export class AtlassianUnreachableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AtlassianUnreachableError";
  }
}

/** What a failed request is named by in the words: the error's code or its
 * class, the way gws-mcp names one, never its message, which can echo the
 * URL and its query. Only a value shaped like an error code is used. */
function failureCode(err: unknown): string {
  const e = err as { name?: unknown; code?: unknown; cause?: { code?: unknown } } | null;
  // A timeout's `code` is a number, so the first one that reads as a code.
  const raw = [e?.cause?.code, e?.code, e?.name].find(
    (v): v is string => typeof v === "string" && /^[A-Z][A-Za-z0-9_]{0,40}$/.test(v)
  );
  return raw ?? "network error";
}

/** The words for a request to Atlassian that got no answer, or no whole
 * answer, in the wording the Notion, Brevo and Slack plugins use; nothing is
 * sent again. By method and path, never the query, which can carry a
 * search. */
function noAnswer(method: string, path: string, err: unknown): AtlassianUnreachableError {
  const where = `${method} ${path.split("?")[0]}`;
  const reason = failureCode(err);
  return new AtlassianUnreachableError(
    method === "GET"
      ? `No answer came back from Atlassian for ${where} (${reason}). It was not sent again.`
      : `No answer came back from Atlassian for ${where} (${reason}). The change may or may not have been applied; it was not sent again.`
  );
}

/** A write's success answer as JSON, or {} when there is none.
 *
 * Some Atlassian writes succeed with no body at all: 204, and also a 201 with
 * an empty body, which is what Jira's issueLink endpoint sends. Parsing that
 * as JSON threw "Unexpected end of JSON input" AFTER the link was made, so
 * the call reported a failure for something that had happened (SCRUM-428).
 * The text is read first and parsed only when there is some. */
export async function successBody(res: Response, request?: { method: string; path: string }): Promise<unknown> {
  if (res.status === 204) return {};
  let text: string;
  try {
    text = await res.text();
  } catch (err) {
    // The write was answered with a success and the answer was cut off: it
    // may well have been applied.
    if (request) throw noAnswer(request.method, request.path, err);
    throw err;
  }
  return text.trim() === "" ? {} : JSON.parse(text);
}

/** Atlassian's text at the length an error relays. */
export function relayed(text: string): string {
  return text.length > RELAY_MAX ? `${text.slice(0, RELAY_MAX)}\u2026` : text;
}

/** What Atlassian said, whole, out of the shapes its APIs answer an error in: Jira's
 * `errorMessages` and `errors` by field, Confluence v2's list of `errors`,
 * a plain `message`; the body itself when it is none of these. */
export function atlassianWords(body: string): string {
  let words = "";
  try {
    const parsed = JSON.parse(body) as { errorMessages?: unknown; errors?: unknown; message?: unknown } | null;
    const { errorMessages, errors, message } = parsed ?? {};
    const said: unknown[] = Array.isArray(errorMessages) ? [...errorMessages] : [];
    if (Array.isArray(errors)) {
      for (const e of errors as Array<{ title?: unknown; detail?: unknown } | null>) {
        said.push([e?.title, e?.detail].filter((v) => typeof v === "string" && v !== "").join(": "));
      }
    } else if (errors && typeof errors === "object") {
      for (const [field, why] of Object.entries(errors)) said.push(`${field}: ${String(why)}`);
    }
    said.push(message);
    words = said.filter((v) => typeof v === "string" && v !== "").join(" ");
  } catch {
    // Not JSON: a proxy's page or plain text, relayed as it is.
  }
  return words || body.trim();
}

/** The words for a refusal for rate, naming the wait Atlassian asked for. */
function rateLimitWords(where: string, retryAfter: string | null, method: string, sent: number): string {
  const ms = retryAfterMs(retryAfter);
  const seconds = ms === undefined ? undefined : Math.ceil(ms / 1000);
  const wait =
    seconds === undefined
      ? "did not say how long to wait."
      : `asked for a wait of ${seconds} second${seconds === 1 ? "" : "s"} before the next request.`;
  const tail =
    method !== "GET"
      ? "It was not sent again."
      : sent > 1
        ? `It was sent ${sent} times and refused each time.`
        : "That wait is longer than one call waits on its own, so it was not sent again.";
  return `Atlassian's rate limit refused ${where} (429) and ${wait} The request did not run. ${tail}`;
}

/** One request to Atlassian, answered. `api` and the path name it in words,
 * the path without its query, which can carry a search or an address. A
 * request that got no answer is said to be exactly that (`noAnswer`), and a
 * refusal for rate is sent again when the request is a GET and the wait is
 * short (rate-limit-retry.ts). Any other answer is the caller's to read. */
async function send(api: string, method: string, path: string, url: string, init: RequestInit): Promise<Response> {
  const where = `${api} ${method} ${path.split("?")[0]}`;
  const { signal: callers, ...rest } = init;
  let waited = 0;
  for (let attempt = 1; ; attempt++) {
    let res: Response;
    try {
      const limit = AbortSignal.timeout(init.body instanceof FormData ? UPLOAD_TIMEOUT_MS : REQUEST_TIMEOUT_MS);
      res = await fetch(url, { ...rest, method, signal: callers ? AbortSignal.any([limit, callers]) : limit });
    } catch (err) {
      throw noAnswer(method, path, err);
    }
    if (!isRateLimited(res.status)) return res;

    // The body is not read, so its connection is let go.
    await res.body?.cancel().catch(() => undefined);
    const retryAfter = res.headers.get("retry-after");
    const wait = method === "GET" && attempt < MAX_ATTEMPTS ? retryWaitMs(attempt, retryAfter, waited) : null;
    if (wait === null) {
      throw new AtlassianHttpError(rateLimitWords(where, retryAfter, method, attempt), res.status);
    }
    console.error(`rate-limit retry: ${api} ${method} answered 429, attempt ${attempt} of ${MAX_ATTEMPTS}, waiting ${wait}ms`);
    waited += wait;
    await retryClock.sleep(wait);
  }
}

/** A read's answer as JSON. One cut off part way is a request with no answer. */
async function readJson(res: Response, path: string): Promise<unknown> {
  let text: string;
  try {
    text = await res.text();
  } catch (err) {
    throw noAnswer("GET", path, err);
  }
  return JSON.parse(text);
}

/** One entry of accessible-resources: a site the token reaches and the
 * scopes the grant holds there. */
type AccessibleSite = { id: string; url: string; name: string; scopes?: unknown[] };

/** The three APIs called, by the name an error gives them. */
const APIS = {
  Jira: { product: "jira", root: "/rest/api/3" },
  "Confluence v2": { product: "confluence", root: "/wiki/api/v2" },
  "Confluence v1": { product: "confluence", root: "/wiki/rest/api" },
} as const;
type Api = keyof typeof APIS;

export class AtlassianClient {
  private accessToken?: string;
  private cloudId?: string;
  private siteUrl?: string;
  private siteName?: string;
  /** Every site accessible-resources listed, kept from the one call that
   * resolves the tenant, so a refusal can be read against it with no
   * further request (SCRUM-536). */
  private sites?: AccessibleSite[];
  private spaceIdCache = new Map<string, string>();

  constructor(options?: AtlassianClientOptions) {
    this.accessToken = options?.accessToken;
  }

  withToken(accessToken: string): AtlassianClient {
    const c = new AtlassianClient({ accessToken });
    c.cloudId = this.cloudId;
    c.siteUrl = this.siteUrl;
    c.siteName = this.siteName;
    c.sites = this.sites;
    c.spaceIdCache = this.spaceIdCache;
    return c;
  }

  /** Resolve the tenant once, keeping BOTH halves of the answer.
   *
   * accessible-resources returns the cloud ID and the site's browsable base
   * URL together. Every API call needs the first; every link we hand a user
   * needs the second, and it cannot be derived from the cloud ID. The calls
   * all go through api.atlassian.com/ex/jira/{cloudId}, so the site's own
   * hostname never appears anywhere else in a response we can read. Dropping
   * the URL here is what forces callers to surface REST endpoints as if they
   * were links. Cached and copied together so the two can never disagree. */
  private async ensureSite(): Promise<{
    cloudId: string;
    siteUrl: string;
    siteName: string;
  }> {
    if (this.cloudId && this.siteUrl) {
      return {
        cloudId: this.cloudId,
        siteUrl: this.siteUrl,
        siteName: this.siteName ?? "",
      };
    }
    if (!this.accessToken) {
      throw new Error(
        "Atlassian is not connected. Please connect from the dashboard."
      );
    }

    const res = await send(
      "site lookup",
      "GET",
      "/oauth/token/accessible-resources",
      "https://api.atlassian.com/oauth/token/accessible-resources",
      {
        headers: { Authorization: `Bearer ${this.accessToken}` },
      }
    );

    if (!res.ok) {
      throw new AtlassianHttpError(
        `Failed to resolve Atlassian cloud ID: ${res.status} ${res.statusText}`,
        res.status
      );
    }

    const sites = (await readJson(res, "/oauth/token/accessible-resources")) as AccessibleSite[];
    if (sites.length === 0) {
      throw new Error(
        "No Atlassian sites found for this account. Ensure your OAuth app has the correct scopes."
      );
    }

    // Use the first accessible site
    this.cloudId = sites[0].id;
    // Trailing slashes vary by tenant; strip so callers can always join with
    // a leading-slash path without producing a double slash.
    this.siteUrl = sites[0].url.replace(/\/+$/, "");
    this.siteName = sites[0].name ?? "";
    this.sites = sites;
    return {
      cloudId: this.cloudId,
      siteUrl: this.siteUrl,
      siteName: this.siteName,
    };
  }

  private async ensureCloudId(): Promise<string> {
    return (await this.ensureSite()).cloudId;
  }

  /** The site's browsable base URL, e.g. https://example.atlassian.net.
   * Use it to build links a person can actually open. */
  async getSiteUrl(): Promise<string> {
    return (await this.ensureSite()).siteUrl;
  }

  /** Whether the grant reaches Confluence on the site every call lands on,
   * read from the site list accessible-resources returned: Atlassian lists
   * per site the scopes the grant holds there, and a site without Confluence
   * carries no Confluence scope. A site may be listed once per product, so
   * every entry with the site's id counts. `confluence` is null when the list
   * carries no scopes to read. `other` is the first other listed site that
   * carries a Confluence scope, when there is one. No request beyond the one
   * that resolves the tenant. */
  async confluenceAccess(): Promise<{
    site: { name: string; url: string };
    confluence: boolean | null;
    other?: { name: string; url: string };
  }> {
    const { cloudId, siteUrl, siteName } = await this.ensureSite();
    const sites = this.sites ?? [];
    const hasConfluence = (id: string) =>
      sites.some(
        (s) =>
          s.id === id &&
          Array.isArray(s.scopes) &&
          s.scopes.some((scope) => typeof scope === "string" && scope.includes("confluence"))
      );
    const listed = sites.some((s) => s.id === cloudId && Array.isArray(s.scopes));
    const found = sites.find((s) => s.id !== cloudId && hasConfluence(s.id));
    return {
      site: { name: siteName, url: siteUrl },
      confluence: listed ? hasConfluence(cloudId) : null,
      ...(found ? { other: { name: found.name ?? "", url: (found.url ?? "").replace(/\/+$/, "") } } : {}),
    };
  }

  /** The site every call from this client lands on, by the name and URL a
   * person would recognise. A write that answers with these lets the caller
   * see WHICH tenant was written to, which the cloud ID alone never shows. */
  async getSite(): Promise<{ name: string; url: string }> {
    const site = await this.ensureSite();
    return { name: site.siteName, url: site.siteUrl };
  }

  private headers(): Record<string, string> {
    if (!this.accessToken) {
      throw new Error(
        "Atlassian is not connected. Please connect from the dashboard."
      );
    }
    return {
      Authorization: `Bearer ${this.accessToken}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    };
  }

  /** One call to one of the three APIs, refused in words when it is refused.
   * `named` is the path as the words give it: without its query, which can
   * carry a search or an address. */
  private async call(
    api: Api,
    method: string,
    path: string,
    init: RequestInit,
    named = path.split("?")[0]
  ): Promise<Response> {
    const { product, root } = APIS[api];
    const url = `https://api.atlassian.com/ex/${product}/${await this.ensureCloudId()}${root}${path}`;
    const res = await send(api, method, path, url, init);
    if (res.ok) return res;
    const body = await res.text().catch(() => "");
    throw new AtlassianHttpError(
      `${api} ${method} ${named} failed (${res.status}): ${relayed(atlassianWords(body))}`,
      res.status,
      body
    );
  }

  private async read(api: Api, path: string, signal?: AbortSignal): Promise<unknown> {
    return readJson(await this.call(api, "GET", path, { headers: this.headers(), signal }), path);
  }

  private async write(api: Api, method: "POST" | "PUT", path: string, body: unknown): Promise<unknown> {
    const res = await this.call(api, method, path, { headers: this.headers(), body: JSON.stringify(body) });
    return successBody(res, { method, path });
  }

  // ── Jira helpers ──────────────────────────────────────────────

  async jiraGet(path: string): Promise<unknown> {
    return this.read("Jira", path);
  }

  async jiraPost(path: string, body: unknown): Promise<unknown> {
    return this.write("Jira", "POST", path, body);
  }

  /** POST a multipart form, for the endpoints that take a file.
   *
   * Deliberately does not go through headers(): that forces
   * `Content-Type: application/json`, and a multipart body needs fetch to
   * write the content type itself, because only fetch knows the boundary it
   * chose. `X-Atlassian-Token: no-check` is required by Jira on every
   * multipart upload; without it the call is rejected as a possible XSRF.
   *
   * One attempt. An upload is not idempotent, so a retry after an unclear
   * failure can attach the same file twice. */
  async jiraPostMultipart(path: string, form: FormData): Promise<unknown> {
    const { Authorization, Accept } = this.headers();
    const res = await this.call("Jira", "POST", path, {
      headers: { Authorization, Accept, "X-Atlassian-Token": "no-check" },
      body: form,
    });
    return res.json();
  }

  async jiraPut(path: string, body: unknown): Promise<unknown> {
    return this.write("Jira", "PUT", path, body);
  }

  async jiraDelete(path: string): Promise<void> {
    // Named whole: a delete's only query is the connector's own flag, and the
    // gateway's test cleanup reads "already gone" from this sentence.
    await this.call("Jira", "DELETE", path, { headers: this.headers() }, path);
  }

  // ── Confluence v2 helpers (wiki/api/v2) ───────────────────────

  /** `signal` ends the request before its own limit does, for a call that
   * holds many requests to one. */
  async confluenceV2Get(path: string, signal?: AbortSignal): Promise<unknown> {
    return this.read("Confluence v2", path, signal);
  }

  async confluenceV2Post(path: string, body: unknown): Promise<unknown> {
    return this.write("Confluence v2", "POST", path, body);
  }

  async confluenceV2Put(path: string, body: unknown): Promise<unknown> {
    return this.write("Confluence v2", "PUT", path, body);
  }

  async confluenceV2Delete(path: string): Promise<void> {
    await this.call("Confluence v2", "DELETE", path, { headers: this.headers() });
  }

  // Resolve a human-readable space key (e.g. "ENG") to the numeric space ID
  // that v2 endpoints require. Cached because the mapping is stable per cloud.
  async getSpaceIdByKey(spaceKey: string): Promise<string> {
    const cached = this.spaceIdCache.get(spaceKey);
    if (cached) return cached;

    const data = (await this.confluenceV2Get(
      `/spaces?keys=${encodeURIComponent(spaceKey)}`,
    )) as { results?: Array<{ id: string; key: string; currentActiveAlias?: string }> };

    // Only a space that carries the key asked for: a page is created on the
    // strength of this answer. The exact key first, then the key in another
    // case or as the space's current alias.
    const spaces = data.results ?? [];
    const wanted = spaceKey.toLowerCase();
    const found =
      spaces.find((s) => s.key === spaceKey) ??
      spaces.find((s) => s.key?.toLowerCase() === wanted || s.currentActiveAlias?.toLowerCase() === wanted);
    if (!found) {
      const others = spaces.map((s) => s.key).join(", ");
      throw new Error(
        `Confluence space with key '${spaceKey}' not found.${others ? ` Confluence answered with: ${others}.` : ""}`
      );
    }

    this.spaceIdCache.set(spaceKey, found.id);
    return found.id;
  }

  // ── Confluence v1 helpers (wiki/rest/api) ─────────────────────
  // Retained only for CQL search, which has no v2 equivalent.

  async confluenceV1Get(path: string): Promise<unknown> {
    return this.read("Confluence v1", path);
  }
}
