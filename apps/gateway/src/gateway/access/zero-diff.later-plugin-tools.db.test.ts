/**
 * The zero-diff command and a plugin tool served to staff only that was
 * added after the access view shipped, on a real Postgres.
 *
 * The rules before the access view restrict no plugin tool to staff. A name
 * on `STAFF_PLUGIN_TOOLS_ADDED_LATER` (`staff-plugin-tools-added-later.ts`)
 * is read by them as staff only. Each case sets how today's restricted
 * plugin tool table declares the tool, whether its name is on the list, and
 * whether the registry holds its row:
 *
 * - restricted to staff and on the list, with no registry row: the state of
 *   the first deploy. Nothing is compared for the tool, and the run passes;
 * - the same with the row: staff are listed it on both sides, everyone else
 *   on neither, and the run passes;
 * - not restricted and not on the list, with the row: the released state.
 *   Everyone is listed it on both sides, and the run passes;
 * - restricted to staff and NOT on the list: every user who is not staff
 *   differs, and the run FAILs. The list is the only thing that makes a
 *   restriction expected;
 * - on the list and NOT restricted to staff alone: the before rules do not
 *   load, so there is no run and no verdict. A name cannot stay on the list
 *   for a tool anyone else is served;
 * - on the list and a tool the captured answers hold, whatever the table
 *   says: the before rules do not load either. With the name on the list the
 *   two sides would agree on a tool taken from every user who is not staff.
 *
 * The public reads of the tools table are held here too, against the same
 * rows: the count and a plugin's public list leave the tool out while the
 * table restricts it, and take it in when its line is gone.
 *
 * The before rules are built when their module loads, so each case loads the
 * command afresh with its own table and its own list.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { tools, users, type Database } from "@datatorag-mcp/db";
import { getTestDb, insertTestUser, isDockerAvailable, stopTestDb } from "../../test-utils/db";
import { seedConnection } from "../../test-utils/seed-connection";
import { seedRegistry } from "../../test-utils/seed-registry";
import type { VisibilityDecl } from "./visibility";

vi.mock("../../lib/posthog-server", () => ({ getPosthog: () => null, shutdownPosthog: vi.fn() }));
vi.mock("../../lib/slack", () => ({ sendSlack: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../lib/brevo", () => ({ isInternalEmail: () => false }));

const TOOL = "gws-mcp__drive_delete_trashed_file";
/** A tool the captured answers hold: one users had before the access view. */
const CAPTURED_TOOL = "gws-mcp__drive_trash_file";

/** The world of one case: the tool it is about (null for `TOOL`), how
 * today's table declares that tool (null for no line), and whether the list
 * names it. Every other line of the table and the list is the real one. All
 * are read when asked for, not when the stand-in is made: a stand-in is made
 * once for the file, and a module reset does not make it again. */
const world = vi.hoisted(() => ({
  tool: null as string | null,
  declared: null as { visibility?: "restricted"; entitledTo?: readonly ("staff" | "env_allowlist")[] } | null,
  listed: false,
}));
const subject = () => world.tool ?? TOOL;
vi.mock("./restricted-tools", async (orig) => {
  const real = await orig<typeof import("./restricted-tools")>();
  const table = () => {
    const entries = [...real.RESTRICTED_PLUGIN_TOOLS].filter(([name]) => name !== subject());
    return new Map<string, VisibilityDecl>(world.declared ? [...entries, [subject(), world.declared]] : entries);
  };
  return {
    ...real,
    get RESTRICTED_PLUGIN_TOOLS() {
      return table();
    },
    get RESTRICTED_PLUGIN_TOOL_NAMES() {
      return [...table().keys()];
    },
    pluginToolVisibility: (name: string): VisibilityDecl => table().get(name) ?? {},
  };
});
vi.mock("./staff-plugin-tools-added-later", async (orig) => {
  const real = await orig<typeof import("./staff-plugin-tools-added-later")>();
  return {
    ...real,
    get STAFF_PLUGIN_TOOLS_ADDED_LATER() {
      return [...real.STAFF_PLUGIN_TOOLS_ADDED_LATER.filter((name) => name !== subject()), ...(world.listed ? [subject()] : [])];
    },
  };
});

const FOR_STAFF = { visibility: "restricted", entitledTo: ["staff"] } as const;
const FOR_THE_ALLOWLIST = { visibility: "restricted", entitledTo: ["env_allowlist"] } as const;
const FOR_STAFF_AND_THE_ALLOWLIST = { visibility: "restricted", entitledTo: ["staff", "env_allowlist"] } as const;
const FOR_NO_ONE = { visibility: "restricted", entitledTo: [] } as const;
const FOR_EVERYONE = null;

/** The command, the before rules, and the public reads, loaded with this
 * case's world: the reset makes the before rules build again, from this
 * table and this list. */
async function load(declared: typeof world.declared, listed: boolean, tool: string = TOOL) {
  world.tool = tool;
  world.declared = declared;
  world.listed = listed;
  vi.resetModules();
  const { zeroDiffCommand, listedForUser } = await import("./zero-diff");
  const { publicToolCount, publicServerTools } = await import("../../lib/public-tools");
  return { zeroDiffCommand, listedForUser, publicToolCount, publicServerTools };
}

describe.skipIf(!isDockerAvailable())("a plugin tool for staff only added after the access view shipped", { timeout: 120_000 }, () => {
  let db: Database;
  let plain: string;
  let other: string;
  let staff: string;
  let serverId: string;
  const savedList = process.env.GWS_RUN_ALLOWED_ACCOUNTS;

  beforeAll(async () => {
    delete process.env.GWS_RUN_ALLOWED_ACCOUNTS;
    db = await getTestDb();
    serverId = (await seedRegistry(db)).get("gws-mcp")!;
    plain = await insertTestUser(db);
    await seedConnection(db, { userId: plain, service: "google-workspace", email: `g-${plain}@example.test` });
    other = await insertTestUser(db);
    staff = await insertTestUser(db);
    await db.update(users).set({ role: "admin" }).where(eq(users.id, staff));
    await seedConnection(db, { userId: staff, service: "google-workspace", email: `g-${staff}@example.test` });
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
  const PASS = { code: 0, verdict: "access zero-diff: PASS", checked: "3", differing: "0", beforeOnly: "0", nowOnly: "0", offered: "0", gate: "0" };

  /** Takes the tool's registry row out for one case and puts it back. */
  async function withoutTheRow(fn: () => Promise<void>) {
    const [row] = await db.select().from(tools).where(eq(tools.namespacedName, TOOL));
    await db.delete(tools).where(eq(tools.namespacedName, TOOL));
    try {
      await fn();
    } finally {
      await db.insert(tools).values(row);
    }
  }
  const hasRow = async () => (await db.select({ id: tools.id }).from(tools).where(eq(tools.namespacedName, TOOL))).length === 1;
  const publicNames = async (publicServerTools: Awaited<ReturnType<typeof load>>["publicServerTools"]) =>
    (await publicServerTools(db, serverId)).map((t) => t.namespacedName);

  describe("the three states of a release", () => {
    it("passes before the row exists: the table restricts the tool, the list names it, and the registry has no row for it", async () => {
      await withoutTheRow(async () => {
        expect(await hasRow()).toBe(false);
        const { zeroDiffCommand, listedForUser } = await load(FOR_STAFF, true);
        expect(await run(zeroDiffCommand)).toEqual(PASS);
        for (const userId of [plain, other, staff]) {
          const listed = await listedForUser(db, userId);
          expect(listed.before).not.toContain(TOOL);
          expect(listed.now).not.toContain(TOOL);
        }
      });
    });

    it("passes with the row present and both lines in: staff only on both sides", async () => {
      expect(await hasRow()).toBe(true);
      const { zeroDiffCommand, listedForUser } = await load(FOR_STAFF, true);
      expect(await run(zeroDiffCommand)).toEqual(PASS);
      // Staff are listed it on both sides, a user who is not staff on neither.
      const forStaff = await listedForUser(db, staff);
      expect(forStaff.before).toContain(TOOL);
      expect(forStaff.now).toContain(TOOL);
      for (const userId of [plain, other]) {
        const listed = await listedForUser(db, userId);
        expect(listed.before).not.toContain(TOOL);
        expect(listed.now).not.toContain(TOOL);
      }
    });

    it("passes after the release: both lines removed, the row present, and everyone who holds the service is listed it", async () => {
      const { zeroDiffCommand, listedForUser } = await load(FOR_EVERYONE, false);
      expect(await run(zeroDiffCommand)).toEqual(PASS);
      for (const userId of [plain, staff]) {
        const listed = await listedForUser(db, userId);
        expect(listed.before).toContain(TOOL);
        expect(listed.now).toContain(TOOL);
      }
    });
  });

  describe("a restriction the list does not name", () => {
    it("FAILs for every user who is not staff: restricted to staff in the table, with the row, and not on the list", async () => {
      const { zeroDiffCommand, listedForUser } = await load(FOR_STAFF, false);
      expect(await run(zeroDiffCommand)).toEqual({
        code: 1,
        verdict: "access zero-diff: FAIL",
        checked: "3",
        // The two users who are not staff: a call to it passed the gate
        // before and does not now. The one of them who holds the service was
        // also listed it before and is not now.
        differing: "2",
        beforeOnly: "1",
        nowOnly: "0",
        offered: "0",
        gate: "2",
      });
      const listed = await listedForUser(db, plain);
      expect(listed.before.filter((n) => !listed.now.includes(n))).toEqual([TOOL]);
      expect(listed.now.filter((n) => !listed.before.includes(n))).toEqual([]);
      const forStaff = await listedForUser(db, staff);
      expect(forStaff.now).toEqual(forStaff.before);
    });

    it("FAILs the same way for a tool restricted to another entitlement and not on the list", async () => {
      const { zeroDiffCommand } = await load(FOR_THE_ALLOWLIST, false);
      const result = await run(zeroDiffCommand);
      expect(result.code).toBe(1);
      expect(result.verdict).toBe("access zero-diff: FAIL");
      // No account is on the allowlist here, so the staff user lost it too.
      expect(result.differing).toBe("3");
    });

    it("is not seen while the registry has no row for the tool: there is nothing to compare", async () => {
      // The edge of the comparison, marked: a restricted tool that is not
      // named is reported once its row exists, and by the suite before that
      // (`staff-plugin-tools-added-later.test.ts` holds the table and the
      // list to each other).
      await withoutTheRow(async () => {
        const { zeroDiffCommand } = await load(FOR_STAFF, false);
        expect(await run(zeroDiffCommand)).toEqual(PASS);
      });
    });
  });

  describe("a name on the list for a tool that is not restricted to staff alone", () => {
    it.each([
      ["has no line in the table: half of a release, the table's line removed and the name kept", FOR_EVERYONE],
      ["is restricted to another entitlement", FOR_THE_ALLOWLIST],
      ["is restricted to staff and to another entitlement", FOR_STAFF_AND_THE_ALLOWLIST],
      ["is restricted to no one", FOR_NO_ONE],
    ])("does not load when the tool %s, so the command gives no verdict", async (_label, declared) => {
      await expect(load(declared, true)).rejects.toMatchObject({ name: "LaterStaffPluginToolNotRestricted" });
    });

    it("does not load with no row either: the half release cannot pass the first deploy's check", async () => {
      await withoutTheRow(async () => {
        await expect(load(FOR_EVERYONE, true)).rejects.toMatchObject({ name: "LaterStaffPluginToolNotRestricted" });
      });
    });

    it("is named by its class alone, which is all the command's entry prints of a failed load", async () => {
      world.tool = TOOL;
      world.declared = FOR_EVERYONE;
      world.listed = true;
      vi.resetModules();
      const { errorClass } = await import("./error-class");
      const failure = await import("./zero-diff").then(
        () => null,
        (e: unknown) => e
      );
      expect(failure).not.toBeNull();
      // What `zero-diff-cli.ts` prints for a failed load of the command.
      expect(`access zero-diff: failed (${errorClass(failure)})`).toBe("access zero-diff: failed (LaterStaffPluginToolNotRestricted)");
    });
  });

  describe("a name on the list for a tool the captured answers hold", () => {
    it("is about a tool the captured file holds, which the tool of the other cases is not", () => {
      const file = readFileSync(join(__dirname, "fixtures", "parity-captured.json"), "utf8");
      expect(file).toContain(`"${CAPTURED_TOOL}"`);
      expect(file).not.toContain(`"${TOOL}"`);
    });

    it.each([
      ["restricts the tool to staff alone, as the list would have it", FOR_STAFF],
      ["has no line for the tool", FOR_EVERYONE],
      ["restricts the tool to another entitlement", FOR_THE_ALLOWLIST],
    ])("does not load when the table %s, so the command gives no verdict", async (_label, declared) => {
      await expect(load(declared, true, CAPTURED_TOOL)).rejects.toMatchObject({ name: "LaterStaffPluginToolCaptured" });
    });

    it("FAILs with the same table line and the name off the list: what the name would have kept from the run", async () => {
      const { zeroDiffCommand, listedForUser } = await load(FOR_STAFF, false, CAPTURED_TOOL);
      const result = await run(zeroDiffCommand);
      expect(result.code).toBe(1);
      expect(result.verdict).toBe("access zero-diff: FAIL");
      // The two users who are not staff lost a tool they had.
      expect(result.differing).toBe("2");
      const listed = await listedForUser(db, plain);
      expect(listed.before.filter((n) => !listed.now.includes(n))).toEqual([CAPTURED_TOOL]);
    });

    it("is named by its class alone, which is all the command's entry prints of a failed load", async () => {
      world.tool = CAPTURED_TOOL;
      world.declared = FOR_STAFF;
      world.listed = true;
      vi.resetModules();
      const { errorClass } = await import("./error-class");
      const failure = await import("./zero-diff").then(
        () => null,
        (e: unknown) => e
      );
      expect(failure).not.toBeNull();
      // What `zero-diff-cli.ts` prints for a failed load of the command.
      expect(`access zero-diff: failed (${errorClass(failure)})`).toBe("access zero-diff: failed (LaterStaffPluginToolCaptured)");
    });
  });

  describe("the public reads of the tools table", () => {
    it("leave the tool out of the count and out of the plugin's public list while the table restricts it", async () => {
      // Each world is read while it stands: the table is asked at the read.
      const restricted = await load(FOR_STAFF, true);
      const before = await restricted.publicToolCount(db);
      const listedWhileRestricted = await publicNames(restricted.publicServerTools);
      const released = await load(FOR_EVERYONE, false);
      const after = await released.publicToolCount(db);
      const listedOnceReleased = await publicNames(released.publicServerTools);
      // One tool, and only that one, enters the count with the release.
      expect(after).toBe(before + 1);
      expect(listedWhileRestricted).not.toContain(TOOL);
      expect(listedOnceReleased.filter((name) => !listedWhileRestricted.includes(name))).toEqual([TOOL]);
      // The raw call stays out of both: its own line is still in the table.
      expect(listedOnceReleased).not.toContain("gws-mcp__gws_run");
    });

    it("count the same with the row and without it while the table restricts the tool", async () => {
      const { publicToolCount } = await load(FOR_STAFF, true);
      const withRow = await publicToolCount(db);
      await withoutTheRow(async () => {
        expect(await publicToolCount(db)).toBe(withRow);
      });
    });

    it("follow the table alone: taking the name off the list makes nothing public", async () => {
      const both = await load(FOR_STAFF, true);
      const withBoth = await both.publicToolCount(db);
      const listOnlyRemoved = await load(FOR_STAFF, false);
      expect(await listOnlyRemoved.publicToolCount(db)).toBe(withBoth);
      expect(await publicNames(listOnlyRemoved.publicServerTools)).not.toContain(TOOL);
    });
  });
});
