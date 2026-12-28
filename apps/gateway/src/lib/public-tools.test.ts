/**
 * SCRUM-419, part 3: every public read of the tools table leaves gws_run
 * out. Each read's condition is captured and rendered to SQL, so the test
 * holds what the database is asked, not what a comment says.
 */

import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { tools, type Database } from "@datatorag-mcp/db";

const captured: { where?: SQL; order?: unknown } = {};

import { isPublicServerSlug, publicRead, publicServerTools, publicToolCount } from "./public-tools";
import { RESTRICTED_PLUGIN_TOOL_NAMES } from "@/gateway/access/restricted-tools";

const render = (cond: SQL | undefined) => new PgDialect().sqlToQuery(cond!);

function capturingDb(rows: unknown[]) {
  const where = vi.fn((cond: SQL) => {
    captured.where = cond;
    const orderBy = (column: unknown) => {
      captured.order = column;
      return Promise.resolve(rows);
    };
    return Object.assign(Promise.resolve(rows), { orderBy });
  });
  return {
    select: () => ({ from: () => ({ innerJoin: () => ({ where }), where }) }),
  } as unknown as Database;
}

function expectUnlisted(cond: SQL | undefined) {
  const { sql, params } = render(cond);
  expect(sql).toMatch(/"namespaced_name" not in \(/);
  expect(params).toContain("gws-mcp__gws_run");
}

describe("public reads of the tools table (SCRUM-419)", () => {
  it("the home and pricing count leaves gws_run out and keeps the active-server filter", async () => {
    expect(await publicToolCount(capturingDb([{ count: 76 }]))).toBe(76);
    expectUnlisted(captured.where);
    expect(render(captured.where).params).toContain("active");
  });

  it("/tools/<slug> leaves gws_run out of the server's list", async () => {
    await publicServerTools(capturingDb([]), "srv-1");
    expectUnlisted(captured.where);
    expect(render(captured.where).params).toContain("srv-1");
  });

  it("both reads leave out every tool the restricted plugin tool table names, and no tool it does not name", async () => {
    expect(RESTRICTED_PLUGIN_TOOL_NAMES.length).toBeGreaterThan(0);
    await publicToolCount(capturingDb([{ count: 76 }]));
    const count = render(captured.where).params;
    await publicServerTools(capturingDb([]), "srv-1");
    const list = render(captured.where).params;
    for (const name of RESTRICTED_PLUGIN_TOOL_NAMES) {
      expect(count, name).toContain(name);
      expect(list, name).toContain(name);
    }
    // By name, so the plugin's other tools stay. The delete for good of a
    // trashed Drive item is one of them: it is counted and listed.
    for (const name of ["gws-mcp__drive_trash_file", "gws-mcp__drive_delete_trashed_file"]) {
      expect(RESTRICTED_PLUGIN_TOOL_NAMES, name).not.toContain(name);
      expect(count, name).not.toContain(name);
      expect(list, name).not.toContain(name);
    }
  });
});

/* SCRUM-454: a plugin whose service only admins are offered (Slack) is not
 * advertised either: not in the counts, not on /tools/<slug>, not in the
 * sitemap. Read from the registry's audience field. */
describe("public reads leave out an admin-only service's plugin (SCRUM-454)", () => {
  function expectNoAdminPlugin(cond: SQL | undefined) {
    const { sql, params } = render(cond);
    expect(sql).toMatch(/not starts_with\("tools"\."namespaced_name", \$\d+\)/);
    expect(params).toContain("slack-mcp__");
  }

  it("the home and pricing count", async () => {
    await publicToolCount(capturingDb([{ count: 1 }]));
    expectNoAdminPlugin(captured.where);
  });

  it("a server's tool list", async () => {
    await publicServerTools(capturingDb([]), "srv-1");
    expectNoAdminPlugin(captured.where);
  });

  it("names no admin-only plugin as a public server, and every other one", () => {
    expect(isPublicServerSlug("slack-mcp")).toBe(false);
    // The same list leaves Brevo out too (SCRUM-468), with no edit of its own.
    expect(isPublicServerSlug("brevo-mcp")).toBe(false);
    for (const slug of ["gws-mcp", "atlassian-mcp", "notion-mcp"]) expect(isPublicServerSlug(slug), slug).toBe(true);
  });
});

describe("public reads of the tools table match what a session is served", () => {
  function expectEnabledOnly(cond: SQL | undefined) {
    expect(render(cond).sql).toContain('"tools"."enabled" = ');
    expect(render(cond).params).toContain(true);
  }

  it("a switched-off tool is not counted", async () => {
    await publicToolCount(capturingDb([{ count: 1 }]));
    expectEnabledOnly(captured.where);
  });

  it("nor listed, and the list comes in name order", async () => {
    captured.order = undefined;
    await publicServerTools(capturingDb([]), "srv-1");
    expectEnabledOnly(captured.where);
    expect(captured.order).toBe(tools.namespacedName);
  });
});

describe("a public page's read when the database fails", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  beforeEach(() => {
    warn.mockClear();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.resetModules();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("publicRead answers the fallback and logs the label with the message only", async () => {
    const failed = new Error("connection refused");
    expect(await publicRead(async () => { throw failed; }, "fallback", "status")).toBe("fallback");
    expect(warn).toHaveBeenCalledWith("[public-read] status failed:", "connection refused");
    expect(await publicRead(async () => "read", "fallback", "status")).toBe("read");
  });

  /** A db whose count read runs `read`, and how often it was asked. */
  function countingDb(read: () => Promise<{ count: number }[]>) {
    const where = vi.fn(read);
    const db = { select: () => ({ from: () => ({ innerJoin: () => ({ where }) }) }) } as unknown as Database;
    return { db, where };
  }

  it("the tool count is read once for every view in five minutes, views at the same moment included", async () => {
    const { publicToolCountOrNull } = await import("./public-tools");
    const { db, where } = countingDb(async () => [{ count: 76 }]);
    expect(await Promise.all([publicToolCountOrNull(db), publicToolCountOrNull(db)])).toEqual([76, 76]);
    vi.setSystemTime(Date.now() + 4 * 60_000);
    expect(await publicToolCountOrNull(db)).toBe(76);
    expect(where).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 2 * 60_000);
    await publicToolCountOrNull(db);
    expect(where).toHaveBeenCalledTimes(2);
  });

  it("a count that never comes back is null after three seconds", async () => {
    vi.useFakeTimers();
    const { publicToolCountOrNull } = await import("./public-tools");
    const count = publicToolCountOrNull(countingDb(() => new Promise(() => {})).db);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await count).toBeNull();
  });

  it("a failed count is null, is not asked again at once, and recovers within the minute", async () => {
    const { publicToolCountOrNull } = await import("./public-tools");
    let down = true;
    const { db, where } = countingDb(async () => {
      if (down) throw new Error("down");
      return [{ count: 76 }];
    });
    expect(await publicToolCountOrNull(db)).toBeNull();
    expect(await publicToolCountOrNull(db)).toBeNull();
    expect(where).toHaveBeenCalledTimes(1);
    down = false;
    vi.setSystemTime(Date.now() + 60_000);
    expect(await publicToolCountOrNull(db)).toBe(76);
  });
});
