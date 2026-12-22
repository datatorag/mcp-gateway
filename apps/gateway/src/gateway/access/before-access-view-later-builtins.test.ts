/**
 * The lists of built-ins the rules before the access view read by name, and
 * what stops them from covering a change at plain `/mcp`.
 *
 * - A built-in on a public list (`MAIN_PUBLIC_BUILTINS`, the eleven of the
 *   code before the access view, or `PUBLIC_BUILTINS_ADDED_LATER`) named as
 *   staff only: the before rules would agree with a change that took it from
 *   every user who is not staff.
 * - A built-in on a public list that is no longer served at plain `/mcp`
 *   (removed, kept off the MCP surface, or, for the eleven, gated by an
 *   availability check): it would be listed on neither side.
 *
 * In each case the shapes module does not load, and the command, run here
 * from its own entry, stops with its failed line and exit 2: no verdict, so
 * not PASS. None of this reads the captured answers.
 *
 * And every built-in served to everyone at plain `/mcp` today is on one of
 * the two public lists, which is what makes a new one get its line.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../lib/posthog-server", () => ({ getPosthog: () => null, shutdownPosthog: vi.fn() }));
vi.mock("../../lib/slack", () => ({ sendSlack: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../lib/brevo", () => ({ isInternalEmail: () => false }));

/** What one test puts on the later list beyond its own names, read when the
 * list is asked for. */
const world = vi.hoisted(() => ({
  /** Added to the staff list. */
  listed: [] as string[],
  /** Added to the later public list. */
  publicLater: [] as string[],
  /** What today's registry is made to hold: by default, itself. */
  registry: ((entries: unknown[]) => entries) as (entries: unknown[]) => unknown[],
  databasesOpened: 0,
  written: [] as [number, string][],
}));
vi.mock("./before-access-view-later-builtins", async (orig) => {
  const real = await orig<typeof import("./before-access-view-later-builtins")>();
  return {
    ...real,
    get STAFF_BUILTINS_ADDED_LATER() {
      return [...real.STAFF_BUILTINS_ADDED_LATER, ...world.listed];
    },
    get PUBLIC_BUILTINS_ADDED_LATER() {
      return [...real.PUBLIC_BUILTINS_ADDED_LATER, ...world.publicLater];
    },
  };
});
vi.mock("../mcp-server", async (orig) => {
  const real = await orig<typeof import("../mcp-server")>();
  return {
    ...real,
    get BUILT_IN_TOOLS() {
      return world.registry([...real.BUILT_IN_TOOLS]) as typeof real.BUILT_IN_TOOLS;
    },
  };
});
// The command's entry opens its database after it has loaded the command:
// counted, and never opened, here.
vi.mock("@datatorag-mcp/db", async (orig) => ({
  ...(await orig<typeof import("@datatorag-mcp/db")>()),
  createDb: () => {
    world.databasesOpened += 1;
    throw new Error("no database in this test");
  },
}));
// The entry writes its lines with `writeSync`: kept, not printed.
vi.mock("node:fs", async (orig) => {
  const real = await orig<typeof import("node:fs")>();
  return {
    ...real,
    writeSync: (fd: number, text: string) => {
      world.written.push([fd, text]);
      return text.length;
    },
  };
});

/** The eleven built-ins with no `audience` in the code before the access
 * view. Written out a second time on purpose: that list is not to change,
 * and a change to it has to be made in two places, in view. */
const PUBLIC_THEN = [
  "skills_search",
  "skills_get",
  "skills_create",
  "skills_update",
  "skills_fork",
  "skills_delete",
  "connect",
  "list_connected_accounts",
  "file_download_link",
  "file_upload_link",
  "echo",
];

/** The process-level events the entry listens to, and who listens now. */
const ENTRY_EVENTS = ["uncaughtException", "unhandledRejection"] as const;
type Listener = (...args: unknown[]) => void;
const listenersOf = (event: (typeof ENTRY_EVENTS)[number]): Listener[] =>
  (event === "uncaughtException" ? process.listeners("uncaughtException") : process.listeners("unhandledRejection")) as Listener[];

/** Runs the command's own entry in this process, with `process.exit`
 * recorded instead of obeyed, and answers what it wrote and how it ended. */
async function runEntry() {
  const savedUrl = process.env.DATABASE_URL;
  // A URL, and no server: nothing here may reach a database.
  process.env.DATABASE_URL = ["postgres", "://", "127.0.0.1:1", "/zd"].join("");
  const before = new Set(ENTRY_EVENTS.flatMap(listenersOf));
  const exits: (number | undefined)[] = [];
  const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    exits.push(code);
  }) as never);
  world.written = [];
  world.databasesOpened = 0;
  try {
    vi.resetModules();
    await import("./zero-diff-cli");
    await vi.waitFor(() => expect(exits.length).toBeGreaterThan(0), { timeout: 60_000 });
    return { exits, written: world.written, databasesOpened: world.databasesOpened };
  } finally {
    exit.mockRestore();
    // The entry's process-level handlers are this run's only.
    for (const event of ENTRY_EVENTS) {
      for (const listener of listenersOf(event)) if (!before.has(listener)) process.removeListener(event, listener);
    }
    if (savedUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = savedUrl;
  }
}

type Entry = { definition: { name: string }; surfaces?: string[]; available?: () => boolean; visibility?: string };

/** Today's registry with one built-in changed, or removed (`null`). */
const changing = (name: string, change: Partial<Entry> | null) => (entries: unknown[]) =>
  (entries as Entry[]).flatMap((t) => (t.definition.name !== name ? [t] : change === null ? [] : [{ ...t, ...change }]));

/** Today's registry with one more built-in. */
const adding = (entry: Entry) => (entries: unknown[]) => [...entries, { approval: "read", handler: async () => ({ content: [] }), ...entry }];

/** The built-ins served to everyone at plain `/mcp`: not restricted, and
 * not kept off the MCP surface. Whether one is switched on by configuration
 * is not asked: a gated one is still one that everyone is served. */
const servedToEveryone = (entries: readonly Entry[]) =>
  entries.filter((t) => t.visibility !== "restricted" && (!t.surfaces || t.surfaces.includes("mcp"))).map((t) => t.definition.name);

/** What the command prints and how it exits when the shapes module refuses
 * to load for `error`. */
async function expectCommandStopsWith(error: string) {
  await expect(import("./before-access-view-shapes")).rejects.toMatchObject({ name: error });
  await expect(import("./zero-diff")).rejects.toMatchObject({ name: error });
  const { exits, written, databasesOpened } = await runEntry();
  // One line, on the error stream, naming only the error's class; nothing
  // on the output stream, so no verdict line, and no database opened.
  expect(written).toEqual([[2, `access zero-diff: failed (${error})\n`]]);
  expect(exits).toEqual([2]);
  expect(databasesOpened).toBe(0);
}

describe("the built-ins the before rules read by name", { timeout: 120_000 }, () => {
  afterEach(() => {
    world.listed = [];
    world.publicLater = [];
    world.registry = (entries) => entries;
    vi.resetModules();
  });

  /** Loads the shapes module afresh with this test's lists and registry. */
  const reload = () => {
    vi.resetModules();
  };

  it("holds the built-ins that were for everyone exactly as written out", async () => {
    const { MAIN_PUBLIC_BUILTINS } = await import("./before-access-view-shapes");
    expect(MAIN_PUBLIC_BUILTINS).toEqual(PUBLIC_THEN);
  });

  it("names each built-in once, on one list", async () => {
    const { STAFF_BUILTINS_ADDED_LATER, PUBLIC_BUILTINS_ADDED_LATER } = await import("./before-access-view-later-builtins");
    const all = [...PUBLIC_THEN, ...PUBLIC_BUILTINS_ADDED_LATER, ...STAFF_BUILTINS_ADDED_LATER];
    expect(all.filter((name, i) => all.indexOf(name) !== i)).toEqual([]);
  });

  /** Of `entries`, the built-ins served to everyone at plain `/mcp` that
   * are on neither public list. */
  const unlisted = async (entries: readonly Entry[]) => {
    const { PUBLIC_BUILTINS_ADDED_LATER } = await import("./before-access-view-later-builtins");
    const listed = [...PUBLIC_THEN, ...PUBLIC_BUILTINS_ADDED_LATER];
    return servedToEveryone(entries).filter((name) => !listed.includes(name));
  };

  it("has every built-in served to everyone at plain /mcp today on one of the two public lists", async () => {
    // Today's registry, and nothing else, in this test's one assertion: when
    // a new built-in for everyone has no line, this message is what fails.
    const { BUILT_IN_TOOLS } = await import("../mcp-server");
    const missing = await unlisted(BUILT_IN_TOOLS);
    expect(
      missing,
      `Served to everyone at plain /mcp and on neither public list: ${missing.join(", ")}. ` +
        "Add each name to PUBLIC_BUILTINS_ADDED_LATER in src/gateway/access/before-access-view-later-builtins.ts, in the change that adds the built-in. " +
        "Do not add it to STAFF_BUILTINS_ADDED_LATER (that list is for built-ins restricted to staff from the start), " +
        "and do not edit MAIN_PUBLIC_BUILTINS (the built-ins of the code before the access view)."
    ).toEqual([]);
  });

  it("finds a built-in for everyone that is on neither list, and passes over what is not for everyone at plain /mcp", async () => {
    // Made-up entries only, so this says nothing about today's registry.
    expect(
      await unlisted([
        { definition: { name: "echo" } },
        { definition: { name: "a_new_public_built_in" } },
        { definition: { name: "a_new_gated_public_built_in" }, available: () => false },
        { definition: { name: "for_staff" }, visibility: "restricted" },
        { definition: { name: "agent_only" }, surfaces: ["agent"] },
      ])
    ).toEqual(["a_new_public_built_in", "a_new_gated_public_built_in"]);
  });

  it("loads, and the command gets as far as its database, with the lists as they are", async () => {
    await expect(import("./before-access-view-shapes")).resolves.toBeDefined();
    const { exits, written, databasesOpened } = await runEntry();
    expect(databasesOpened).toBe(1);
    // This test's database stand-in refusing, in the entry's own words.
    expect(written).toEqual([[2, "access zero-diff: failed (Error)\n"]]);
    expect(exits).toEqual([2]);
  });

  it.each(PUBLIC_THEN)("does not load with %s on the staff list, and the command stops with exit 2 and no verdict", async (name) => {
    world.listed = [name];
    reload();
    await expect(import("./before-access-view-shapes")).rejects.toThrow(name);
    await expectCommandStopsWith("PublicBuiltinNamedStaffOnly");
  });

  it("loads with a new built-in for staff on the staff list", async () => {
    world.listed = ["a_built_in_added_later"];
    reload();
    await expect(import("./before-access-view-shapes")).resolves.toBeDefined();
  });

  it("does not load with a built-in added for everyone later moved to the staff list", async () => {
    // Added for everyone, with its line; later restricted to staff, and
    // named on the staff list to cover it.
    world.registry = adding({ definition: { name: "added_public" }, visibility: "restricted" });
    world.publicLater = ["added_public"];
    world.listed = ["added_public"];
    reload();
    await expect(import("./before-access-view-shapes")).rejects.toThrow("added_public");
    await expectCommandStopsWith("PublicBuiltinNamedStaffOnly");
  });

  const changes: [string, Partial<Entry> | null][] = [
    ["given the agent's surface only", { surfaces: ["agent"] }],
    ["given an availability check that answers false", { available: (): boolean => false }],
    ["given an availability check that answers true", { available: (): boolean => true }],
    ["removed from the registry", null],
  ];
  it.each(changes)("does not load with a built-in that was for everyone %s", async (_label, change) => {
    world.registry = changing("echo", change);
    reload();
    await expect(import("./before-access-view-shapes")).rejects.toThrow("echo");
    await expectCommandStopsWith("PublicBuiltinNotServed");
  });

  it.each([
    ["kept off the MCP surface", adding({ definition: { name: "added_public" }, surfaces: ["agent"] })],
    ["gone from the registry", (entries: unknown[]) => entries],
  ] as const)("does not load with a built-in added for everyone later %s", async (_label, registry) => {
    world.registry = registry;
    world.publicLater = ["added_public"];
    reload();
    await expect(import("./before-access-view-shapes")).rejects.toThrow("added_public");
    await expectCommandStopsWith("PublicBuiltinNotServed");
  });

  it("loads with a built-in added for everyone later that configuration switches off", async () => {
    // Not one of the eleven: it may be gated, and the command then does not
    // compare it. The scrape built-ins, gated and for staff, load as they are.
    world.registry = adding({ definition: { name: "added_public" }, available: () => false });
    world.publicLater = ["added_public"];
    reload();
    await expect(import("./before-access-view-shapes")).resolves.toBeDefined();
    const { BUILT_IN_TOOLS } = await import("../mcp-server");
    expect((BUILT_IN_TOOLS as Entry[]).filter((t) => t.available && t.visibility === "restricted").length).toBeGreaterThan(0);
  });
});
