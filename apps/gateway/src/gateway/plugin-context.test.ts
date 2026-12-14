/**
 * SCRUM-471: what a plugin is handed beside its token. PostHog is handed the
 * regional host and the one project its connection was granted; Google (GWS
 * step 1) the address of the account the call runs as and, when the call
 * named none, how many other Google accounts are connected. Every other
 * plugin gets the token alone, exactly as before, and no context header can
 * replace the token.
 */
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { pluginContextHeaders } from "./service-token";
import { callPluginToolOnce } from "./user-tools";

describe("pluginContextHeaders", () => {
  const saved = process.env.POSTHOG_CONNECTOR_BASE_URL;
  afterEach(() => {
    if (saved === undefined) delete process.env.POSTHOG_CONNECTOR_BASE_URL;
    else process.env.POSTHOG_CONNECTOR_BASE_URL = saved;
  });

  it("is empty for a service that declares none", async () => {
    for (const service of ["atlassian", "notion", "brevo", "slack"]) {
      expect(await pluginContextHeaders(service, { externalAccountId: "ws-1", accountEmail: "a@example.com" })).toEqual({});
    }
  });

  it("hands PostHog the configured host and the account's project", async () => {
    delete process.env.POSTHOG_CONNECTOR_BASE_URL;
    expect(await pluginContextHeaders("posthog", { externalAccountId: "42" })).toEqual({
      "X-PostHog-Host": "https://us.posthog.com",
      "X-PostHog-Project": "42",
    });
    process.env.POSTHOG_CONNECTOR_BASE_URL = "https://eu.posthog.com";
    expect((await pluginContextHeaders("posthog", { externalAccountId: "42" }))["X-PostHog-Host"]).toBe("https://eu.posthog.com");
  });

  it("sends no project for an account without one, so the plugin refuses", async () => {
    expect(await pluginContextHeaders("posthog", {})).not.toHaveProperty("X-PostHog-Project");
    expect(await pluginContextHeaders("posthog", null)).not.toHaveProperty("X-PostHog-Project");
  });
});

describe("pluginContextHeaders for Google: the account the call runs as (GWS step 1)", () => {
  const counted = (n: number) => vi.fn(async () => n);

  it("carries the resolved address, and counts nothing when the call named an account", async () => {
    const connectedAccounts = counted(3);
    expect(
      await pluginContextHeaders("google-workspace", { accountEmail: "work@example.com" }, { accountNamed: true, connectedAccounts })
    ).toEqual({ "X-DataToRAG-Account": "work%40example.com" });
    expect(connectedAccounts).not.toHaveBeenCalled();
  });

  it("with no account named, says how many OTHER Google accounts are connected", async () => {
    expect(
      await pluginContextHeaders("google-workspace", { accountEmail: "work@example.com" }, { accountNamed: false, connectedAccounts: counted(3) })
    ).toEqual({ "X-DataToRAG-Account": "work%40example.com", "X-DataToRAG-Other-Accounts": "2" });
  });

  it("with no account named and only the one connected, sends the address alone", async () => {
    expect(
      await pluginContextHeaders("google-workspace", { accountEmail: "work@example.com" }, { accountNamed: false, connectedAccounts: counted(1) })
    ).toEqual({ "X-DataToRAG-Account": "work%40example.com" });
  });

  it("sends nothing for a legacy connection with no account row, and counts nothing", async () => {
    const connectedAccounts = counted(2);
    expect(await pluginContextHeaders("google-workspace", { accountEmail: null }, { accountNamed: false, connectedAccounts })).toEqual({});
    expect(connectedAccounts).not.toHaveBeenCalled();
  });

  it("percent-encodes an address a header could not carry as it is", async () => {
    const headers = await pluginContextHeaders("google-workspace", { accountEmail: "jürgen@example.com" }, { accountNamed: true, connectedAccounts: counted(1) });
    expect(headers["X-DataToRAG-Account"]).toBe("j%C3%BCrgen%40example.com");
  });

  it("a failed count sends the address alone, never fails the call", async () => {
    const connectedAccounts = vi.fn(async () => {
      throw new Error("db down");
    });
    expect(
      await pluginContextHeaders("google-workspace", { accountEmail: "work@example.com" }, { accountNamed: false, connectedAccounts })
    ).toEqual({ "X-DataToRAG-Account": "work%40example.com" });
  });
});

describe("callPluginToolOnce", () => {
  let server: Server;
  let url: string;
  let seen: IncomingHttpHeaders[] = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      seen.push(req.headers);
      res.writeHead(400, { "Content-Type": "application/json" }).end("{}");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address();
    if (typeof addr === "string" || addr === null) throw new Error("no port");
    url = `http://127.0.0.1:${addr.port}/mcp`;
  });
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });
  afterEach(() => {
    seen = [];
  });

  const call = (contextHeaders?: Record<string, string>) =>
    callPluginToolOnce({ serverUrl: url, userToken: "the-token", toolName: "t", args: {}, clientName: "test", contextHeaders }).catch(
      () => undefined
    );

  it("sends the context headers beside the token", async () => {
    await call({ "X-PostHog-Host": "https://us.posthog.com", "X-PostHog-Project": "42" });
    expect(seen[0]).toMatchObject({ "x-user-token": "the-token", "x-posthog-host": "https://us.posthog.com", "x-posthog-project": "42" });
  });

  it("never lets a context header replace the token", async () => {
    await call({ "X-User-Token": "not-the-token" });
    expect(seen[0]["x-user-token"]).toBe("the-token");
  });

  it("sends the token alone when there is no context", async () => {
    await call();
    expect(Object.keys(seen[0]).filter((h) => h.startsWith("x-"))).toEqual(["x-user-token"]);
  });
});
