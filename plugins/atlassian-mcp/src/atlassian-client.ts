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
    /** The response body as Atlassian sent it, where a caller words the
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
  const raw = e?.cause?.code ?? e?.code ?? e?.name;
  return typeof raw === "string" && /^[A-Z][A-Za-z0-9_]{0,40}$/.test(raw) ? raw : "network error";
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

/** One request to Atlassian. A request that got no answer is said to be
 * exactly that (`noAnswer`). */
async function send(method: string, path: string, url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (err) {
    throw noAnswer(method, path, err);
  }
}

/** One entry of accessible-resources: a site the token reaches and the
 * scopes the grant holds there. */
type AccessibleSite = { id: string; url: string; name: string; scopes?: unknown[] };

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

    const sites = (await res.json()) as AccessibleSite[];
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

  // ── Jira helpers ──────────────────────────────────────────────

  async jiraGet(path: string): Promise<unknown> {
    const cloudId = await this.ensureCloudId();
    const url = `https://api.atlassian.com/ex/jira/${cloudId}/rest/api/3${path}`;
    const res = await send("GET", path, url, { headers: this.headers() });
    if (!res.ok) {
      const body = await res.text();
      throw new AtlassianHttpError(`Jira GET ${path} failed (${res.status}): ${body}`, res.status);
    }
    return res.json();
  }

  async jiraPost(path: string, body: unknown): Promise<unknown> {
    const cloudId = await this.ensureCloudId();
    const url = `https://api.atlassian.com/ex/jira/${cloudId}/rest/api/3${path}`;
    const res = await send("POST", path, url, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const text = await res.text();
      throw new AtlassianHttpError(`Jira POST ${path} failed (${res.status}): ${text}`, res.status);
    }
    return successBody(res, { method: "POST", path });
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
    const cloudId = await this.ensureCloudId();
    if (!this.accessToken) {
      throw new Error(
        "Atlassian is not connected. Please connect from the dashboard."
      );
    }
    const url = `https://api.atlassian.com/ex/jira/${cloudId}/rest/api/3${path}`;
    const res = await send("POST", path, url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.accessToken}`,
        Accept: "application/json",
        "X-Atlassian-Token": "no-check",
      },
      body: form,
    });
    if (!res.ok) {
      const text = (await res.text()).slice(0, 500);
      throw new AtlassianHttpError(
        `Jira POST ${path} failed (${res.status}): ${text}`,
        res.status
      );
    }
    return res.json();
  }

  async jiraPut(path: string, body: unknown): Promise<unknown> {
    const cloudId = await this.ensureCloudId();
    const url = `https://api.atlassian.com/ex/jira/${cloudId}/rest/api/3${path}`;
    const res = await send("PUT", path, url, {
      method: "PUT",
      headers: this.headers(),
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const text = await res.text();
      throw new AtlassianHttpError(`Jira PUT ${path} failed (${res.status}): ${text}`, res.status);
    }
    return successBody(res, { method: "PUT", path });
  }

  async jiraDelete(path: string): Promise<void> {
    const cloudId = await this.ensureCloudId();
    const url = `https://api.atlassian.com/ex/jira/${cloudId}/rest/api/3${path}`;
    const res = await send("DELETE", path, url, {
      method: "DELETE",
      headers: this.headers(),
    });
    if (!res.ok) {
      const text = await res.text();
      throw new AtlassianHttpError(`Jira DELETE ${path} failed (${res.status}): ${text}`, res.status);
    }
  }

  // ── Confluence v2 helpers (wiki/api/v2) ───────────────────────

  async confluenceV2Get(path: string): Promise<unknown> {
    const cloudId = await this.ensureCloudId();
    const url = `https://api.atlassian.com/ex/confluence/${cloudId}/wiki/api/v2${path}`;
    const res = await send("GET", path, url, { headers: this.headers() });
    if (!res.ok) {
      const body = await res.text();
      throw new AtlassianHttpError(
        `Confluence v2 GET ${path} failed (${res.status}): ${body}`,
        res.status
      );
    }
    return res.json();
  }

  async confluenceV2Post(path: string, body: unknown): Promise<unknown> {
    const cloudId = await this.ensureCloudId();
    const url = `https://api.atlassian.com/ex/confluence/${cloudId}/wiki/api/v2${path}`;
    const res = await send("POST", path, url, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const text = await res.text();
      throw new AtlassianHttpError(
        `Confluence v2 POST ${path} failed (${res.status}): ${text}`,
        res.status
      );
    }
    return successBody(res, { method: "POST", path });
  }

  async confluenceV2Put(path: string, body: unknown): Promise<unknown> {
    const cloudId = await this.ensureCloudId();
    const url = `https://api.atlassian.com/ex/confluence/${cloudId}/wiki/api/v2${path}`;
    const res = await send("PUT", path, url, {
      method: "PUT",
      headers: this.headers(),
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const text = await res.text();
      throw new AtlassianHttpError(
        `Confluence v2 PUT ${path} failed (${res.status}): ${text}`,
        res.status
      );
    }
    return successBody(res, { method: "PUT", path });
  }

  async confluenceV2Delete(path: string): Promise<void> {
    const cloudId = await this.ensureCloudId();
    const url = `https://api.atlassian.com/ex/confluence/${cloudId}/wiki/api/v2${path}`;
    const res = await send("DELETE", path, url, {
      method: "DELETE",
      headers: this.headers(),
    });
    if (!res.ok) {
      const text = await res.text();
      throw new AtlassianHttpError(
        `Confluence v2 DELETE ${path} failed (${res.status}): ${text}`,
        res.status
      );
    }
  }

  // Resolve a human-readable space key (e.g. "ENG") to the numeric space ID
  // that v2 endpoints require. Cached because the mapping is stable per cloud.
  async getSpaceIdByKey(spaceKey: string): Promise<string> {
    const cached = this.spaceIdCache.get(spaceKey);
    if (cached) return cached;

    const data = (await this.confluenceV2Get(
      `/spaces?keys=${encodeURIComponent(spaceKey)}`,
    )) as { results?: Array<{ id: string; key: string }> };

    const found = data.results?.find((s) => s.key === spaceKey) ?? data.results?.[0];
    if (!found) {
      throw new Error(`Confluence space with key '${spaceKey}' not found.`);
    }

    this.spaceIdCache.set(spaceKey, found.id);
    return found.id;
  }

  // ── Confluence v1 helpers (wiki/rest/api) ─────────────────────
  // Retained only for CQL search, which has no v2 equivalent.

  async confluenceV1Get(path: string): Promise<unknown> {
    const cloudId = await this.ensureCloudId();
    const url = `https://api.atlassian.com/ex/confluence/${cloudId}/wiki/rest/api${path}`;
    const res = await send("GET", path, url, { headers: this.headers() });
    if (!res.ok) {
      const body = await res.text();
      throw new AtlassianHttpError(
        `Confluence v1 GET ${path} failed (${res.status}): ${body}`,
        res.status,
        body
      );
    }
    return res.json();
  }
}
