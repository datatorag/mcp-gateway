import { describe, it, expect } from "vitest";
import { SECRET_PATTERNS, boundForScan, redactCredentials } from "./secret-patterns";
import { capStoredErrorMessage } from "./usage/write";
import { redactErrorMessage, scrubSensitiveText } from "./usage/redact";

/* One credential list for every place that must not hold a credential: the
 * stored error message and the analytics error message use all of it, a saved
 * skill file is checked against its marked entries (catalogue-store.test.ts).
 *
 * Every fixture is fake and assembled at run time, so no line of this file
 * carries a provider prefix glued to a token body. */

const BODY = "FAKE0123456789abcdefFAKE0123456789";
/** Joins the pieces of a fixture, so no source line holds a prefix glued to a body. */
const j = (...parts: string[]) => parts.join("");

interface Case {
  /** The pattern's name in SECRET_PATTERNS. */
  name: string;
  /** Text carrying a credential of that shape. */
  text: string;
  /** The part that must not survive redaction. */
  secret: string;
  /** Text that looks close and must NOT match. */
  nearMiss: string;
}

const pem = ["-----BEGIN RSA PRIVATE ", "KEY-----\nMIIFAKEBODYLINE\n-----END RSA PRIVATE KEY-----"].join("");

const CASES: Case[] = [
  {
    name: "datatorag-api-key",
    text: `bearer ${"sk-dtrmcp_" + BODY} refused`,
    secret: BODY,
    nearMiss: "the skill sk-dtrmcp is named in prose",
  },
  {
    name: "pem-private-key",
    text: `key: ${pem} end`,
    secret: "MIIFAKEBODYLINE",
    nearMiss: "-----BEGIN CERTIFICATE----- is public",
  },
  {
    name: "stripe-secret-key",
    text: `stripe ${"sk_" + "live_" + BODY} rejected`,
    secret: BODY,
    nearMiss: j("ta", "sk_", "live_alpha and sk_", "live_abc"),
  },
  {
    name: "slack-token",
    text: `slack ${"xox" + "p-1234567890-" + BODY} invalid`,
    secret: BODY,
    nearMiss: j("xoxo-hugs-and-kisses, xox", "b-short"),
  },
  {
    name: "slack-rotating-token",
    text: `refresh ${"xox" + "e-1-" + BODY} and ${j("xox", "e.xox", "p-1-", BODY)} spent`,
    secret: BODY,
    nearMiss: j("xox", "e-1 is too short"),
  },
  {
    name: "aws-access-key-id",
    text: `aws ${"AK" + "IAFAKEFAKEFAKE0123"} denied`,
    secret: "FAKEFAKEFAKE0123",
    nearMiss: j("akia is a name, and AK", "IAFAKEFAKE012 is one short"),
  },
  {
    name: "github-token",
    text: `git ${"gh" + "p_" + BODY} expired`,
    secret: BODY,
    nearMiss: j("gh", "p_short and the ghost_of_prose"),
  },
  {
    name: "jwt",
    text: `jwt ${"eyJ" + "hbGciOiJIUzI1NiJ9FAKE" + "." + "eyJzdWIiOiJmYWtlIn0FAKE" + "." + "FAKEsignature"} bad`,
    secret: "FAKEsignature",
    nearMiss: "eyJhbGciOi on its own has no dots",
  },
  {
    name: "connection-string-password",
    text: `url ${"postgres" + "://appuser:" + "hunter2FAKE" + "@db.example.test/app"} failed`,
    secret: "hunter2FAKE",
    nearMiss: "postgres" + "://db.example.test/app has no password",
  },
  {
    name: "slack-webhook",
    text: `hook ${"https://hooks.slack.com/" + "services/T000/B000/" + BODY} gone`,
    secret: BODY,
    nearMiss: "https://hooks.slack.com/apps/A000 is a page",
  },
  {
    name: "google-access-token",
    text: `google ${"ya" + "29." + "a0" + BODY} expired`,
    secret: BODY,
    nearMiss: j("ya", "29.short and ya", "29 in prose"),
  },
  {
    name: "notion-token",
    text: `notion ${"ntn" + "_" + BODY} unauthorized`,
    secret: BODY,
    nearMiss: j("ntn", "_short and maint", "n_word"),
  },
  {
    name: "brevo-api-key",
    text: `brevo ${"xkeysib" + "-" + BODY + "-FAKE0123"} unauthorized`,
    secret: BODY,
    nearMiss: j("xkeysib", "-abc is too short"),
  },
  {
    name: "posthog-personal-key",
    text: `posthog ${"phx" + "_" + BODY} forbidden`,
    secret: BODY,
    nearMiss: j("phx", "_abc and the public project key ", "phc", "_", BODY),
  },
  {
    name: "atlassian-api-token",
    text: `jira ${j("ATA", "TT3xFfGF0", BODY, BODY, "=FAKE0123")} unauthorized`,
    secret: BODY,
    nearMiss: j("ATA", "TT is a word here, and ATA", "TTshort is too short"),
  },
  {
    name: "github-fine-grained-token",
    text: `git ${j("github", "_pat_", "11FAKE0123456789abcdef", "_", BODY)} expired`,
    secret: BODY,
    nearMiss: j("github", "_pat_short and github_path_names"),
  },
  {
    name: "stripe-restricted-key",
    text: `stripe ${j("rk", "_live_", BODY)} rejected`,
    secret: BODY,
    nearMiss: j("work", "_live_alpha and rk", "_test_short"),
  },
  {
    name: "stripe-webhook-secret",
    text: `webhook ${j("wh", "sec_", BODY)} mismatch`,
    secret: BODY,
    nearMiss: j("wh", "sec_short is too short"),
  },
];

function pattern(name: string): RegExp {
  const found = SECRET_PATTERNS.find((p) => p.name === name);
  if (!found) throw new Error(`no pattern named ${name}`);
  return found.re;
}

describe("SECRET_PATTERNS", () => {
  it("has exactly one case here per pattern, so a new pattern needs a test", () => {
    expect(CASES.map((c) => c.name).sort()).toEqual(SECRET_PATTERNS.map((p) => p.name).sort());
  });

  it("holds no global or sticky regex, so a .test() call carries no state", () => {
    for (const p of SECRET_PATTERNS) {
      expect(p.re.global, p.name).toBe(false);
      expect(p.re.sticky, p.name).toBe(false);
    }
  });
});

describe("redactCredentials", () => {
  for (const c of CASES) {
    it(`replaces a ${c.name} with [redacted-key] and keeps the words around it`, () => {
      const out = redactCredentials(c.text);
      expect(out).not.toContain(c.secret);
      expect(out).toContain("[redacted-key]");
      expect(out.startsWith(c.text.split(" ")[0] + " ")).toBe(true);
      expect(out.endsWith(" " + c.text.split(" ").at(-1))).toBe(true);
    });

    it(`leaves the ${c.name} near miss untouched`, () => {
      expect(redactCredentials(c.nearMiss)).toBe(c.nearMiss);
      expect(pattern(c.name).test(c.nearMiss)).toBe(false);
    });

    it(`matches a ${c.name} with its own pattern, every time it is asked`, () => {
      expect(pattern(c.name).test(c.text)).toBe(true);
      expect(pattern(c.name).test(c.text)).toBe(true);
    });
  }

  it("touches nothing else: prose, emails and long ids pass through byte for byte", () => {
    const text = 'Unable to parse range: NoSuchTab!A1 for ops@example.com in 1BxABcDeFgHiJkLmNoPqRsTuVwXyZ01234 "a quoted run of text that is longer than forty characters"';
    expect(redactCredentials(text)).toBe(text);
  });

  it("redacts every occurrence, not only the first", () => {
    const k = "sk-dtrmcp_" + BODY;
    expect(redactCredentials(`${k} then ${k}`)).toBe("[redacted-key] then [redacted-key]");
  });
});

describe("boundForScan", () => {
  it("leaves text within the limit alone", () => {
    expect(boundForScan("short text", 100)).toBe("short text");
  });

  it("cuts at the limit when the cut falls on whitespace", () => {
    expect(boundForScan("abc def ghi", 3)).toBe("abc");
  });

  it("drops the run the cut lands in, so a cut credential leaves no fragment", () => {
    const text = j("error near ", "ya", "29.", "a0", BODY, " tail");
    const cutInsideToken = text.indexOf(BODY) + 5;
    expect(boundForScan(text, cutInsideToken)).toBe("error near ");
  });

  it("drops at most a token's worth from one unbroken run, so a message without spaces keeps its start", () => {
    const out = boundForScan("x".repeat(10_000), 8_000);
    expect(out.length).toBeGreaterThan(7_000);
    expect(out.length).toBeLessThan(8_000);
  });
});

describe("a credential cut at the scan limit never reaches a sink", () => {
  // A long credential early in the text is redacted to fourteen characters,
  // which pulls a credential cut at the scan limit forward, under the cap.
  const pemBlock = j("-----BEGIN RSA PRIVATE ", "KEY-----\n", "M".repeat(6_000), "\n-----END RSA PRIVATE KEY-----");
  const token = j("ya", "29.", "a0", BODY);
  function cutAt(limit: number): string {
    const filler = " word".repeat(Math.ceil((limit - pemBlock.length) / 5));
    const head = (pemBlock + filler).slice(0, limit - 10);
    return `${head}${token} after`;
  }

  it("in the stored message", () => {
    const out = capStoredErrorMessage(cutAt(8_000))!;
    expect(out).not.toContain(token.slice(0, 6));
    expect(out).not.toContain("FAKE0123");
    expect(out.length).toBeLessThan(4_000);
  });

  it("in the analytics and evidence scrub", () => {
    const out = scrubSensitiveText(cutAt(8_192));
    expect(out).not.toContain(token.slice(0, 6));
    expect(out).not.toContain("FAKE0123");
  });
});

describe("the analytics scrub runs the credential list before the email rule", () => {
  it("leaves no part of a connection string's password", () => {
    const input = j("postgres", "://admin:", "S3cr!tPass", "@db.host.com");
    for (const out of [redactErrorMessage(input)!, scrubSensitiveText(input)]) {
      expect(out).not.toContain("S3cr");
      expect(out).not.toContain("tPass");
      expect(out).not.toContain("admin:");
    }
  });
});

describe("the analytics scrub covers every pattern", () => {
  for (const c of CASES) {
    it(`keeps a ${c.name} out of scrubSensitiveText and redactErrorMessage`, () => {
      expect(scrubSensitiveText(c.text)).not.toContain(c.secret);
      expect(redactErrorMessage(c.text)).not.toContain(c.secret);
    });
  }
});
