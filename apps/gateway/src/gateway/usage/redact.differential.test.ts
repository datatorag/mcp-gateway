import { describe, it, expect } from "vitest";
import { redactErrorMessage, scrubSensitiveText } from "./redact";

/* The analytics scrub against main's. Main's four rules are copied here
 * verbatim, as the skill-check pin copies main's list, and are the
 * reference: the scrub now cuts long text before its rules run and adds the
 * credential list, and neither may ever show something main's rules hid.
 *
 * Forward: a value one of main's rules masks is planted with the scan cut at
 * every offset across it, in prose and in two kinds of unbroken run, through
 * the blanket message path, an envelope's kept field, and the evidence scrub.
 * No eight-character piece of it that main hides may appear in the output.
 *
 * Reverse: ordinary text under the cut, with no credential on the new list,
 * comes out exactly as main's rules leave it.
 *
 * Every credential-shaped fixture is assembled from pieces. */

const MAIN_EMAIL_RE = /[\w.+-]+@[\w-]+\.[\w.-]+/g;
const MAIN_GOOGLE_ID_RE = /\b[A-Za-z0-9_-]{20,}\b/g;
const MAIN_LONG_QUOTED_RE = /(["'])([^"'\n]{41,})\1/g;
const MAIN_API_KEY_RE = /sk-dtrmcp_[A-Za-z0-9_-]*/g;

function mainScrub(text: string): string {
  let out = text;
  out = out.replace(MAIN_EMAIL_RE, "[redacted-email]");
  out = out.replace(MAIN_API_KEY_RE, "[redacted-key]");
  out = out.replace(MAIN_LONG_QUOTED_RE, (_m, q) => `${q}[redacted-content]${q}`);
  out = out.replace(MAIN_GOOGLE_ID_RE, "[redacted-id]");
  return out;
}

const j = (...parts: string[]) => parts.join("");
const CUT = 8_192;
const GRAM = 8;

/** One value per rule of main's, then credentials main's rules also hide
 * (mostly through the id rule), then a quoted run holding a credential. */
const PLANTS: Record<string, string> = {
  "email address": "jordan.fakeperson@example.test",
  "email address with a plus tag": "j.fake+tag@mail.example.test",
  "long id": "Qz9Wx8Vy7Ut6Sr5Qp4On3Ml2",
  "double-quoted run": j('"', "the quick brown fox jumps over the lazy dog every single day", '"'),
  "single-quoted run": j("'", "pack my box with five dozen liquor jugs and then some more", "'"),
  "retired API key": j("sk-dtrmcp", "_", "Kq7Lm2Np9Rs4Tv6Wx8Yz"),
  "quoted run holding a credential": j('"', "xox", "b-1234567890-", "Kq7Lm2Np9Rs4Tv6", " for channel general", '"'),
  "Slack token": j("xox", "b-1234567890-", "Kq7Lm2Np9Rs4Tv6Wx8Yz"),
  "GitHub token": j("gh", "p_", "Kq7Lm2Np9Rs4Tv6Wx8Yz0123"),
  "Google access token": j("ya", "29.", "a0", "Kq7Lm2Np9Rs4Tv6Wx8Yz0123"),
  "JWT": j("eyJ", "hbGciOiJIUzI1NiJ9Kq7", ".", "eyJzdWIiOiJmYWtlIn0Lm2", ".", "Np9Rs4Tv6"),
  "AWS key": j("AK", "IA", "QWERTYUIOP123456"),
  "Atlassian token": j("ATA", "TT3xFfGF0", "Kq7Lm2Np9Rs4Tv6Wx8Yz0123Kq7Lm2Np9Rs4Tv6Wx8Yz0123"),
  "Anthropic key": j("sk-", "ant-", "api03-", "Kq7Lm2Np9Rs4Tv6Wx8Yz0123"),
  "Google API key": j("AI", "za", "SyKq7Lm2Np9Rs4Tv6Wx8Yz0123456789abc"),
  "legacy Notion token": j("sec", "ret_", "Kq7Lm2Np9Rs4Tv6Wx8Yz0123Kq7Lm2Np9Rs4Tv6Wx8"),
  "connection string": j("postgres", "://appuser:", "Pw9Kq7Lm2Np9", "@db.example.test/app"),
};

/** Filler for each context, and what goes either side of a plant. */
const CONTEXTS: Record<string, { unit: string; before: string; after: string }> = {
  prose: { unit: "lorem ipsum dolor sit amet ", before: " ", after: " " },
  "unbroken run with quotes": { unit: j('"v', "1234567", '",'), before: "", after: "" },
  "unbroken run without quotes": { unit: j("v", "1234567", ","), before: "", after: "" },
};

/** A closed quoted run of prose: main and the scrub both mask it to twenty
 * characters, which pulls the cut region under the analytics cap of 500. */
const SHRINK = j('"', "lorem ipsum dolor sit amet ".repeat(300).slice(0, 7_700), '" ');

function build(plant: string, ctx: { unit: string; before: string; after: string }, cutInto: number): string {
  const start = CUT - cutInto;
  let text = SHRINK;
  while (text.length < start) text += ctx.unit;
  text = text.slice(0, start - ctx.before.length) + ctx.before + plant + ctx.after;
  while (text.length < CUT + 600) text += ctx.unit;
  return text;
}

/** Pieces of the plant main's output hides and the scrub's output shows. */
function leakedGrams(plant: string, mainOut: string, headOut: string): string[] {
  const leaked: string[] = [];
  for (let k = 0; k + GRAM <= plant.length; k++) {
    const g = plant.slice(k, k + GRAM);
    if (!mainOut.includes(g) && headOut.includes(g)) leaked.push(g);
  }
  return leaked;
}

const PATHS: Record<string, (input: string) => { head: string; main: string }> = {
  "the analytics message, blanket text": (input) => ({
    head: redactErrorMessage(input)!,
    main: mainScrub(input).slice(0, 500),
  }),
  "the analytics message, an envelope's kept field": (input) => ({
    head: redactErrorMessage(`Error: ${JSON.stringify({ error: { code: 400, message: input } })}`)!,
    main: mainScrub(input),
  }),
  "the evidence scrub": (input) => ({ head: scrubSensitiveText(input), main: mainScrub(input) }),
};

describe("nothing main's rules hide appears when a value straddles the scan cut", () => {
  for (const [plantName, plant] of Object.entries(PLANTS)) {
    for (const [pathName, path] of Object.entries(PATHS)) {
      it(`${plantName}, through ${pathName}`, () => {
        const leaks: string[] = [];
        let tried = 0;
        for (const [ctxName, ctx] of Object.entries(CONTEXTS)) {
          for (let cutInto = -2; cutInto <= plant.length + 2; cutInto++) {
            tried++;
            const { head, main } = path(build(plant, ctx, cutInto));
            const leaked = leakedGrams(plant, main, head);
            if (leaked.length) leaks.push(`${ctxName} @${cutInto}: ${leaked[0]}`);
          }
        }
        expect(leaks, `${leaks.length} of ${tried} plants leaked`).toEqual([]);
      });
    }
  }

  it("the reference really does hide every plant, so the comparison is not empty", () => {
    for (const [plantName, plant] of Object.entries(PLANTS)) {
      // Main hides only part of these: the connection string's scheme and
      // user, and the JWT's short signature, stay visible under its rules.
      if (plantName === "connection string" || plantName === "JWT") continue;
      const out = mainScrub(`before ${plant} after`);
      for (let k = 0; k + GRAM <= plant.length; k++) {
        const g = plant.slice(k, k + GRAM);
        if (/["']/.test(g)) continue;
        expect(out.includes(g), `${plantName}: ${g}`).toBe(false);
      }
    }
  });
});

/* A quoted run the cut leaves open: masked exactly when main's rule would
 * have masked it whole, and left as the cut leaves it otherwise. */
describe("a quoted run open at the scan cut follows main's quoted rule", () => {
  const lead = "lorem ipsum dolor sit amet ".repeat(400).slice(0, CUT - 20);
  const CASES_B: Array<{ name: string; rest: string; mainMasks: boolean }> = [
    { name: "closed far past the cut", rest: j("x ".repeat(5_000), '" for body'), mainMasks: true },
    {
      name: "closed just past the cut, over the minimum",
      rest: j("closing words that make the run long enough", '" for body'),
      mainMasks: true,
    },
    { name: "never closed", rest: "no closing quote at all ".repeat(10), mainMasks: false },
    { name: "a newline before any closer", rest: j("first line\nsecond", '" for body'), mainMasks: false },
    { name: "closed by the other quote", rest: j("closing words", "' for body"), mainMasks: false },
  ];

  for (const c of CASES_B) {
    it(c.name, () => {
      const input = j(lead, ' "', "opened run ", "q".repeat(5), " ", c.rest);
      const head = scrubSensitiveText(input);
      const main = mainScrub(input);
      expect(main.includes('"[redacted-content]"'), "reference").toBe(c.mainMasks);
      expect(head.includes("opened run"), "the run's start").toBe(!c.mainMasks);
      if (c.mainMasks) expect(head.endsWith('"[redacted-content]"')).toBe(true);
    });
  }

  it("a run too short for the rule across the cut is left as the cut leaves it", () => {
    const input = j("a".repeat(CUT - 12), ' "', "short", '" for body ', "tail ".repeat(100));
    const head = scrubSensitiveText(input);
    expect(mainScrub(input)).not.toContain("[redacted-content]");
    expect(head).not.toContain("[redacted-content]");
  });
});

describe("ordinary text under the cut comes out exactly as main's rules leave it", () => {
  it("matches main on generated text with addresses, ids, quoted runs and the retired key", () => {
    let seed = 7_2026;
    const next = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    const PIECES = [
      "the ", "request ", "failed ", "for ", "user ", "at ", "on ", ", ", ". ", ": ", "\n", "-", "_", "@", ".",
      "jordan.fakeperson@example.test", "ops@example.com ", "a@b.co", "Qz9Wx8Vy7Ut6Sr5Qp4On3Ml2", "short_id_1",
      '"', "'", j('"', "a quoted run of text that is longer than forty-one characters", '"'),
      j("'", "another quoted run of text that is longer than forty-one", "'"), '"brief"',
      j("sk-dtrmcp", "_", "Kq7Lm2Np9Rs4Tv6Wx8Yz"), j("sk-dtrmcp", "_abc"),
    ];
    for (let n = 0; n < 3_000; n++) {
      let text = "";
      const len = 1 + next(40);
      for (let k = 0; k < len; k++) text += PIECES[next(PIECES.length)];
      expect(scrubSensitiveText(text), JSON.stringify(text)).toBe(mainScrub(text));
      expect(redactErrorMessage(text), JSON.stringify(text)).toBe(mainScrub(text).slice(0, 500));
    }
  });

  it("a credential main's rules already hide changes nothing, even inside a quoted run", () => {
    // Main masks the quoted run whole and the token through its id rule, so
    // the output is main's, character for character.
    const text = j("call failed: ", PLANTS["quoted run holding a credential"]!, " then ", PLANTS["Slack token"]!, " for ops@example.com");
    expect(scrubSensitiveText(text)).toBe(mainScrub(text));
    expect(scrubSensitiveText(text)).not.toContain("channel general");
  });

  it("a credential main's rules leave partly visible is hidden, and main's masking is kept", () => {
    const text = j("dsn ", "postgres", "://admin:", "S3cr!tPass", "@db.host.com", " failed");
    const head = scrubSensitiveText(text);
    expect(mainScrub(text)).toContain("S3cr!");
    expect(head).not.toContain("S3cr");
    expect(head).not.toContain("admin:");
    expect(head).toContain("[redacted-email]");
    expect(head.startsWith("dsn ")).toBe(true);
    expect(head.endsWith(" failed")).toBe(true);
  });
});
