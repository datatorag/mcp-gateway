/**
 * /api/me carries the caller's own role (SCRUM-302).
 *
 * It is what the dashboard rail reads to decide whether to render the admin
 * entry. Presentation only: every admin surface re-reads the column on the
 * server, so a client that patches this answer gains nothing but a link that
 * 404s.
 */

import { describe, expect, it, vi } from "vitest";

const getSessionUserId = vi.fn().mockResolvedValue("user-1");
const seesTeams = vi.fn(async (_db: unknown, _userId: string) => true);
vi.mock("@/gateway/organizations/permissions", () => ({ seesTeams: (db: unknown, id: string) => seesTeams(db, id) }));
vi.mock("@/lib/session", () => ({ getSessionUserId: () => getSessionUserId() }));

const row = { id: "user-1", email: "a@example.com", name: null, avatarUrl: null, plan: "free", role: "admin" };
const selected: Record<string, unknown>[] = [];
vi.mock("@/lib/db", () => ({
  db: {
    select: (cols: Record<string, unknown>) => {
      selected.push(cols);
      const p = Promise.resolve([row]) as Promise<unknown> & Record<string, unknown>;
      for (const m of ["from", "where", "limit"]) p[m] = () => p;
      return p;
    },
  },
}));

import { GET } from "./route";

describe("GET /api/me", () => {
  it("selects the role column and returns it", async () => {
    const res = await GET(new Request("http://localhost/api/me") as never, undefined as never);
    const body = await res.json();
    expect(body.user.role).toBe("admin");
    // The projection is explicit, so asserting the column is asked for keeps
    // the answer from silently becoming undefined if the select is edited.
    expect(Object.keys(selected[0])).toContain("role");
  });

  it.each([true, false])("says whether teams are open to the caller: %s", async (open) => {
    seesTeams.mockResolvedValueOnce(open);
    const res = await GET(new Request("http://localhost/api/me") as never, undefined as never);
    expect((await res.json()).user.seesTeams).toBe(open);
    expect(seesTeams.mock.lastCall![1]).toBe("user-1");
  });

  it("still answers who the caller is when the teams cannot be read", async () => {
    seesTeams.mockRejectedValueOnce(new Error("db down"));
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await GET(new Request("http://localhost/api/me") as never, undefined as never);
    expect((await res.json()).user).toMatchObject({ id: "user-1", seesTeams: false });
    logged.mockRestore();
  });
});
