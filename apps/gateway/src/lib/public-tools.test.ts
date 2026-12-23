/**
 * SCRUM-419, part 3: every public read of the tools table leaves gws_run
 * out. Each read's condition is captured and rendered to SQL, so the test
 * holds what the database is asked, not what a comment says.
 */

import { describe, it, expect, vi } from "vitest";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import type { Database } from "@datatorag-mcp/db";

const captured: { where?: SQL } = {};

import { isPublicServerSlug, publicServerTools, publicToolCount } from "./public-tools";

const render = (cond: SQL | undefined) => new PgDialect().sqlToQuery(cond!);

function capturingDb(rows: unknown[]) {
  const where = vi.fn((cond: SQL) => {
    captured.where = cond;
    return Promise.resolve(rows);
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
