import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../create-server.js";
import { GwsClient } from "../gws-client.js";
import { retryClock } from "../google-api/rate-limit-retry.js";
import { ERROR_META_KEY } from "../error-meta.js";
import { GwsApiError } from "../google-api/errors.js";
import { MISPLACED_FIELDS, misplacedFieldLines } from "./misplaced-field.js";

/* SCRUM-536: a Docs batchUpdate request with a field one level too high.
 * Google refuses it with "Unknown name X at 'requests[N].kind'", which names
 * the field but not where it goes. Google's message is kept as it is, and one
 * line follows naming the field's place, when the pair is in the plugin's
 * explicit map of known misplacements. The body is the entry in
 * provider-refusals.fixtures.json, which says what was recorded from Google and
 * what was written from its documentation. */

const here = path.dirname(fileURLToPath(import.meta.url));
type Fixture = { status: number; body: unknown };
const FIXTURES = JSON.parse(readFileSync(path.join(here, "provider-refusals.fixtures.json"), "utf8")) as Record<string, Fixture>;
const UNKNOWN_FIELD = FIXTURES.docs_batch_update_unknown_field;

const TOKEN = "fixture-bearer-not-a-real-token";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const unknownName = (field: string, at: string) => {
  const message = `Invalid JSON payload received. Unknown name "${field}" at '${at}': Cannot find field.`;
  return { error: { code: 400, message, status: "INVALID_ARGUMENT" } };
};

type Result = { isError?: boolean; content: Array<{ text: string }>; _meta?: Record<string, unknown> };

async function call(name: string, args: Record<string, unknown>): Promise<Result> {
  const server = createMcpServer(new GwsClient({ accessToken: TOKEN }));
  const [a, b] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(a), mcp.connect(b)]);
  return (await mcp.callTool({ name, arguments: args })) as Result;
}

beforeEach(() => {
  vi.spyOn(retryClock, "sleep").mockResolvedValue();
});
afterEach(() => {
  vi.restoreAllMocks();
});

const FLAT_MATCH_CASE = [{ replaceAllText: { containsText: { text: "a" }, matchCase: true, replaceText: "b" } }];

describe("a Docs request field in the wrong place (SCRUM-536)", () => {
  it("keeps Google's message and adds the field's place", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(json(UNKNOWN_FIELD.body, UNKNOWN_FIELD.status));
    const res = await call("docs_batch_update", { document_id: "doc-1", requests: FLAT_MATCH_CASE });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toBe(
      'Error: API error: {"error":{"code":400,"message":"Invalid JSON payload received. Unknown name \\"matchCase\\" at \'requests[0].replace_all_text\': Cannot find field.","reason":"INVALID_ARGUMENT"}}\n' +
        "In requests[0], matchCase belongs at replaceAllText.containsText.matchCase, inside containsText."
    );
    expect(res._meta?.[ERROR_META_KEY]).toEqual({ kind: "http", status: 400, reason: "INVALID_ARGUMENT" });
  });

  it("names each misplaced field Google lists, once each", async () => {
    const a = unknownName("matchCase", "requests[0].replace_all_text").error.message;
    const b = unknownName("index", "requests[2].insert_text").error.message;
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      json({ error: { code: 400, message: `${a}\n${b}\n${a}`, status: "INVALID_ARGUMENT" } }, 400)
    );
    const res = await call("docs_batch_update", { document_id: "doc-1", requests: FLAT_MATCH_CASE });
    const lines = res.content[0].text.split("\n").slice(-2);
    expect(lines).toEqual([
      "In requests[0], matchCase belongs at replaceAllText.containsText.matchCase, inside containsText.",
      "In requests[2], index belongs at insertText.location.index, inside location.",
    ]);
  });

  it("adds nothing for a field the map does not hold", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(json(unknownName("colour", "requests[0].update_text_style"), 400));
    const res = await call("docs_batch_update", { document_id: "doc-1", requests: FLAT_MATCH_CASE });
    expect(res.content[0].text).not.toContain("\n");
  });

  it("adds nothing for a field Google reports deeper than the request's own kind", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(json(unknownName("matchCase", "requests[0].replace_all_text.contains_text"), 400));
    const res = await call("docs_batch_update", { document_id: "doc-1", requests: FLAT_MATCH_CASE });
    expect(res.content[0].text).not.toContain("\n");
  });

  it("covers gws_run on Docs batchUpdate, because it is keyed on the request's service", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(json(UNKNOWN_FIELD.body, UNKNOWN_FIELD.status));
    const res = await call("gws_run", {
      service: "docs",
      resource: "documents",
      method: "batchUpdate",
      params: { documentId: "doc-1" },
      json_body: { requests: FLAT_MATCH_CASE },
    });
    expect(res.content[0].text).toContain("matchCase belongs at replaceAllText.containsText.matchCase");
  });

  // misplacedFieldLines is handed the error itself and decides everything.
  const apiError = (service: string, message: string, status = 400) =>
    new GwsApiError(message, status, "INVALID_ARGUMENT", { service, resource: "documents", pathParams: {} });

  it("adds nothing for the same words from another service", () => {
    expect(misplacedFieldLines(apiError("sheets", unknownName("matchCase", "requests[0].replace_all_text").error.message))).toBe("");
  });

  it("adds nothing for another status, or for an error that is not Google's", () => {
    const message = unknownName("matchCase", "requests[0].replace_all_text").error.message;
    expect(misplacedFieldLines(apiError("docs", message, 404))).toBe("");
    expect(misplacedFieldLines(new Error(message))).toBe("");
    expect(misplacedFieldLines(apiError("docs", message))).toBe(
      "\nIn requests[0], matchCase belongs at replaceAllText.containsText.matchCase, inside containsText."
    );
  });

  it("adds nothing for text directly under replaceAllText: it may be the text to find or the replacement", () => {
    expect(misplacedFieldLines(apiError("docs", unknownName("text", "requests[0].replace_all_text").error.message))).toBe("");
  });

  it("reads only own entries of the map, so a key like constructor is no rule", () => {
    expect(misplacedFieldLines(apiError("docs", unknownName("constructor", "requests[0].replace_all_text").error.message))).toBe("");
    expect(misplacedFieldLines(apiError("docs", unknownName("matchCase", "requests[0].constructor").error.message))).toBe("");
  });

  // Each entry was checked by hand against the Docs API's Discovery document
  // (the Request schemas) when it was written: the field is not a property
  // of the request kind and is a property of the object the place names.
  // This pins that the map stays small and its places stay inside their kind.
  it("keeps every place inside the request kind it is listed under", () => {
    for (const [kind, fields] of Object.entries(MISPLACED_FIELDS)) {
      for (const [field, place] of Object.entries(fields)) {
        const camel = kind.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
        expect(place.startsWith(`${camel}.`)).toBe(true);
        expect(place.endsWith(`.${field}`)).toBe(true);
      }
    }
  });
});
