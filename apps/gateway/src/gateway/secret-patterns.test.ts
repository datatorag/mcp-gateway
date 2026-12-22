import { describe, it, expect } from "vitest";
import { SECRET_PATTERNS, TOKEN_CHAR, boundForScan, redactCredentials } from "./secret-patterns";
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

/** A PEM private key block around `body`, assembled so no line holds its
 * header or footer. */
const pemBlockOf = (body: string) =>
  j("-----BEGIN RSA ", "PRIV", "ATE KEY-----\n", body, "\n-----END RSA ", "PRIV", "ATE KEY-----");
const pem = pemBlockOf("MIIFAKEBODYLINE");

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
    nearMiss: j("-----BEGIN ", "CERT", "IFICATE----- is public"),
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
  {
    name: "slack-app-token",
    text: `slack ${j("xa", "pp-1-", "A0FAKE12345-", "1234567890123-", BODY)} revoked`,
    secret: BODY,
    nearMiss: j("the xa", "pp-store page and xa", "pp-short"),
  },
  {
    name: "brevo-smtp-key",
    text: `smtp ${j("xsmtp", "sib-", BODY, "-", "FAKE0123")} refused`,
    secret: BODY,
    nearMiss: j("the xsmtp", "sib- prefix in prose"),
  },
  {
    name: "notion-legacy-token",
    text: `notion ${j("sec", "ret_", BODY, "FAKE0123")} unauthorized`,
    secret: BODY,
    nearMiss: j("sec", "ret_key, client_sec", "ret_value and sec", "ret_", "abcdefghij0123456789"),
  },
  {
    name: "google-api-key",
    text: `maps ${j("AI", "za", "SyFAKE0123456789abcdefFAKE012345678")} denied`,
    secret: "FAKE0123456789abcdef",
    nearMiss: j("AI", "za is short here: AI", "zaSyShort"),
  },
  {
    name: "anthropic-api-key",
    text: `claude ${j("sk-", "ant-", "api03-", BODY, "-FAKE_0123")} invalid`,
    secret: BODY,
    nearMiss: j("sk-", "ant- alone and sk-", "antelope"),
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

  it("matches only token characters, outside the two shapes boundForScan handles apart", () => {
    for (const c of CASES) {
      if (c.name === "pem-private-key" || c.name === "connection-string-password") continue;
      const match = pattern(c.name).exec(c.text);
      expect(match, c.name).not.toBeNull();
      for (const ch of match![0]) expect(TOKEN_CHAR.test(ch), `${c.name}: ${JSON.stringify(ch)}`).toBe(true);
    }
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

  it("keeps a run with no spaces up to its last delimiter, so minified JSON keeps its start", () => {
    const text = j('{"k":"v","', "b".repeat(200));
    expect(boundForScan(text, 100)).toBe('{"k":"v","');
  });

  it("drops an unbroken run of token characters whole", () => {
    expect(boundForScan("x".repeat(10_000), 8_000)).toBe("");
  });

  it("drops a connection string cut before its at sign from its scheme", () => {
    const text = j('err {"db":"', "postgres", "://appuser:", "Pw9", "x".repeat(40), "@db.example.test/app", '"}');
    const cutInPassword = text.indexOf("Pw9") + 2;
    expect(boundForScan(text, cutInPassword)).toBe('err {"db":"');
  });
});

describe("a credential across a cut inside a run with no spaces never reaches a sink", () => {
  // Minified JSON: no whitespace for thousands of characters. A PEM block
  // before it is redacted to fourteen characters, which pulls whatever the cut
  // leaves under every cap. Each shape straddles either the scan limit or the
  // point 512 characters before it.
  const UNIT = j('"v', "1234567", '",');
  const SHAPES = [
    {
      name: "connection string",
      value: j("postgres", "://appuser:", "Pw9", "x".repeat(40), "@db.example.test/app"),
      into: 22,
      probe: "Pw9",
    },
    { name: "Google access token", value: j("ya", "29.", "a0", BODY), into: 10, probe: j("ya", "29.a") },
    { name: "AWS key", value: j("AK", "IA", "QWERTYUIOP123456"), into: 8, probe: j("AK", "IAQW") },
    {
      name: "JWT",
      value: j("eyJ", "hbGciOiJIUzI1NiJ9FAKE", ".", "eyJzdWIiOiJmYWtlIn0FAKEFAKEFAKE", ".", "sig"),
      into: 40,
      probe: j("eyJ", "hbGci"),
    },
  ];

  function build(cutAt: number, shape: (typeof SHAPES)[number]): string {
    const start = cutAt - shape.into;
    let text = j(pemBlockOf("M".repeat(start - 300)), ' {"items":[');
    while (text.length < start) text += UNIT;
    text = text.slice(0, start - 1) + '"' + shape.value + '"';
    while (text.length < cutAt + 2_000) text += UNIT;
    return text;
  }

  for (const shape of SHAPES) {
    for (const back of [512, 0]) {
      it(`the stored message: a ${shape.name} across ${back ? "the old floor" : "the scan limit"}`, () => {
        const out = capStoredErrorMessage(build(8_000 - back, shape))!;
        expect(out).not.toContain(shape.probe);
        expect(out).toContain('"items"');
      });

      it(`the analytics and evidence scrub: a ${shape.name} across ${back ? "the old floor" : "the scan limit"}`, () => {
        const input = build(8_192 - back, shape);
        expect(redactErrorMessage(input)).not.toContain(shape.probe);
        expect(scrubSensitiveText(input)).not.toContain(shape.probe);
      });
    }
  }
});

describe("a credential cut at the scan limit never reaches a sink", () => {
  // A long credential early in the text is redacted to fourteen characters,
  // which pulls a credential cut at the scan limit forward, under the cap.
  const pemBlock = pemBlockOf("M".repeat(6_000));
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

/* Inputs the skill check refused before this list existed and a faster
 * pattern once let through. The skill side is pinned in
 * catalogue-store.test.ts; this holds their redaction in both sinks,
 * including the lengths a bounded pattern would have missed. */
describe("inputs the skill check refuses are redacted in both sinks", () => {
  const JWT_REST = j(".", "eyJzdWIiOiJmYWtlIn0FAKE", ".", "sig");
  const JWT = j("eyJ", "hbGciOiJIUzI1NiJ9FAKE", JWT_REST);
  const INPUTS: Array<{ input: string; probes: string[] }> = [
    { input: j("token-", JWT), probes: ["hbGciOiJIUzI1NiJ9FAKE", "eyJzdWIi"] },
    { input: j("--", JWT), probes: ["hbGciOiJIUzI1NiJ9FAKE", "eyJzdWIi"] },
    { input: j("X-Auth-", JWT), probes: ["hbGciOiJIUzI1NiJ9FAKE", "eyJzdWIi"] },
    { input: j("postgres", "://u:", "ab/cd", "@h"), probes: ["ab/cd"] },
    { input: j("postgres", "://us/er:", "pwFAKE", "@h"), probes: ["pwFAKE"] },
    { input: j("eyJ", "h".repeat(600), JWT_REST), probes: ["hhhhhhhhhh", "eyJzdWIi"] },
    { input: j("postgres", "://appuser:", "p".repeat(300), "@db.example.test/app"), probes: ["pppppppppp"] },
  ];

  for (const { input, probes } of INPUTS) {
    it(`redacts ${JSON.stringify(input.slice(0, 20))} in the stored and analytics messages`, () => {
      const text = `err ${input} end`;
      const outs = [capStoredErrorMessage(text)!, redactErrorMessage(text)!, scrubSensitiveText(text)];
      for (const out of outs) {
        for (const probe of probes) expect(out).not.toContain(probe);
        expect(out).toContain("[redacted-key]");
      }
      expect(capStoredErrorMessage(text)!.startsWith("err ")).toBe(true);
    });
  }
});

/* Shapes that used to leave part of a credential in the stored row. */
describe("joined and glued credentials are redacted whole", () => {
  const head1 = j("eyJ", "hbGciOiJIUzI1NiJ9FAKE");
  const body1 = j(".", "eyJzdWIiOiJmYWtlIn0FAKE", ".", "sigONEFAKE");
  const head2 = j("eyJ", "hbGciOiJSUzI1NiJ9SECOND");
  const body2 = j(".", "eyJzdWIiOiJzZWNvbmQifQ2nd", ".", "sigTWOFAKE");
  const apiKey = j("AI", "za", "SyFAKE0123456789abcdefFAKE012345678");
  const legacy = j("sec", "ret_", BODY, "FAKE0123");
  const CASES_D: Array<{ name: string; text: string; probes: string[] }> = [
    { name: "two JWTs joined by a dash", text: j(head1, body1, "-", head2, body2), probes: ["SECOND", "c2Vjb25k", "sigTWO"] },
    { name: "two JWTs joined by an underscore", text: j(head1, body1, "_", head2, body2), probes: ["SECOND", "c2Vjb25k", "sigTWO"] },
    {
      name: "a five-part token",
      text: j(head1, ".", "keyFAKEkeyFAKEkeyFAKE", ".", "ivFAKEivFAKE", ".", "cipherFAKEcipher", ".", "tagFAKEtag"),
      probes: ["keyFAKE", "ivFAKE", "cipherFAKE", "tagFAKE"],
    },
    { name: "a Google API key followed by a dash", text: j(apiKey, "-suffix"), probes: ["FAKE0123456789"] },
    { name: "a Google API key followed by an underscore", text: j(apiKey, "_suffix"), probes: ["FAKE0123456789"] },
    { name: "a legacy Notion token after a word", text: j("NOTION_", legacy), probes: [BODY] },
    { name: "a legacy Notion token after an encoded space", text: j("%20", legacy), probes: [BODY] },
    {
      name: "an Anthropic key whose body holds a Google API key's shape",
      text: j("sk-", "ant-", "api03-", "HEADfake-", apiKey, "TAILfake0123456789"),
      probes: ["HEADfake", "TAILfake"],
    },
    {
      name: "an Anthropic key whose body holds a legacy Notion token's shape",
      text: j("sk-", "ant-", "api03-", "HEADfake_", legacy, "-TAILfake0123456789"),
      probes: ["HEADfake", "TAILfake"],
    },
  ];

  for (const c of CASES_D) {
    it(`${c.name}, in the stored and analytics messages`, () => {
      const text = `err ${c.text} end`;
      const stored = capStoredErrorMessage(text)!;
      for (const out of [stored, redactErrorMessage(text)!, scrubSensitiveText(text)]) {
        for (const probe of c.probes) expect(out, c.name).not.toContain(probe);
      }
      expect(stored).toContain("[redacted-key]");
      expect(stored.startsWith("err ")).toBe(true);
      expect(stored.endsWith(" end")).toBe(true);
    });
  }

  it("leaves the legacy Notion near misses alone", () => {
    for (const text of [j("sec", "ret_key"), j("client_sec", "ret_value"), j("sec", "ret_", "abcdefghij0123456789")]) {
      expect(redactCredentials(text)).toBe(text);
    }
  });

  it("does not take a sentence's closing dot after a token", () => {
    const text = j(head1, body1, ". Next sentence");
    expect(redactCredentials(text)).toBe("[redacted-key]. Next sentence");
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
