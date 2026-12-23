/**
 * The zero-diff command and a built-in for staff only that was added after
 * the access view shipped, on a real Postgres.
 *
 * The rules before the access view know a built-in as staff only by its
 * name. A name on `STAFF_BUILTINS_ADDED_LATER`
 * (`before-access-view-later-builtins.ts`) is read by them as staff only, the
 * one documented exception to their registries being written out by hand.
 *
 * Each case serves one more built-in, planted here, and says whether its
 * name is on the list:
 *
 * - restricted to staff today and not on the list: every user who is not
 *   staff differs (the before rules list it for everyone), and the run FAILs;
 * - the same built-in, on the list: no one differs, and the run passes;
 * - on the list, and served today to a user who is not staff: that user
 *   gained a staff tool, and the run FAILs, so the list hides no such gain;
 * - on the list, and served today to no one: the staff user lost it, and the
 *   run FAILs.
 *
 * One case is no difference with or without the list, and is here to mark
 * the edge: a built-in served to everyone and not on the list is listed on
 * both sides.
 *
 * And the change the staff list is not there to cover: a built-in that was for everyone
 * when the access view shipped, restricted to staff today. Off the list the
 * run FAILs for every user who is not staff. On the list the before
 * registries do not load, so there is no run and no verdict.
 *
 * The before registries are built when their module loads, so each case
 * loads the command afresh with its own served built-ins and its own list.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { mcpServers, tools, users, type Database } from "@datatorag-mcp/db";
import { getTestDb, insertTestUser, isDockerAvailable, stopTestDb } from "../../test-utils/db";
import { seedConnection } from "../../test-utils/seed-connection";
import type { VisibilityDecl } from "./visibility";

vi.mock("../../lib/posthog-server", () => ({ getPosthog: () => null, shutdownPosthog: vi.fn() }));
vi.mock("../../lib/slack", () => ({ sendSlack: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../lib/brevo", () => ({ isInternalEmail: () => false }));

const PLANTED = "planted_later_builtin";

/** The world of one case: what today's code serves beyond its own
 * built-ins, and what the list names beyond its own names. Both are read
 * when asked for, not when the stand-in is made: a stand-in is made once for
 * the file, and a module reset does not make it again. */
const world = vi.hoisted(() => ({
  served: [] as unknown[],
  listed: [] as string[],
  /** Built-ins of today's own that this case declares restricted to staff. */
  restricted: [] as string[],
}));
vi.mock("../mcp-server", async (orig) => {
  const real = await orig<typeof import("../mcp-server")>();
  return {
    ...real,
    get BUILT_IN_TOOLS() {
      const own = real.BUILT_IN_TOOLS.map((t) =>
        world.restricted.includes(t.definition.name) ? { ...t, visibility: "restricted" as const, entitledTo: ["staff" as const] } : t
      );
      return [...own, ...(world.served as typeof real.BUILT_IN_TOOLS)];
    },
  };
});
vi.mock("./before-access-view-later-builtins", async (orig) => {
  const real = await orig<typeof import("./before-access-view-later-builtins")>();
  return {
    ...real,
    get STAFF_BUILTINS_ADDED_LATER() {
      return [...real.STAFF_BUILTINS_ADDED_LATER, ...world.listed];
    },
  };
});

/** The planted built-in as today's code declares it. */
const planted = (decl: VisibilityDecl) => ({
  definition: { name: PLANTED, description: "A built-in planted by this test.", inputSchema: { type: "object", properties: {} } },
  approval: "read" as const,
  ...decl,
  handler: async () => ({ content: [{ type: "text" as const, text: "planted" }] }),
});
const FOR_STAFF: VisibilityDecl = { visibility: "restricted", entitledTo: ["staff"] };
const FOR_EVERYONE: VisibilityDecl = {};
const FOR_NO_ONE: VisibilityDecl = { visibility: "restricted", entitledTo: [] };

/** The command and the before registries, loaded with this case's world:
 * the reset makes the before registries build again, from this list. */
async function load(served: VisibilityDecl | null, listed: boolean | string, restricted: string[] = []) {
  world.served = served ? [planted(served)] : [];
  world.listed = listed === true ? [PLANTED] : listed === false ? [] : [listed];
  world.restricted = restricted;
  vi.resetModules();
  const { zeroDiffCommand, listedForUser } = await import("./zero-diff");
  const { BUILT_IN_TOOLS: beforeBuiltins } = await import("./before-access-view-shapes");
  return { zeroDiffCommand, listedForUser, beforeBuiltins };
}

const { REGISTRY_CLASSIFICATION } = await import("../playground/registry-snapshot");
const { CONNECTOR_REGISTRY } = await import("../connectors/registry");
const { NAMESPACE_SEPARATOR } = await import("../plugin-manager");

async function seedRegistry(db: Database) {
  const slugs = new Set<string>(REGISTRY_CLASSIFICATION.map(([name]) => name.slice(0, name.indexOf(NAMESPACE_SEPARATOR))));
  for (const c of CONNECTOR_REGISTRY) slugs.add(c.pluginSlug);
  const ids = new Map<string, string>();
  let port = 45000;
  for (const slug of slugs) {
    const [row] = await db.insert(mcpServers).values({ slug, name: slug, containerPort: port++, status: "active" }).returning({ id: mcpServers.id });
    ids.set(slug, row.id);
  }
  await db.insert(tools).values(
    REGISTRY_CLASSIFICATION.map(([namespacedName]) => {
      const slug = namespacedName.slice(0, namespacedName.indexOf(NAMESPACE_SEPARATOR));
      return { mcpServerId: ids.get(slug)!, name: namespacedName.slice(slug.length + NAMESPACE_SEPARATOR.length), namespacedName };
    })
  );
}

describe.skipIf(!isDockerAvailable())("a built-in for staff only added after the access view shipped", { timeout: 120_000 }, () => {
  let db: Database;
  let plain: string;
  let other: string;
  let staff: string;
  const savedList = process.env.GWS_RUN_ALLOWED_ACCOUNTS;

  beforeAll(async () => {
    delete process.env.GWS_RUN_ALLOWED_ACCOUNTS;
    db = await getTestDb();
    await seedRegistry(db);
    plain = await insertTestUser(db);
    await seedConnection(db, { userId: plain, service: "google-workspace", email: `g-${plain}@example.test` });
    other = await insertTestUser(db);
    staff = await insertTestUser(db);
    await db.update(users).set({ role: "admin" }).where(eq(users.id, staff));
  }, 120_000);

  afterAll(async () => {
    if (savedList === undefined) delete process.env.GWS_RUN_ALLOWED_ACCOUNTS;
    else process.env.GWS_RUN_ALLOWED_ACCOUNTS = savedList;
    await stopTestDb();
  });

  /** Runs the command as loaded for one case. */
  async function run(zeroDiffCommand: Awaited<ReturnType<typeof load>>["zeroDiffCommand"]) {
    const lines: string[] = [];
    const code = await zeroDiffCommand(db, [], { log: (l) => lines.push(l), error: (l) => lines.push(l) });
    const value = (prefix: string) => lines.find((l) => l.startsWith(`access zero-diff: ${prefix} `))?.slice(`access zero-diff: ${prefix} `.length);
    return {
      code,
      verdict: lines.at(-1),
      checked: value("users checked"),
      differing: value("users differing"),
      beforeOnly: value("unexpected listed_before_only"),
      nowOnly: value("unexpected listed_now_only"),
      offered: value("unexpected offered_services"),
      gate: value("unexpected gate_outcome"),
    };
  }

  const NO_DIFFERENCE = { differing: "0", beforeOnly: "0", nowOnly: "0", offered: "0", gate: "0" };

  it("passes with nothing planted, and the list names nothing of its own", async () => {
    const { zeroDiffCommand, beforeBuiltins } = await load(null, false);
    expect(beforeBuiltins.some((t) => t.definition.name === PLANTED)).toBe(false);
    expect(await run(zeroDiffCommand)).toEqual({ code: 0, verdict: "access zero-diff: PASS", checked: "3", ...NO_DIFFERENCE });
  });

  it("FAILs for every user who is not staff while the new built-in is not on the list", async () => {
    const { zeroDiffCommand, listedForUser, beforeBuiltins } = await load(FOR_STAFF, false);
    // Not on the list: the before rules know no audience for it.
    expect(beforeBuiltins.find((t) => t.definition.name === PLANTED)?.audience).toBeUndefined();
    expect(await run(zeroDiffCommand)).toEqual({
      code: 1,
      verdict: "access zero-diff: FAIL",
      checked: "3",
      // The two users who are not staff: listed it before and not now, and
      // a call to it ran before and does not now.
      differing: "2",
      beforeOnly: "2",
      nowOnly: "0",
      offered: "0",
      gate: "2",
    });
    const listed = await listedForUser(db, plain);
    expect(listed.before.filter((n) => !listed.now.includes(n))).toEqual([PLANTED]);
    expect(listed.now.filter((n) => !listed.before.includes(n))).toEqual([]);
  });

  it("passes with the same built-in on the list: staff only on the before side too", async () => {
    const { zeroDiffCommand, listedForUser, beforeBuiltins } = await load(FOR_STAFF, true);
    expect(beforeBuiltins.find((t) => t.definition.name === PLANTED)?.audience).toBe("admin");
    expect(await run(zeroDiffCommand)).toEqual({ code: 0, verdict: "access zero-diff: PASS", checked: "3", ...NO_DIFFERENCE });
    // Staff are listed it on both sides, a user who is not staff on neither.
    const forStaff = await listedForUser(db, staff);
    expect(forStaff.before).toContain(PLANTED);
    expect(forStaff.now).toContain(PLANTED);
    for (const userId of [plain, other]) {
      const listed = await listedForUser(db, userId);
      expect(listed.before).not.toContain(PLANTED);
      expect(listed.now).not.toContain(PLANTED);
    }
  });

  it("FAILs when a user who is not staff is served a built-in on the list", async () => {
    const { zeroDiffCommand, listedForUser } = await load(FOR_EVERYONE, true);
    expect(await run(zeroDiffCommand)).toEqual({
      code: 1,
      verdict: "access zero-diff: FAIL",
      checked: "3",
      // The two users who are not staff: listed it now and not before, and
      // a call to it runs now and did not before. Staff: nothing.
      differing: "2",
      beforeOnly: "0",
      nowOnly: "2",
      offered: "0",
      gate: "2",
    });
    const listed = await listedForUser(db, plain);
    expect(listed.now.filter((n) => !listed.before.includes(n))).toEqual([PLANTED]);
    expect(listed.before.filter((n) => !listed.now.includes(n))).toEqual([]);
    const forStaff = await listedForUser(db, staff);
    expect(forStaff.now).toEqual(forStaff.before);
  });

  it("passes a built-in served to everyone that is not on the list, as it always has", async () => {
    // Not this list's doing: the before registries are today's entries, so a
    // built-in for everyone is listed on both sides. What reports a new
    // built-in for everyone is the captured answers
    // (`parity-captured.test.ts`), not this command.
    const { zeroDiffCommand, listedForUser } = await load(FOR_EVERYONE, false);
    expect(await run(zeroDiffCommand)).toEqual({ code: 0, verdict: "access zero-diff: PASS", checked: "3", ...NO_DIFFERENCE });
    const listed = await listedForUser(db, plain);
    expect(listed.before).toContain(PLANTED);
    expect(listed.now).toContain(PLANTED);
  });

  it("FAILs when a built-in that was for everyone is restricted to staff today", async () => {
    const { zeroDiffCommand, listedForUser } = await load(null, false, ["echo"]);
    expect(await run(zeroDiffCommand)).toEqual({
      code: 1,
      verdict: "access zero-diff: FAIL",
      checked: "3",
      differing: "2",
      beforeOnly: "2",
      nowOnly: "0",
      offered: "0",
      gate: "2",
    });
    const listed = await listedForUser(db, plain);
    expect(listed.before.filter((n) => !listed.now.includes(n))).toEqual(["echo"]);
  });

  it("does not load with that built-in named on the staff list to cover the change", async () => {
    await expect(load(null, "echo", ["echo"])).rejects.toMatchObject({ name: "PublicBuiltinNamedStaffOnly" });
  });

  it("FAILs when a staff user is not served a built-in on the list", async () => {
    const { zeroDiffCommand, listedForUser } = await load(FOR_NO_ONE, true);
    expect(await run(zeroDiffCommand)).toEqual({
      code: 1,
      verdict: "access zero-diff: FAIL",
      checked: "3",
      differing: "1",
      beforeOnly: "1",
      nowOnly: "0",
      offered: "0",
      gate: "1",
    });
    const forStaff = await listedForUser(db, staff);
    expect(forStaff.before.filter((n) => !forStaff.now.includes(n))).toEqual([PLANTED]);
  });
});
