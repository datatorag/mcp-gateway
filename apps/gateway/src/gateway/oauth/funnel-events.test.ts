/**
 * SCRUM-518: the steps between a copied config and a connected client, each
 * one an event with no content and no token. The metadata reads go through
 * the real metadata routers over HTTP, with a fall-through standing in for
 * the app's own 404, because `found` is what the response really said.
 */
import { createServer, type Server } from "node:http";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Request } from "express";

const capture = vi.fn();
vi.mock("../../lib/posthog-server", () => ({ getPosthog: () => ({ capture }) }));

import { createMetadataRouter } from "./metadata";
import { createProtectedResourceRouter } from "./protected-resource";
import {
  METADATA_READ_EVENTS_PER_MINUTE,
  metadataDocumentFor,
  metadataReadRecorder,
  trackOauthRefused,
  trackRegistrationRefused,
} from "./funnel-events";
import { discoveryKeys } from "../auth-failure-context";

const SALT = "test-salt";
let server: Server;
let base: string;
let now = 0;

beforeAll(async () => {
  const app = express();
  app.use(metadataReadRecorder({ salt: SALT, clock: () => now }));
  app.use(createMetadataRouter("https://gateway.example"));
  app.use(createProtectedResourceRouter("https://gateway.example"));
  // What answers a path no router serves, in production the app's 404.
  app.use((_req, res) => res.status(404).send("not found"));
  server = createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  if (typeof addr === "string" || addr === null) throw new Error("no port");
  base = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

beforeEach(() => {
  capture.mockClear();
  // A fresh minute per test, so one test's reads never cap another's.
  now += 10 * 60_000;
});

/** The capture fires when the response finishes, a tick after the client
 * has the body. */
async function read(path: string, ip = "203.0.113.9", ua = "claude-code/2.1.0") {
  const res = await fetch(`${base}${path}`, { headers: { "cf-connecting-ip": ip, "user-agent": ua } });
  await res.text();
  await vi.waitFor(() => expect(capture).toHaveBeenCalled());
  return res;
}

function events(name: string) {
  return capture.mock.calls.map((c) => c[0]).filter((c) => c.event === name);
}

describe("which document a path asks for", () => {
  it.each([
    ["/.well-known/oauth-protected-resource", "protected_resource"],
    ["/.well-known/oauth-protected-resource/mcp", "protected_resource"],
    ["/.well-known/oauth-authorization-server", "authorization_server"],
    ["/.well-known/oauth-authorization-server/mcp", "authorization_server"],
    ["/.well-known/openid-configuration", "openid_configuration"],
    ["/.well-known/openid-configuration/mcp", "openid_configuration"],
    ["/mcp/.well-known/openid-configuration", "openid_configuration"],
    ["/.WELL-KNOWN/OAuth-Protected-Resource", "protected_resource"],
  ])("%s is %s", (path, doc) => {
    expect(metadataDocumentFor(path)).toBe(doc);
  });

  it.each([
    "/.well-known/security.txt",
    "/.well-known/oauth-protected-resourceX",
    "/mcp",
    "/dashboard",
    "/.well-known",
  ])("%s is none of them", (path) => {
    expect(metadataDocumentFor(path)).toBeNull();
  });
});

describe("mcp_metadata_read", () => {
  it("a served protected-resource document is found, with the user agent and the peer's keys, never the IP", async () => {
    const res = await read("/.well-known/oauth-protected-resource");
    expect(res.status).toBe(200);
    const [e] = events("mcp_metadata_read");
    const keys = discoveryKeys(
      { headers: { "cf-connecting-ip": "203.0.113.9", "user-agent": "claude-code/2.1.0" }, socket: {} } as unknown as Request,
      SALT
    );
    expect(e.distinctId).toBe(keys.discovery_id);
    expect(e.properties).toMatchObject({
      document: "protected_resource",
      found: true,
      status: 200,
      form: "bare",
      user_agent: "claude-code/2.1.0",
      discovery_id: keys.discovery_id,
      peer_hash: keys.peer_hash,
      $process_person_profile: false,
    });
    expect(JSON.stringify(e)).not.toContain("203.0.113");
  });

  it("a served authorization-server document is found", async () => {
    await read("/.well-known/oauth-authorization-server");
    expect(events("mcp_metadata_read")[0].properties).toMatchObject({ document: "authorization_server", found: true });
  });

  it.each([
    ["/.well-known/oauth-protected-resource/mcp", "protected_resource", "suffix_mcp"],
    ["/.well-known/oauth-authorization-server/mcp", "authorization_server", "suffix_mcp"],
    ["/.well-known/openid-configuration", "openid_configuration", "bare"],
  ])("%s, which 404s today, is recorded as not found", async (path, doc, form) => {
    const res = await read(path);
    expect(res.status).toBe(404);
    expect(events("mcp_metadata_read")[0].properties).toMatchObject({ document: doc, found: false, status: 404, form });
  });

  it("records the form of the path and never the caller's text after the document name", async () => {
    await read("/.well-known/oauth-protected-resource/some-caller-text-here");
    const props = events("mcp_metadata_read")[0].properties;
    expect(props.form).toBe("suffix_other");
    expect(JSON.stringify(props)).not.toContain("some-caller-text-here");
  });

  it("cuts a long user agent short", async () => {
    await read("/.well-known/oauth-protected-resource", "203.0.113.10", `agent/${"x".repeat(400)}`);
    const ua = events("mcp_metadata_read")[0].properties.user_agent as string;
    expect([...ua].length).toBeLessThanOrEqual(120);
  });

  it("records nothing for a path that is not one of the documents", async () => {
    const res = await fetch(`${base}/.well-known/security.txt`);
    await res.text();
    await new Promise((r) => setTimeout(r, 20));
    expect(events("mcp_metadata_read")).toHaveLength(0);
  });

  it(`a flood from one address is at most ${METADATA_READ_EVENTS_PER_MINUTE} events a minute, and another address still counts`, async () => {
    for (let i = 0; i < METADATA_READ_EVENTS_PER_MINUTE + 5; i++) {
      const res = await fetch(`${base}/.well-known/oauth-protected-resource`, { headers: { "cf-connecting-ip": "198.51.100.1" } });
      await res.text();
    }
    await new Promise((r) => setTimeout(r, 20));
    expect(events("mcp_metadata_read")).toHaveLength(METADATA_READ_EVENTS_PER_MINUTE);

    await read("/.well-known/oauth-protected-resource", "198.51.100.2");
    expect(events("mcp_metadata_read")).toHaveLength(METADATA_READ_EVENTS_PER_MINUTE + 1);

    // The next minute, the first address counts again.
    now += 61_000;
    capture.mockClear();
    await read("/.well-known/oauth-protected-resource", "198.51.100.1");
    expect(events("mcp_metadata_read")).toHaveLength(1);
  });
});

function req(ip = "203.0.113.7", ua = "Mozilla/5.0"): Request {
  return { headers: { "cf-connecting-ip": ip, "user-agent": ua }, socket: {} } as unknown as Request;
}

describe("the refusal events never throw into an OAuth step", () => {
  it("registration and authorize refusals swallow a failing capture", () => {
    capture.mockImplementationOnce(() => {
      throw new Error("posthog down");
    });
    expect(() => trackRegistrationRefused(req(), SALT, { reason: "redirect_uris_missing", clientName: null })).not.toThrow();
    capture.mockImplementationOnce(() => {
      throw new Error("posthog down");
    });
    expect(() => trackOauthRefused(req(), SALT, { step: "authorize", reason: "unknown_client" })).not.toThrow();
  });

  it("an authorize refusal names no client it could not find", () => {
    trackOauthRefused(req(), SALT, { step: "authorize", reason: "unknown_client" });
    const [e] = events("mcp_oauth_refused");
    expect(e.properties).toMatchObject({ step: "authorize", reason: "unknown_client", client_id: null, client_name: null });
    expect(e.properties.$process_person_profile).toBe(false);
    expect(JSON.stringify(e)).not.toContain("203.0.113");
  });
});
