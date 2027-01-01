/**
 * Per-phase timings on the connection-path events.
 *
 * A long-lived client sometimes gives up connecting to /mcp after 30 s, and
 * an authenticated initialize or tools/list is a few Postgres queries with
 * no timeout of their own. These tests pin the measuring, never a behaviour:
 * every phase is a number when it ran and absent when it did not, the pool
 * read can throw without failing anything, and no property carries a token
 * or a hash of one.
 */
import { createHash } from "node:crypto";
import express from "express";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "@datatorag-mcp/db";

const capture = vi.fn();
vi.mock("../lib/posthog-server.js", () => ({
  getPosthog: () => ({ capture }),
}));
vi.mock("./user-email.js", () => ({
  resolveUserEmail: vi.fn(async () => "user@example.com"),
  identityProps: (email: string | null) => (email ? { user_email: email, $set: { email } } : {}),
}));

import {
  inFlightQueries,
  isStaleSession,
  msSince,
  poolStats,
  requestTimingProps,
  timed,
  timingProps,
  type McpRequestTiming,
} from "./mcp-timings";
import { classifyMcpRequest } from "./mcp-session";
import { mcpBearerGate } from "./bearer-auth";
import { trackMcpRequestReceived, trackMcpSessionInitialized, trackMcpToolsListed } from "./mcp-analytics";

/** A db whose postgres.js client says it was built with `max`. */
const dbWithMax = (max: number) => ({ $client: { options: { max } } }) as unknown as Database;
/** A db whose client cannot be read at all. */
const throwingDb = Object.defineProperty({}, "$client", {
  get() {
    throw new Error("client gone");
  },
}) as unknown as Database;

const lastProps = () => capture.mock.calls.at(-1)![0].properties as Record<string, unknown>;

beforeEach(() => {
  vi.clearAllMocks();
});

describe("timed", () => {
  it("records a number of milliseconds and returns the result untouched", async () => {
    const seen: number[] = [];
    const out = await timed(async () => "rows", (ms) => seen.push(ms));
    expect(out).toBe("rows");
    expect(seen).toHaveLength(1);
    expect(typeof seen[0]).toBe("number");
    expect(seen[0]).toBeGreaterThanOrEqual(0);
  });

  it("rethrows the same error and still records the phase, which did run", async () => {
    const boom = new Error("db down");
    const seen: number[] = [];
    await expect(timed(async () => Promise.reject(boom), (ms) => seen.push(ms))).rejects.toBe(boom);
    expect(seen).toHaveLength(1);
  });

  it("counts its queries in flight while it runs and releases them after, even on a throw", async () => {
    const before = inFlightQueries();
    let during = -1;
    await timed(async () => {
      during = inFlightQueries();
    }, () => {}, 2);
    expect(during).toBe(before + 2);
    expect(inFlightQueries()).toBe(before);
    await timed(async () => Promise.reject(new Error("x")), () => {}).catch(() => {});
    expect(inFlightQueries()).toBe(before);
  });

  it("a recorder that throws never reaches the caller", async () => {
    await expect(timed(async () => 1, () => { throw new Error("sink"); })).resolves.toBe(1);
  });
});

describe("poolStats", () => {
  it("reads the configured size off the postgres.js client and derives idle and waiting from queries in flight", async () => {
    expect(poolStats(dbWithMax(10))).toEqual({ pool_size: 10, pool_idle: 10, pool_waiting: 0 });
    let seen: unknown;
    await timed(async () => {
      seen = poolStats(dbWithMax(2));
    }, () => {}, 3);
    expect(seen).toEqual({ pool_size: 2, pool_idle: 0, pool_waiting: 1 });
  });

  it("is empty, never a throw, when the client cannot be read", () => {
    expect(poolStats(throwingDb)).toEqual({});
    expect(poolStats({} as Database)).toEqual({});
  });
});

describe("timingProps", () => {
  it("names each phase that ran and leaves out each that did not, never as 0", () => {
    expect(timingProps({ bearerMs: 3.2, totalMs: 9 })).toEqual({ bearer_ms: 3.2, total_ms: 9 });
    expect(timingProps({ launchMs: 0, adminMs: 1, toolsRowsMs: 2 })).toEqual({ launch_ms: 0, admin_ms: 1, tools_rows_ms: 2 });
    expect(timingProps(undefined)).toEqual({});
  });
});

describe("stale_session", () => {
  it("is true exactly on the inputs that take the stale-id 404 path", () => {
    // A wiped map: the id is held by nobody.
    expect(classifyMcpRequest({ method: "POST", sessionId: "old", known: false })).toBe("unknown_session");
    expect(isStaleSession("old", undefined, "u1")).toBe(true);
    // Held by another user: the handler answers the same 404.
    expect(isStaleSession("theirs", { userId: "u2" }, "u1")).toBe(true);
    // Held by this user: routed, not stale.
    expect(isStaleSession("mine", { userId: "u1" }, "u1")).toBe(false);
    // No id at all: an initialize, not stale.
    expect(isStaleSession(undefined, undefined, "u1")).toBe(false);
  });

  it("rides on mcp_request_received as true for the 404, with every timing a number", async () => {
    const timing: McpRequestTiming = { start: performance.now(), pool: poolStats(dbWithMax(10)), bearerMs: 4.5 };
    await trackMcpRequestReceived({} as Database, {
      userId: "u1",
      authenticated: true,
      action: "unknown_session",
      method: "POST",
      timing: requestTimingProps(timing, {}, true),
    });
    const p = lastProps();
    expect(p.stale_session).toBe(true);
    for (const k of ["bearer_ms", "total_ms", "pool_size", "pool_idle", "pool_waiting"]) expect(typeof p[k]).toBe("number");
    expect(p).not.toHaveProperty("launch_ms");
    expect(p).not.toHaveProperty("admin_ms");
    expect(p).not.toHaveProperty("tools_rows_ms");
  });
});

describe("the timings on each event", () => {
  const timing = (): McpRequestTiming => ({ start: performance.now() - 5, pool: poolStats(dbWithMax(10)), bearerMs: 2 });

  it("mcp_request_received for an initialize carries bearer, launch, admin, total and the pool", async () => {
    await trackMcpRequestReceived({} as Database, {
      userId: "u1",
      authenticated: true,
      action: "initialize",
      method: "POST",
      timing: requestTimingProps(timing(), { launchMs: 1.5, adminMs: 0.7 }, false),
    });
    const p = lastProps();
    for (const k of ["bearer_ms", "launch_ms", "admin_ms", "total_ms", "pool_size", "pool_idle", "pool_waiting"]) {
      expect(typeof p[k], k).toBe("number");
    }
    expect(p.total_ms as number).toBeGreaterThanOrEqual(5);
    expect(p.stale_session).toBe(false);
  });

  it("mcp_session_initialized carries the same numbers", async () => {
    await trackMcpSessionInitialized({} as Database, "u1", {
      clientName: "claude-code",
      timing: { ...timingProps({ bearerMs: 2, launchMs: 1, adminMs: 1, totalMs: 6 }), ...poolStats(dbWithMax(10)) },
    });
    const p = lastProps();
    for (const k of ["bearer_ms", "launch_ms", "admin_ms", "total_ms", "pool_size", "pool_idle", "pool_waiting"]) {
      expect(typeof p[k], k).toBe("number");
    }
    expect(p.client_name).toBe("claude-code");
  });

  it("mcp_tools_listed carries tools_rows_ms, admin_ms, total_ms and the pool", async () => {
    await trackMcpToolsListed({} as Database, "u1", {
      connectorTools: 3,
      builtinTools: 2,
      timing: { ...timingProps({ toolsRowsMs: 12, adminMs: 1, totalMs: 13 }), ...poolStats(dbWithMax(10)) },
    });
    const p = lastProps();
    for (const k of ["tools_rows_ms", "admin_ms", "total_ms", "pool_size", "pool_idle", "pool_waiting"]) {
      expect(typeof p[k], k).toBe("number");
    }
    expect(p.tool_count).toBe(5);
  });

  it("a timing that was never measured adds nothing, as before", async () => {
    await trackMcpToolsListed({} as Database, "u1", { connectorTools: 1, builtinTools: 1 });
    const p = lastProps();
    for (const k of ["tools_rows_ms", "admin_ms", "total_ms", "pool_size", "pool_idle", "pool_waiting"]) {
      expect(p).not.toHaveProperty(k);
    }
  });
});

describe("through the /mcp bearer gate", () => {
  const TOKEN = "opaque-oauth-access-token-timings";
  const HASH = createHash("sha256").update(TOKEN).digest("hex");

  async function serve(opts: { poolStats?: () => ReturnType<typeof poolStats>; valid?: boolean }) {
    const app = express();
    const validate = async () =>
      opts.valid === false
        ? { ok: false as const, reason: "invalid" as const, userId: null }
        : { ok: true as const, userId: "u1", clientId: "c1" };
    app.use("/mcp", mcpBearerGate(validate, { authed: express.json(), unauthed: express.json() }, { poolStats: opts.poolStats }));
    app.all("/mcp", async (req, res) => {
      const timing = res.locals.mcpTiming as McpRequestTiming;
      // What mcp-endpoint.ts does at the hand-off: the event, then the answer.
      await trackMcpRequestReceived({} as Database, {
        userId: "u1",
        authenticated: true,
        action: "unknown_session",
        method: req.method,
        timing: requestTimingProps(timing, {}, true),
      });
      res.status(404).json({ error: "session_not_found" });
    });
    const server = await new Promise<import("node:http").Server>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const { port } = server.address() as import("node:net").AddressInfo;
    return { url: `http://127.0.0.1:${port}/mcp`, close: () => new Promise((r) => server.close(r)) };
  }

  it("measures the bearer and the whole request, and no property carries the token or its hash", async () => {
    const s = await serve({ poolStats: () => poolStats(dbWithMax(10)) });
    try {
      const res = await fetch(s.url, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", "mcp-session-id": "stale" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect(res.status).toBe(404);
      const p = lastProps();
      expect(typeof p.bearer_ms).toBe("number");
      expect(typeof p.total_ms).toBe("number");
      expect(p.pool_size).toBe(10);
      expect(p.stale_session).toBe(true);
      const text = JSON.stringify(capture.mock.calls);
      expect(text).not.toContain(TOKEN);
      expect(text).not.toContain(HASH);
      expect(text).not.toContain(HASH.slice(0, 16));
    } finally {
      await s.close();
    }
  });

  it("a pool read that throws fails nothing: the request is answered and the pool properties are absent", async () => {
    const s = await serve({
      poolStats: () => {
        throw new Error("pool read failed");
      },
    });
    try {
      const res = await fetch(s.url, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", "mcp-session-id": "stale" },
        body: "{}",
      });
      expect(res.status).toBe(404);
      const p = lastProps();
      expect(typeof p.bearer_ms).toBe("number");
      for (const k of ["pool_size", "pool_idle", "pool_waiting"]) expect(p).not.toHaveProperty(k);
    } finally {
      await s.close();
    }
  });

  it("without a bearer, the bearer phase is absent rather than 0", async () => {
    const s = await serve({ poolStats: () => poolStats(dbWithMax(10)) });
    try {
      await fetch(s.url, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      const p = lastProps();
      expect(p).not.toHaveProperty("bearer_ms");
      expect(typeof p.total_ms).toBe("number");
    } finally {
      await s.close();
    }
  });
});

describe("msSince", () => {
  it("is a non-negative number", () => {
    expect(msSince(performance.now())).toBeGreaterThanOrEqual(0);
  });
});
