import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { Database } from "@datatorag-mcp/db";
import { skills } from "@datatorag-mcp/db";
import { getTestDb, insertTestUser, isDockerAvailable, stopTestDb } from "@/test-utils/db";
import { readSkillFiles, skillVersion } from "@/lib/skills";
import {
  USER_SKILL_CAP,
  createUserSkill,
  deleteUserSkill,
  findForViewer,
  forkSkill,
  listForViewer,
  seedPublishedSkills,
  slugFromTitle,
  updateUserSkill,
  validateSkillInput,
} from "./catalogue-store";
import { refusedInSkillFile } from "../secret-patterns";

/* SCRUM-226: the skill catalogue as rows. The published files are seeded
 * as public rows; a user's skills are private rows beside them; every read
 * is one query filtered by owner and visibility; every save is a new
 * immutable version. The invariant HQ asked for is pinned on real
 * Postgres: exactly one current row per (owner, slug) among the living. */

const VALID = {
  title: "Sweep my drafts folder with Claude",
  situation: "My drafts pile up and I never send or delete them.",
  produces: "A list of drafts older than a week, each sent or deleted on my say-so.",
  tools: ["gmail_list", "gmail_read", "gmail_delete_draft"],
  accounts: "single" as const,
  source: "---\nname: draft-sweep\n---\n# Draft sweep\n\nList drafts older than seven days with gmail_list, read each with gmail_read, and ask before gmail_delete_draft.\n",
};

describe("validateSkillInput (pure)", () => {
  it("accepts a well-formed skill and normalises the shape", () => {
    const r = validateSkillInput(VALID);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.tools).toEqual(VALID.tools);
  });

  it("refuses an unshipped tool, an oversize source, a bad accounts value and a missing title", () => {
    expect(validateSkillInput({ ...VALID, tools: ["gmail_teleport"] })).toMatchObject({ ok: false, field: "tools" });
    expect(validateSkillInput({ ...VALID, source: "x".repeat(40_000) })).toMatchObject({ ok: false, field: "source" });
    expect(validateSkillInput({ ...VALID, accounts: "all" })).toMatchObject({ ok: false, field: "accounts" });
    expect(validateSkillInput({ ...VALID, title: "" })).toMatchObject({ ok: false, field: "title" });
    expect(validateSkillInput(null).ok).toBe(false);
  });

  it("refuses a source that carries a secret-shaped string", () => {
    for (const secret of [
      "-----BEGIN PRIVATE KEY-----",
      "sk_live_abcdefghijklmnop",
      "xoxb-1234567890-abcdefghij",
      "AKIAABCDEFGHIJKLMNOP",
      "postgres://user:password@host/db",
    ]) {
      expect(validateSkillInput({ ...VALID, source: `${VALID.source}\n${secret}\n` })).toMatchObject({
        ok: false,
        field: "source",
      });
    }
  });
});

/* A skill that saves today must still save. The skill secret check reads the
 * shared credential list, but only its marked entries, so it refuses exactly
 * what the list it replaced refused. That older list is copied here verbatim
 * as the reference, and every input below must get the same answer from both:
 * no save that works today is refused, and nothing it refused now saves.
 * Fixtures are joined at run time so no line holds a prefix glued to a body. */
const OLD_SKILL_SECRET_PATTERNS: RegExp[] = [
  // Assembled from pieces, like every fixture here, for the leak scan.
  new RegExp(["-----BEGIN [A-Z ]*PRIV", "ATE KEY-----"].join("")),
  /\bsk_(live|test)_[A-Za-z0-9]{8,}/,
  /\bxox[abprs]-[A-Za-z0-9-]{8,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\./,
  /\bpostgres(ql)?:\/\/[^\s:]+:[^\s@]+@/,
  /\bhooks\.slack\.com\/services\//,
];

const j = (...parts: string[]) => parts.join("");
const BODY = "FAKE0123456789abcdefFAKE0123456789";

/** Shapes only the redaction list knows: each still saves in a skill. */
const STILL_SAVES = [
  j("ya", "29.", "a0", BODY),
  j("ntn", "_", BODY),
  j("xkeysib", "-", BODY, "-FAKE0123"),
  j("phx", "_", BODY),
  j("xox", "e-1-", BODY),
  j("sk-dtrmcp", "_", BODY),
  j("xa", "pp-1-", "A0FAKE12345-", BODY),
  j("xsmtp", "sib-", BODY),
  j("sec", "ret_", BODY, "FAKE0123"),
  j("AI", "za", "SyFAKE0123456789abcdefFAKE012345678"),
  j("sk-", "ant-", "api03-", BODY),
];

const JWT_REST = j(".", "eyJzdWIiOiJmYWtlIn0FAKE", ".", "sig");
const JWT = j("eyJ", "hbGciOiJIUzI1NiJ9FAKE", JWT_REST);

/** Inputs the old list refused that a faster pattern once let through: a JWT
 * glued to a "-", a "/" in a connection string's password or user part, and
 * the lengths a bounded pattern would miss. Each must stay refused, and
 * secret-patterns.test.ts holds the redaction of each in both sinks. */
const REFUSED_BEFORE_AND_NOW = [
  j("token-", JWT),
  j("--", JWT),
  j("X-Auth-", JWT),
  j("postgres", "://u:", "ab/cd", "@h"),
  j("postgres", "://us/er:", "pw", "@h"),
  j("eyJ", "h".repeat(600), JWT_REST),
  j("postgres", "://appuser:", "p".repeat(300), "@db.example.test/app"),
];

/** Shapes the old list refused, and the edges of the regexes widened for
 * redaction (a PEM header alone, a JWT with an empty signature, a webhook
 * with no path), plus near misses on each side. */
const PINNED_CORPUS = [
  ...STILL_SAVES,
  j("-----BEGIN ", "PRIV", "ATE KEY-----"),
  j("-----BEGIN RSA ", "PRIV", "ATE KEY-----\nMIIFAKE\n-----END RSA ", "PRIV", "ATE KEY-----"),
  j("-----BEGIN ", "CERT", "IFICATE-----"),
  ...REFUSED_BEFORE_AND_NOW,
  j("sk_", "live_", BODY),
  j("sk_", "test_", "abc"),
  j("xox", "b-1234567890-", BODY),
  j("xox", "e.xox", "p-1-", BODY),
  j("xoxo", "-hugs-and-kisses"),
  j("AK", "IAFAKEFAKEFAKE0123"),
  "akia in prose",
  j("gh", "p_", BODY),
  j("gh", "p_short"),
  j("eyJ", "hbGciOiJIUzI1NiJ9FAKE", ".", "eyJzdWIiOiJmYWtlIn0FAKE", ".", "sig"),
  j("eyJ", "hbGciOiJIUzI1NiJ9FAKE", ".", "eyJzdWIiOiJmYWtlIn0FAKE", "."),
  j("eyJ", "hbGciOiJIUzI1NiJ9FAKE", ".", "eyJzdWIiOiJmYWtlIn0FAKE"),
  j("postgres", "://appuser:", "hunter2FAKE", "@db.example.test/app"),
  j("postgres", "://db.example.test/app"),
  j("https://hooks.slack.com/", "services/"),
  j("https://hooks.slack.com/", "services/T000/B000/", BODY),
  "https://hooks.slack.com/apps/A000",
  "a skill about skills, tasks and sk-names",
];

describe("the skill secret check refuses exactly what it refused before", () => {
  for (const input of PINNED_CORPUS) {
    const refusedBefore = OLD_SKILL_SECRET_PATTERNS.some((p) => p.test(input));
    it(`${refusedBefore ? "refuses" : "saves"}: ${JSON.stringify(input.slice(0, 24))}`, () => {
      const r = validateSkillInput({ ...VALID, source: `${VALID.source}\n${input}\n` });
      if (refusedBefore) {
        expect(r).toMatchObject({ ok: false, field: "source" });
      } else {
        expect(r.ok).toBe(true);
      }
    });
  }

  // The JWT and connection-string patterns were reshaped to stay fast, so
  // beyond the named fixtures, many generated strings built from the pieces
  // those two patterns care about must get the old list's answer too.
  it("gives the old list's answer on generated strings around the reshaped patterns", () => {
    let seed = 20261221;
    const next = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    const pick = (xs: readonly string[]) => xs[next(xs.length)]!;
    const run = (alphabet: readonly string[], max: number) => {
      let out = "";
      const len = next(max + 1);
      for (let k = 0; k < len; k++) out += pick(alphabet);
      return out;
    };
    const PRE = ["", "-", "--", "x", " ", "_", "token-", "X-Auth-", "/", ":", "@"];
    const JWT_CHARS = ["a", "aaaaa", "-", "_", "eyJ", "-eyJ", "Z9"];
    const USER_CHARS = ["u", "us", "/", "@", "a", "-", "."];
    const PASS_CHARS = ["p", "pw", "/", ":", "@", "a", "!"];
    const jwtish = () =>
      j(pick(PRE), "eyJ", run(JWT_CHARS, 12), pick([".", "", " "]), run(JWT_CHARS, 12), pick([".", ""]), run(JWT_CHARS, 3));
    const connish = () =>
      j(pick(PRE), "postgres", pick(["", "ql"]), pick(["://", ":/", "//"]), run(USER_CHARS, 6), pick([":", ""]), run(PASS_CHARS, 6), pick(["@", "", " @"]), "h");
    const noise = () => run(["a", " ", "-", ".", "/", ":", "@", "eyJ"], 8);
    const CHUNKS = [jwtish, connish, noise];

    let refused = 0;
    const total = 6_000;
    for (let n = 0; n < total; n++) {
      let input = "";
      const chunks = 1 + next(3);
      for (let k = 0; k < chunks; k++) input += CHUNKS[next(CHUNKS.length)]!();
      const before = OLD_SKILL_SECRET_PATTERNS.some((p) => p.test(input));
      if (before) refused++;
      expect(refusedInSkillFile(input), JSON.stringify(input)).toBe(before);
    }
    // The generator must reach both answers in volume, or the comparison
    // proves nothing.
    expect(refused).toBeGreaterThan(total / 10);
    expect(total - refused).toBeGreaterThan(total / 10);
  });

  it("saves a skill carrying each shape only the redaction list knows", () => {
    for (const input of STILL_SAVES) {
      expect(OLD_SKILL_SECRET_PATTERNS.some((p) => p.test(input))).toBe(false);
      expect(validateSkillInput({ ...VALID, source: `${VALID.source}\n${input}\n` }).ok).toBe(true);
    }
  });
});

describe("slugFromTitle (pure)", () => {
  it("derives a slug from the title and suffixes on collision", () => {
    expect(slugFromTitle("Sweep my drafts folder with Claude", new Set())).toBe("sweep-my-drafts-folder");
    expect(slugFromTitle("Sweep my drafts folder", new Set(["sweep-my-drafts-folder"]))).toBe("sweep-my-drafts-folder-2");
    expect(slugFromTitle("!!!", new Set())).toBe("skill");
  });
});

describe("skillVersion (pure)", () => {
  it("is a content hash: same content same version, any field change a new one", () => {
    const a = skillVersion(VALID);
    expect(a).toBe(skillVersion({ ...VALID }));
    expect(skillVersion({ ...VALID, produces: VALID.produces + "!" })).not.toBe(a);
    expect(a).toMatch(/^[0-9a-f]{16}$/);
  });
});

const docker = isDockerAvailable();

describe.skipIf(!docker)("the catalogue store (real Postgres)", () => {
  let db: Database;
  let owner: string;
  let stranger: string;

  beforeAll(async () => {
    db = await getTestDb();
    owner = await insertTestUser(db);
    stranger = await insertTestUser(db);
  }, 120_000);

  afterAll(async () => {
    await stopTestDb();
  });

  async function currentRows(ownerId: string | null) {
    const ownerCond = ownerId === null ? isNull(skills.ownerId) : eq(skills.ownerId, ownerId);
    return db
      .select({ slug: skills.slug, n: sql<number>`count(*)::int` })
      .from(skills)
      .where(and(ownerCond, isNull(skills.supersededAt), isNull(skills.deletedAt)))
      .groupBy(skills.slug);
  }

  it("seeds every published file as a public row with the content hash as version, and is idempotent", async () => {
    const files = readSkillFiles();
    const first = await seedPublishedSkills(db);
    expect(first).toEqual({ inserted: files.length, unchanged: 0, retired: 0 });
    const second = await seedPublishedSkills(db);
    expect(second).toEqual({ inserted: 0, unchanged: files.length, retired: 0 });
    const published = await listForViewer(db, null);
    expect(published.map((s) => s.slug)).toEqual(files.map((f) => f.slug));
    const brief = published.find((s) => s.slug === "morning-brief")!;
    expect(brief.layer).toBe("published");
    expect(brief.version).toBe(files.find((f) => f.slug === "morning-brief")!.version);
    expect(brief.skillSource).toBe(files.find((f) => f.slug === "morning-brief")!.skillSource);
    expect(brief.introHtml).toContain("<");
  });

  it("a changed file is a new version and the old row is superseded; a vanished file is retired", async () => {
    const files = readSkillFiles();
    const changed = files.map((f) =>
      f.slug === "morning-brief" ? { ...f, produces: f.produces + " (edited)" } : f
    );
    const r = await seedPublishedSkills(db, changed.filter((f) => f.slug !== "week-ahead"));
    expect(r).toEqual({ inserted: 1, unchanged: files.length - 2, retired: 1 });
    const rows = await currentRows(null);
    expect(rows.find((x) => x.slug === "week-ahead")).toBeUndefined();
    expect(rows.every((x) => x.n === 1)).toBe(true);
    // Back to the files: the retired one returns as a fresh version, the
    // edited one gets its file content back as a new version.
    const back = await seedPublishedSkills(db, files);
    expect(back.inserted).toBe(2);
  });

  it("a user creates a skill, sees it beside the published ones, and a stranger does not", async () => {
    const created = await createUserSkill(db, owner, VALID);
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.skill).toMatchObject({ slug: "sweep-my-drafts-folder", layer: "yours", owner });
    const mine = await listForViewer(db, owner);
    expect(mine.map((s) => s.slug)).toContain("sweep-my-drafts-folder");
    expect(mine.filter((s) => s.layer === "published").length).toBe(readSkillFiles().length);
    const theirs = await listForViewer(db, stranger);
    expect(theirs.map((s) => s.slug)).not.toContain("sweep-my-drafts-folder");
    expect(await findForViewer(db, stranger, "sweep-my-drafts-folder")).toBeNull();
    expect(await findForViewer(db, null, "sweep-my-drafts-folder")).toBeNull();
  });

  it("an update is a new immutable version; the previous row is superseded, never edited", async () => {
    const before = (await findForViewer(db, owner, "sweep-my-drafts-folder"))!;
    const updated = await updateUserSkill(db, owner, "sweep-my-drafts-folder", { ...VALID, produces: "Something else." });
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;
    expect(updated.skill.version).not.toBe(before.version);
    const rows = await db
      .select()
      .from(skills)
      .where(and(eq(skills.ownerId, owner), eq(skills.slug, "sweep-my-drafts-folder")));
    expect(rows).toHaveLength(2);
    const old = rows.find((r) => r.version === before.version)!;
    expect(old.supersededAt).not.toBeNull();
    expect(old.produces).toBe(VALID.produces);
    // An update with identical content is not a new version.
    const same = await updateUserSkill(db, owner, "sweep-my-drafts-folder", { ...VALID, produces: "Something else." });
    expect(same.ok && same.skill.version).toBe(updated.skill.version);
    expect((await currentRows(owner)).every((x) => x.n === 1)).toBe(true);
  });

  it("a stranger cannot update or delete another user's skill", async () => {
    expect(await updateUserSkill(db, stranger, "sweep-my-drafts-folder", VALID)).toEqual({ ok: false, reason: "not_found" });
    expect(await deleteUserSkill(db, stranger, "sweep-my-drafts-folder")).toBeNull();
  });

  it("a fork keeps the published slug, pins forked_from, and shadows the published one for its owner only", async () => {
    const forked = await forkSkill(db, owner, "morning-brief");
    expect(forked.ok).toBe(true);
    if (!forked.ok) return;
    const published = (await findForViewer(db, null, "morning-brief"))!;
    expect(forked.skill).toMatchObject({
      slug: "morning-brief",
      layer: "yours",
      forkedFrom: { slug: "morning-brief", version: published.version },
    });
    const mine = await findForViewer(db, owner, "morning-brief");
    expect(mine?.layer).toBe("yours");
    expect((await findForViewer(db, stranger, "morning-brief"))?.layer).toBe("published");
    // The list shows the shadow once, as the owner's, not twice.
    const list = await listForViewer(db, owner);
    expect(list.filter((s) => s.slug === "morning-brief")).toHaveLength(1);
    expect(list.find((s) => s.slug === "morning-brief")?.layer).toBe("yours");
    // Forking again is refused: the shadow exists.
    expect(await forkSkill(db, owner, "morning-brief")).toEqual({ ok: false, reason: "exists" });
  });

  it("delete stamps the current row; the published skill shows through again", async () => {
    const gone = await deleteUserSkill(db, owner, "morning-brief");
    expect(gone).toEqual({ slug: "morning-brief", shadowed: true });
    expect((await findForViewer(db, owner, "morning-brief"))?.layer).toBe("published");
    expect(await deleteUserSkill(db, owner, "morning-brief")).toBeNull();
  });

  it("a deleted skill can be created again with identical content; the deleted row stays as history", async () => {
    // The live one from the earlier steps goes first; then the same content
    // is created again under the SAME slug, which the old (owner, slug,
    // version) unique index refused because the deleted row still matched.
    expect(await deleteUserSkill(db, owner, "sweep-my-drafts-folder")).toEqual({ slug: "sweep-my-drafts-folder", shadowed: false });
    const again = await createUserSkill(db, owner, VALID);
    expect(again.ok).toBe(true);
    if (!again.ok) return;
    expect(again.skill.slug).toBe("sweep-my-drafts-folder");
    expect(await deleteUserSkill(db, owner, "sweep-my-drafts-folder")).toEqual({ slug: "sweep-my-drafts-folder", shadowed: false });
    const once = await createUserSkill(db, owner, VALID);
    expect(once.ok && once.skill.slug).toBe("sweep-my-drafts-folder");
    expect(await deleteUserSkill(db, owner, "sweep-my-drafts-folder")).toEqual({ slug: "sweep-my-drafts-folder", shadowed: false });
  });

  it("the cap is a constant naming the number, with no plan anywhere near it", async () => {
    expect(USER_SKILL_CAP).toBe(50);
    const capped = await insertTestUser(db);
    for (let i = 0; i < USER_SKILL_CAP; i++) {
      const r = await createUserSkill(db, capped, { ...VALID, title: `Skill number ${i}` });
      expect(r.ok).toBe(true);
    }
    const over = await createUserSkill(db, capped, { ...VALID, title: "One too many" });
    expect(over).toEqual({ ok: false, reason: "cap", cap: 50 });
  });

  it("INVARIANT: exactly one current row per (owner, slug) among non-deleted rows", async () => {
    const dupes = await db.execute<{ owner_id: string | null; slug: string; n: number }>(sql`
      SELECT owner_id, slug, count(*)::int AS n
      FROM skills
      WHERE superseded_at IS NULL AND deleted_at IS NULL
      GROUP BY owner_id, slug
      HAVING count(*) > 1
    `);
    expect([...dupes]).toEqual([]);
  });
});
