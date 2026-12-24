import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AtlassianClient, AtlassianHttpError, AtlassianUnreachableError } from "./atlassian-client.js";
import { ERROR_META_KEY, errorMetaFor } from "./error-meta.js";
import { retryClock } from "./rate-limit-retry.js";
import { handleConsume } from "./internal/consume.js";
import { handleConfluence } from "./tools/confluence.js";
import { addJiraAttachment } from "./tools/jira.js";

/** What the connector does when Atlassian is slow, refuses for rate, fails,
 * or has more than one page to give. All of it runs the REAL client against a
 * stubbed fetch, so the requests counted here are the requests sent. */

const CLOUD = "cloud-1";
const SITES = [{ id: CLOUD, name: "example", url: "https://example.atlassian.net" }];
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

type Sent = { method: string; path: string; signal?: AbortSignal | null };

/** Answers the site lookup, and hands every other request to `answer`. */
function atlassian(answer: (path: string, method: string, nth: number) => Response | Promise<Response>): Sent[] {
  const sent: Sent[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/oauth/token/accessible-resources")) return json(SITES);
      const path = url.replace(/^https:\/\/api\.atlassian\.com\/ex\/(jira|confluence)\/cloud-1\/(rest\/api\/3|wiki\/api\/v2|wiki\/rest\/api)/, "");
      const method = init?.method ?? "GET";
      sent.push({ method, path, signal: init?.signal });
      return answer(path, method, sent.length);
    })
  );
  return sent;
}

const client = () => new AtlassianClient({ accessToken: "t" });
const failure = (p: Promise<unknown>): Promise<Error> =>
  p.then(
    () => {
      throw new Error("expected a failure");
    },
    (e: Error) => e
  );
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const meta = (res: any) => res._meta?.[ERROR_META_KEY];

let waits: number[];
beforeEach(() => {
  waits = [];
  vi.spyOn(retryClock, "sleep").mockImplementation(async (ms) => void waits.push(ms));
  vi.spyOn(retryClock, "random").mockReturnValue(0.5);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("a request that is never answered", () => {
  it("every request carries a limit under the 60 seconds the gateway gives a call", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const sent = atlassian(() => json({}));
    await client().jiraGet("/issue/P-1");
    await client().confluenceV2Post("/pages", {});
    // An upload keeps the longer limit.
    await client().jiraPostMultipart("/issue/P-1/attachments", new FormData());
    expect(sent.every((s) => s.signal instanceof AbortSignal)).toBe(true);
    // Three site lookups and the three calls.
    expect(timeout.mock.calls).toEqual([[45_000], [45_000], [45_000], [45_000], [45_000], [60_000]]);
  });

  it("a request past its limit is named a timeout, and is unreachable", async () => {
    atlassian(() => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    });
    const err = await failure(client().jiraPut("/issue/P-1", {}));
    expect(err).toBeInstanceOf(AtlassianUnreachableError);
    expect(err.message).toBe(
      "No answer came back from Atlassian for PUT /issue/P-1 (TimeoutError). The change may or may not have been applied; it was not sent again."
    );
  });

  it("a read whose answer stops part way says the same as one with no answer", async () => {
    atlassian(
      () =>
        new Response(
          new ReadableStream({
            start: (c) => c.error(new DOMException("The operation was aborted due to timeout", "TimeoutError")),
          })
        )
    );
    const err = await failure(client().jiraGet("/issue/P-1"));
    expect(err.message).toBe("No answer came back from Atlassian for GET /issue/P-1 (TimeoutError). It was not sent again.");
    expect(errorMetaFor(err)).toEqual({ kind: "unreachable" });
  });
});

describe("a refusal for rate", () => {
  it("a GET waits what Atlassian asks and is sent again", async () => {
    const sent = atlassian((_p, _m, n) => (n === 1 ? json({}, 429, { "Retry-After": "2" }) : json({ ok: true })));
    expect(await client().jiraGet("/issue/P-1")).toEqual({ ok: true });
    expect(sent).toHaveLength(2);
    expect(waits).toEqual([2000]);
  });

  it("with no Retry-After the wait is drawn with jitter, and three refusals end it", async () => {
    const sent = atlassian(() => json({}, 429));
    const err = (await failure(client().confluenceV2Get("/pages/1?x=y"))) as AtlassianHttpError;
    expect(sent).toHaveLength(3);
    expect(waits).toEqual([500, 1000]);
    expect(err.status).toBe(429);
    expect(err.message).toBe(
      "Atlassian's rate limit refused Confluence v2 GET /pages/1 (429) and did not say how long to wait. The request did not run. It was sent 3 times and refused each time."
    );
  });

  it("a wait longer than one call takes is said, not taken", async () => {
    const sent = atlassian(() => json({}, 429, { "Retry-After": "30" }));
    const err = await failure(client().jiraGet("/issue/P-1"));
    expect(sent).toHaveLength(1);
    expect(waits).toEqual([]);
    expect(err.message).toBe(
      "Atlassian's rate limit refused Jira GET /issue/P-1 (429) and asked for a wait of 30 seconds before the next request. The request did not run. That wait is longer than one call waits on its own, so it was not sent again."
    );
  });

  it.each([["5"], [null]])("a second refusal past the time left (Retry-After %s) says how often it was sent", async (second) => {
    const sent = atlassian((_p, _m, n) => json({}, 429, n === 1 ? { "Retry-After": "8" } : second ? { "Retry-After": second } : {}));
    const err = await failure(client().jiraGet("/issue/P-1"));
    expect(sent).toHaveLength(2);
    expect(err.message).toMatch(/The request did not run\. It was sent 2 times and refused each time\.$/);
  });

  it.each([
    ["POST", (c: AtlassianClient) => c.jiraPost("/issue", {})],
    ["PUT", (c: AtlassianClient) => c.confluenceV2Put("/pages/1", {})],
    ["DELETE", (c: AtlassianClient) => c.jiraDelete("/issue/P-1")],
    ["POST", (c: AtlassianClient) => c.jiraPostMultipart("/issue/P-1/attachments", new FormData())],
  ])("a %s is sent once, and the wait is in the words", async (_m, call) => {
    const sent = atlassian(() => json({}, 429, { "Retry-After": "1" }));
    const err = await failure(call(client()));
    expect(sent).toHaveLength(1);
    expect(err.message).toContain("asked for a wait of 1 second before the next request. The request did not run. It was not sent again.");
    expect(errorMetaFor(err)).toEqual({ kind: "http", status: 429 });
  });

  it.each([500, 502, 503])("a %s is not retried", async (status) => {
    const sent = atlassian(() => json({}, status, { "Retry-After": "1" }));
    await failure(client().jiraGet("/issue/P-1"));
    expect(sent).toHaveLength(1);
  });
});

describe("the words of a refusal", () => {
  it.each([
    ["Jira's errorMessages and field errors", { errorMessages: ["Bad query."], errors: { limit: "too big" } }, "Bad query. limit: too big"],
    ["a v2 error list", { errors: [{ status: 400, title: "Bad id", detail: "not a number" }] }, "Bad id: not a number"],
    ["a message", { statusCode: 400, message: "No such thing" }, "No such thing"],
    ["JSON with no message", { odd: 1 }, '{"odd":1}'],
  ])("relays %s", async (_name, body, words) => {
    atlassian(() => json(body, 400));
    const err = await failure(client().jiraGet("/user/search?query=a.person%40example.com"));
    expect(err.message).toBe(`Jira GET /user/search failed (400): ${words}`);
  });

  // The gateway's test cleanup (tests/cleanup.ts) matches this sentence.
  it("names a Jira delete with the connector's own flag", async () => {
    atlassian(() => json({ errorMessages: ["Issue does not exist"] }, 404));
    const err = await failure(client().jiraDelete("/issue/P-1?deleteSubtasks=false"));
    expect(err.message).toBe("Jira DELETE /issue/P-1?deleteSubtasks=false failed (404): Issue does not exist");
  });

  it("holds a long body to 500 characters", async () => {
    atlassian(() => new Response("x".repeat(5000), { status: 500 }));
    const err = await failure(client().confluenceV2Get("/spaces?keys=SECRET"));
    expect(err.message).toBe(`Confluence v2 GET /spaces failed (500): ${"x".repeat(500)}\u2026`);
  });
});

describe("whose failure it was", () => {
  const file = { bytes: new Uint8Array([1]), name: "a.txt", type: "text/plain" };
  const attach = () => addJiraAttachment(client(), { issue_key: "P-1" }, file);

  it.each([
    ["the issue read", "/issue/P-1?"],
    ["the settings read", "/attachment/meta"],
    ["the upload", "/issue/P-1/attachments"],
  ])("jira_add_attachment marks a 503 on %s as Atlassian's", async (_name, failing) => {
    atlassian((path) => (path.startsWith(failing) ? json({}, 503) : json({ enabled: true })));
    const res = await attach();
    expect(meta(res)).toEqual({ kind: "http", status: 503 });
  });

  it("the file route marks a call with no file as refused", async () => {
    const form = new FormData();
    form.append("args", "{}");
    const wire = new Response(form);
    const res = await handleConsume({
      method: "POST",
      headers: { "x-user-token": "t", "x-tool-name": "jira_add_attachment", "content-type": wire.headers.get("content-type")! },
      body: wire.body as unknown as AsyncIterable<Uint8Array>,
    });
    expect(meta(res.body)).toEqual({ kind: "refused" });
  });

  const reply = () => handleConfluence(client(), "confluence_add_comment", { page_id: "1", body: "x", parent_comment_id: "9" });

  it.each([401, 403, 500])("a %s while looking up the parent comment is thrown as it is, and nothing is posted", async (status) => {
    const sent = atlassian(() => json({}, status));
    const err = await failure(reply());
    expect(errorMetaFor(err)).toEqual({ kind: "http", status });
    expect(sent.some((s) => s.method === "POST")).toBe(false);
  });

  it("a 404 for both kinds is a comment that is not there", async () => {
    atlassian(() => json({}, 404));
    const res = (await reply()) as { isError?: boolean; content: { text: string }[] };
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("No footer or inline comment");
  });

  it.each([400, 403, 503])("a %s from the footer lookup still finds an inline parent", async (status) => {
    const sent = atlassian((path, method) =>
      method === "GET" && path.startsWith("/footer-comments") ? json({}, status) : json({ id: "9" })
    );
    await reply();
    expect(sent.at(-1)).toMatchObject({ method: "POST", path: "/inline-comments" });
  });

  it("a 400 for both kinds is Atlassian's refusal, not a missing comment", async () => {
    atlassian(() => json({ message: "bad id" }, 400));
    expect((await failure(reply())).message).toContain("failed (400): bad id");
  });
});

describe("getSpaceIdByKey", () => {
  const spaces = (results: unknown[]) => atlassian(() => json({ results }));

  it("refuses when no space returned has the key, naming the ones that were", async () => {
    spaces([{ id: "1", key: "OTHER" }]);
    const err = await failure(client().getSpaceIdByKey("ENG"));
    expect(err.message).toBe("Confluence space with key 'ENG' not found. Confluence answered with: OTHER.");
  });

  it.each([
    ["the exact key first", [{ id: "1", key: "eng" }, { id: "2", key: "ENG" }], "2"],
    ["a key in another case", [{ id: "1", key: "eng" }], "1"],
    ["a space's current alias", [{ id: "1", key: "OLD", currentActiveAlias: "ENG" }], "1"],
  ])("takes %s", async (_name, results, id) => {
    spaces(results);
    expect(await client().getSpaceIdByKey("ENG")).toBe(id);
  });
});

describe("confluence_get_comments on a busy page", () => {
  const get = async () => {
    const res = (await handleConfluence(client(), "confluence_get_comments", { page_id: "1" })) as { content: { text: string }[] };
    // One part, and a list, whatever is missing: a caller parses it as that.
    expect(res.content).toHaveLength(1);
    const comments = JSON.parse(res.content[0].text) as { id?: string; comments_left_out?: string }[];
    expect(comments.slice(0, -1).some((c) => c.comments_left_out !== undefined)).toBe(false);
    return { ids: comments.flatMap((c) => c.id ?? []), note: comments.at(-1)?.comments_left_out };
  };
  const list = (ids: string[], cursor?: string) =>
    json({
      results: ids.map((id) => ({ id })),
      _links: cursor ? { next: `/wiki/api/v2/anything?limit=25&cursor=${encodeURIComponent(cursor)}` } : {},
    });

  it("follows every page of comments and of replies, with the cursor on our own path", async () => {
    const sent = atlassian((path) => {
      if (path === "/pages/1/footer-comments?body-format=storage") return list(["f1"], "a+b=");
      if (path === "/pages/1/footer-comments?body-format=storage&cursor=a%2Bb%3D") return list(["f2"]);
      if (path === "/footer-comments/f1/children?body-format=storage") return list(["r1"], "c");
      if (path === "/footer-comments/f1/children?body-format=storage&cursor=c") return list(["r2"]);
      return list([]);
    });
    expect(await get()).toEqual({ ids: ["f1", "r1", "r2", "f2"], note: undefined });
    expect(sent.some((s) => s.path.includes("anything"))).toBe(false);
  });

  it("stops at the page cap and says so on the last comment, leaving the answer the list it was", async () => {
    let n = 0;
    atlassian((path) => (path.startsWith("/pages/1/footer-comments") ? list([`f${++n}`], `c${n}`) : list([])));
    const out = await get();
    expect(out.ids).toHaveLength(20);
    expect(out.note).toContain("20 pages");
  });

  it("a later page that fails keeps what was read and says why it stops", async () => {
    atlassian((path) => {
      if (path.includes("cursor=")) return json({}, 500);
      return path.startsWith("/pages/1/footer-comments") ? list(["f1"], "c") : list([]);
    });
    const out = await get();
    expect(out.ids).toEqual(["f1"]);
    expect(out.note).toContain("failed (500)");
  });

  it.each(["https://", "/wiki/api/v2/x?limit=25"])("a next link with no cursor to read (%s) keeps what was read and says so", async (next) => {
    atlassian((path) => (path.startsWith("/pages/1/footer") ? json({ results: [{ id: "f1" }], _links: { next } }) : list([])));
    const out = await get();
    expect(out.ids).toEqual(["f1"]);
    expect(out.note).toContain("without a cursor");
  });

  it("a comment listed under itself ends at the depth limit", async () => {
    atlassian((path) => (path.startsWith("/pages/1/inline") ? list([]) : list(["f1"])));
    expect((await get()).ids).toHaveLength(6);
  });

  it("a first page that fails fails the call", async () => {
    atlassian(() => json({}, 500));
    expect(errorMetaFor(await failure(get()))).toEqual({ kind: "http", status: 500 });
  });

  it("asks for at most five comments' replies at once", async () => {
    let running = 0;
    let most = 0;
    atlassian(async (path) => {
      if (path.startsWith("/pages/1/footer")) return list(Array.from({ length: 25 }, (_, i) => `f${i}`));
      if (path.startsWith("/pages/1/inline")) return list(Array.from({ length: 25 }, (_, i) => `i${i}`));
      most = Math.max(most, ++running);
      await new Promise((r) => setTimeout(r, 1));
      running--;
      return list([]);
    });
    expect((await get()).ids).toHaveLength(50);
    expect(most).toBe(5);
  });

  it("replies that cannot be read cost those replies, not the comments", async () => {
    atlassian((path) => {
      if (path.startsWith("/footer-comments/f1/")) return json({}, 503);
      if (path.startsWith("/footer-comments/f2/")) return list(["r2"]);
      return path.startsWith("/pages/1/footer") ? list(["f1", "f2"]) : list([]);
    });
    const out = await get();
    expect(out.ids).toEqual(["f1", "f2", "r2"]);
    expect(out.note).toContain("The replies to a comment could not be read");
    expect(out.note).toContain("(503)");
  });

  it("ends a request still running when its time is up, and keeps what was read", async () => {
    const real = AbortSignal.timeout.bind(AbortSignal);
    const time = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => (ms === 40_000 ? time.signal : real(ms)));
    const sent = atlassian((path) => {
      if (path.startsWith("/pages/1/footer")) return list(["f1"]);
      if (path.startsWith("/pages/1/inline")) return list([]);
      time.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
      throw time.signal.reason;
    });
    const out = await get();
    expect(out.ids).toEqual(["f1"]);
    expect(out.note).toContain("Reading stopped after 40 seconds.");
    expect(sent.at(-1)?.signal?.aborted).toBe(true);
  });

  it("leaves out whole comments that do not fit, so the JSON is never cut, and counts them", async () => {
    const big = (id: string) => ({ id, body: { storage: { value: "x".repeat(400_000) } } });
    atlassian((path) => (path.startsWith("/pages/1/footer") ? json({ results: [big("f1"), big("f2"), big("f3"), { id: "f4" }] }) : list([])));
    const out = await get();
    expect(out.ids).toEqual(["f1", "f2", "f4"]);
    expect(out.note).toContain("1 comment did not fit in one answer");
  });

  it("with no comment to put it on, the note is the one entry", async () => {
    atlassian((path) => (path.startsWith("/pages/1/footer") ? json({ results: [], _links: { next: "https://" } }) : list([])));
    expect(await get()).toEqual({ ids: [], note: expect.stringContaining("without a cursor") });
  });

  it("stops asking for replies once its time is spent, and says so", async () => {
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const sent = atlassian((path) => {
      if (path.startsWith("/pages/1/footer")) return list(Array.from({ length: 12 }, (_, i) => `f${i}`));
      if (path.startsWith("/pages/1/inline")) return list([]);
      now += 10_000;
      return list([]);
    });
    const out = await get();
    expect(out.ids).toHaveLength(12);
    expect(out.note).toContain("seconds");
    expect(sent.length).toBeLessThan(14);
  });
});
