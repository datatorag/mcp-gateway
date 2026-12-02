import { describe, expect, it } from "vitest";
import { argumentNames, MAX_ARGUMENT_NAMES } from "./argument-names";
import { PLANTED_ARGUMENT_NAMES, PLANTED_NEEDLES } from "../../test-utils/planted-argument-names";

/* SCRUM-520: every tool call records the NAMES of its top-level arguments,
 * never a value. A key the caller invented is stored as text only when it is
 * clearly shaped like a name; anything else is counted, never written. */
describe("argumentNames", () => {
  it("joins the top-level keys, sorted, with account included", () => {
    expect(argumentNames({ query: "q", max_results: 1, account: "a@example.com" })).toBe(
      "account,max_results,query"
    );
  });

  it("never carries a value, even one shaped like a name", () => {
    const out = argumentNames({ query: "smoke_arg_names_stamp", account: "someone@example.com" });
    expect(out).toBe("account,query");
    expect(out).not.toContain("smoke");
    expect(out).not.toContain("example");
  });

  it("never reads a nested key", () => {
    expect(argumentNames({ filter: { secret_nested_key: 1 }, items: [{ inner: 2 }] })).toBe("filter,items");
  });

  it("drops a key that is not shaped like a name, and only counts it", () => {
    expect(argumentNames({ query: 1, "max-results": 2, "has space": 3, "1st": 4, "": 5 })).toBe(
      "query,+4 invalid"
    );
  });

  it("keeps a camelCase name, and counts a run of mixed case past four capitals", () => {
    expect(argumentNames({ includeGridDataFromSheet: 1, xAbCdEfGhIj: 2 })).toBe("includeGridDataFromSheet,+1 invalid");
  });

  it("drops an email-like key and keeps none of its text", () => {
    const out = argumentNames({ query: 1, "leaked.person@example.com": 2 });
    expect(out).toBe("query,+1 invalid");
    expect(out).not.toMatch(/leaked|person|example|@/);
  });

  it("allows at most two digits in a name", () => {
    expect(argumentNames({ v2_id: 1, page10: 2 })).toBe("page10,v2_id");
    expect(argumentNames({ abc123: 1 })).toBe("+1 invalid");
  });

  it("allows no underscore-separated part longer than 24 characters", () => {
    const part24 = "a".repeat(24);
    const part25 = "b".repeat(25);
    expect(argumentNames({ [part24]: 1 })).toBe(part24);
    expect(argumentNames({ [`x_${part25}`]: 1 })).toBe("+1 invalid");
  });

  it("allows a name of at most 64 characters", () => {
    const at64 = ["a".repeat(20), "b".repeat(20), "c".repeat(22)].join("_"); // 64
    const at65 = ["a".repeat(20), "b".repeat(20), "c".repeat(23)].join("_"); // 65
    expect(at64).toHaveLength(64);
    expect(at65).toHaveLength(65);
    expect(argumentNames({ [at64]: 1 })).toBe(at64);
    expect(argumentNames({ [at65]: 1 })).toBe("+1 invalid");
  });

  it("caps the stored names, sorted, and counts the rest as more", () => {
    const keys = Array.from({ length: 40 }, (_, i) => `name_${String.fromCharCode(97 + (i % 26))}${i < 26 ? "" : "z"}`);
    const out = argumentNames(Object.fromEntries(keys.map((k) => [k, 1])))!;
    const parts = out.split(",");
    expect(parts).toHaveLength(MAX_ARGUMENT_NAMES + 1);
    expect(parts.at(-1)).toBe("+8 more");
    const kept = parts.slice(0, -1);
    expect(kept).toEqual([...keys].sort().slice(0, MAX_ARGUMENT_NAMES));
    expect(new Set(kept).size).toBe(kept.length);
  });

  it("puts the more marker before the invalid marker", () => {
    const valid = Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`n_${String.fromCharCode(97 + (i % 26))}${i < 26 ? "" : "x"}`, 1]));
    const out = argumentNames({ ...valid, "bad key": 1 })!;
    expect(out.endsWith(",+1 more,+1 invalid")).toBe(true);
  });

  it("records only the marker when every key is invalid", () => {
    expect(argumentNames({ "a b": 1, "c@d": 2 })).toBe("+2 invalid");
  });

  it("is null for no arguments or for arguments that are not a plain object", () => {
    expect(argumentNames({})).toBeNull();
    expect(argumentNames(undefined)).toBeNull();
    expect(argumentNames(null)).toBeNull();
    expect(argumentNames(["query"])).toBeNull();
    expect(argumentNames("query")).toBeNull();
    expect(argumentNames(42)).toBeNull();
    expect(argumentNames(new Date())).toBeNull();
    expect(argumentNames(new Map([["query", 1]]))).toBeNull();
  });

  it("an object with no prototype still counts as plain", () => {
    const bare = Object.create(null) as Record<string, unknown>;
    bare.query = 1;
    expect(argumentNames(bare)).toBe("query");
  });
});

/* Text a caller planted as an argument NAME never reaches the record unless
 * it is clearly a name. */
describe("planted text is never stored as a name", () => {
  it("counts all five as invalid and keeps none of their text", () => {
    const p = PLANTED_ARGUMENT_NAMES;
    expect(p.sentence).toHaveLength(200);
    const out = argumentNames({
      query: 1,
      [p.email]: 1,
      [p.secretKey]: 1,
      [p.shortSecretKey]: 1,
      [p.hostToken]: 1,
      [p.sentence]: 1,
    })!;
    expect(out).toBe("query,+5 invalid");
    for (const needle of PLANTED_NEEDLES) expect(out).not.toContain(needle);
  });
});
