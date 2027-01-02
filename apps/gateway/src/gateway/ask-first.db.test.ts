/**
 * "Ask me first" from end to end: the real database, dispatch, store, and
 * page. Only Google is a stand-in, and what reaches it is what is counted: a
 * call that waits reaches nothing, and an approved one reaches it once.
 *
 * Gated on a Docker daemon the way the other db suites are.
 */
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import cookieParser from "cookie-parser";
import express from "express";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mcpServers, tools, users, type Database } from "@datatorag-mcp/db";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { getTestDb, insertTestUser, isDockerAvailable, stopTestDb } from "../test-utils/db";
import { signIn } from "../test-utils/mcp-app";

const trackToolCall = vi.fn().mockResolvedValue(undefined);
vi.mock("./track", async (orig) => ({
  ...(await orig<typeof import("./track")>()),
  trackToolCall: (...a: unknown[]) => trackToolCall(...a),
}));
const capture = vi.fn();
vi.mock("../lib/posthog-server", () => ({ getPosthog: () => ({ capture }), shutdownPosthog: vi.fn() }));
vi.mock("../lib/slack", () => ({ sendSlack: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../lib/brevo", () => ({ isInternalEmail: () => false }));
const ME = "ada@example.com";
let account = ME;
vi.mock("./service-token", async (orig) => ({
  ...(await orig<typeof import("./service-token")>()),
  resolveServiceToken: async () => ({ token: "token-fixture", accountEmail: account, scopes: null }),
}));
const google = vi.fn();
vi.mock("./user-tools", async (orig) => ({
  ...(await orig<typeof import("./user-tools")>()),
  callPluginToolOnce: (...a: unknown[]) => google(...a),
}));
const crossFile = vi.fn();
vi.mock("./file-crossing", async (orig) => ({
  ...(await orig<typeof import("./file-crossing")>()),
  crossFile: (...a: unknown[]) => crossFile(...a),
}));
let settingFails = false;
vi.mock("./ask-first-setting", async (orig) => {
  const actual = await orig<typeof import("./ask-first-setting")>();
  return {
    ...actual,
    asksFirst: async (...a: Parameters<typeof actual.asksFirst>) => {
      if (settingFails) throw new Error("database down");
      return actual.asksFirst(...a);
    },
  };
});
let switchOn = true;
vi.mock("@datatorag-mcp/config", async (orig) => ({
  ...(await orig<typeof import("@datatorag-mcp/config")>()),
  getEnv: () => ({ ASK_FIRST: switchOn }),
}));

const { createMcpServer } = await import("./mcp-server");
const { createApproveRouter } = await import("./approve-route");
const { resetHeldCalls } = await import("./held-calls");
const { trackHeldCallAnswered } = await import("./track");
const { ASK_FIRST_COPY } = await import("./ask-first");
const { GENERIC_ERROR_MESSAGE } = await import("../lib/errors");

const answer = (value: unknown) => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
const MAIL = { to: "bo@example.net", subject: "Plan", body: "The secret body" };
const TOOLS = ["gmail_send", "gmail_reply", "gmail_send_draft", "drive_share_file", "gws_run"];

describe.skipIf(!isDockerAvailable())("Ask me first (real Postgres)", () => {
  let db: Database;
  let userId: string;
  let http: Server;
  let base: string;
  let session: string;

  beforeAll(async () => {
    db = await getTestDb();
    userId = await insertTestUser(db);
    const [server] = await db
      .insert(mcpServers)
      .values({ slug: "gws-mcp", name: "Google", containerPort: 40950, status: "active" })
      .returning({ id: mcpServers.id });
    await db.insert(tools).values(TOOLS.map((name) => ({ mcpServerId: server.id, name, namespacedName: `gws-mcp__${name}` })));
    session = await signIn(db, userId, { clientId: "web" });

    const app = express();
    app.use(cookieParser());
    http = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => http.once("listening", resolve));
    base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
    app.use(createApproveRouter(db, { baseUrl: base, onAnswer: (id, a) => void trackHeldCallAnswered(id, a) }));
  }, 120_000);
  afterAll(async () => {
    await new Promise<void>((resolve) => http.close(() => resolve()));
    await stopTestDb();
  });
  beforeEach(async () => {
    vi.clearAllMocks();
    resetHeldCalls();
    switchOn = true;
    settingFails = false;
    account = ME;
    google.mockResolvedValue(answer({ id: "sent" }));
    crossFile.mockResolvedValue(answer({ id: "sent with a file" }));
    await db.update(users).set({ askFirst: "on" }).where(eq(users.id, userId));
  });

  type Called = { isError?: boolean; content: { text: string }[]; structuredContent?: { approval_url?: string } };
  async function call(tool: string, args: Record<string, unknown>, opts: Parameters<typeof createMcpServer>[3] = {}): Promise<Called> {
    const server = createMcpServer(userId, db, { acquire: vi.fn(), release: vi.fn() } as never, { baseUrl: base, ...opts });
    const client = new Client({ name: "Some Client", version: "0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    await client.connect(ct);
    const result = await client.callTool({ name: `gws-mcp__${tool}`, arguments: args });
    await client.close();
    return result as Called;
  }
  const sent = (tool: string) => google.mock.calls.filter(([c]) => c.toolName === tool).length;
  const urlOf = (r: Called) => r.structuredContent?.approval_url ?? "";
  const open = (url: string, cookie: string | null = session) =>
    fetch(url, { redirect: "manual", headers: cookie ? { cookie: `dtrmcp_session=${cookie}` } : {} });
  const press = (url: string, which: "yes" | "no", headers: Record<string, string> = { origin: base }, cookie: string | null = session) =>
    fetch(`${url}/${which}`, { method: "POST", redirect: "manual", headers: { ...headers, ...(cookie ? { cookie: `dtrmcp_session=${cookie}` } : {}) } });

  it("sends nothing until the user says yes, then once", async () => {
    const held = await call("gmail_send", MAIL);
    expect(held.isError).toBe(true);
    expect(held.content[0].text).toBe(ASK_FIRST_COPY.waiting(urlOf(held)));
    expect(google).not.toHaveBeenCalled();

    const page = await (await open(urlOf(held))).text();
    for (const text of ["Send an email", "Some Client", ME, "bo@example.net", "The secret body"]) expect(page).toContain(text);

    expect((await press(urlOf(held), "yes")).status).toBe(200);
    expect(google).not.toHaveBeenCalled();
    expect((await call("gmail_send", MAIL)).isError).toBeFalsy();
    expect(sent("gmail_send")).toBe(1);

    expect(urlOf(await call("gmail_send", MAIL))).not.toBe("");
    expect(sent("gmail_send")).toBe(1);
  });

  it("does not let an approved mail go to somebody else, with other words, or from another account", async () => {
    await press(urlOf(await call("gmail_send", MAIL)), "yes");
    expect((await call("gmail_send", { ...MAIL, to: "eve@example.net" })).isError).toBe(true);
    expect((await call("gmail_send", { ...MAIL, bcc: "eve@example.net" })).isError).toBe(true);
    expect((await call("gmail_send", { ...MAIL, body: "Other words" })).isError).toBe(true);
    account = "work@example.com";
    expect((await call("gmail_send", MAIL)).isError).toBe(true);
    expect(google).not.toHaveBeenCalled();
  });

  it("sends nothing after a no, and says so", async () => {
    await press(urlOf(await call("gmail_send", MAIL)), "no");
    expect((await call("gmail_send", MAIL)).content[0].text).toBe(ASK_FIRST_COPY.denied);
    expect(google).not.toHaveBeenCalled();
  });

  describe("the link alone approves nothing", () => {
    it.each([
      ["no session", null, { origin: "self" }],
      ["another site's page", "session", { origin: "https://evil.example" }],
      ["a request that does not say where it is from", "session", {}],
    ])("with %s", async (_what, who, headers) => {
      const url = urlOf(await call("gmail_send", MAIL));
      const from = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, v === "self" ? base : v])) as Record<string, string>;
      expect((await press(url, "yes", from, who ? session : null)).status).toBeGreaterThanOrEqual(400);
      expect((await call("gmail_send", MAIL)).isError).toBe(true);
      expect(google).not.toHaveBeenCalled();
    });

    it("nor with the session of somebody else, who is not told what it is", async () => {
      const other = await signIn(db, await insertTestUser(db), { clientId: "web" });
      const url = urlOf(await call("gmail_send", MAIL));
      const page = await open(url, other);
      expect(page.status).toBe(410);
      expect(await page.text()).not.toContain("bo@example.net");
      expect((await press(url, "yes", undefined, other)).status).toBe(410);
      expect((await call("gmail_send", MAIL)).isError).toBe(true);
    });

    it("nor with the client's own bearer as the cookie", async () => {
      const bearer = await signIn(db, userId, { clientId: "some-mcp-client" });
      const url = urlOf(await call("gmail_send", MAIL));
      expect((await press(url, "yes", undefined, bearer)).status).toBe(410);
      expect((await call("gmail_send", MAIL)).isError).toBe(true);
    });

    it("opening it answers nothing, and without a session it asks for a sign-in", async () => {
      const url = urlOf(await call("gmail_send", MAIL));
      await open(url);
      expect((await call("gmail_send", MAIL)).isError).toBe(true);
      const redirect = await open(url, null);
      expect(redirect.headers.get("location")).toBe(`/auth/google?next=${encodeURIComponent(new URL(url).pathname)}`);
    });
  });

  it("holds a mail that carries a file, before the file is read", async () => {
    const mail = { ...MAIL, attachments: [{ type: "gmail_message", message_id: "m" }] };
    const held = await call("gmail_send", mail);
    expect(held.isError).toBe(true);
    expect(crossFile).not.toHaveBeenCalled();
    await press(urlOf(held), "yes");
    await call("gmail_send", mail);
    expect(crossFile).toHaveBeenCalledTimes(1);
  });

  describe("a stored draft", () => {
    // Gmail issues an attachment's id anew on every read.
    let reads = 0;
    const draft = (body: string) => ({
      draft_id: "d",
      message_id: `m-${body}`,
      to: "bo@example.net",
      subject: "Plan",
      body,
      attachments: [{ part_id: "1", filename: "plan.pdf", attachmentId: `a-${reads++}`, size: 9 }],
    });
    const googleHolds = (body: string) =>
      google.mockImplementation(async ({ toolName }) => answer(toolName === "gmail_get_draft" ? draft(body) : { id: "sent" }));

    it("is shown, and a yes does not cover a draft changed since", async () => {
      googleHolds("first words");
      const held = await call("gmail_send_draft", { draft_id: "d" });
      const page = await (await open(urlOf(held))).text();
      expect(page).toContain("bo@example.net");
      expect(page).toContain("first words");
      expect(page).toContain("plan.pdf");
      await press(urlOf(held), "yes");

      googleHolds("other words");
      expect((await call("gmail_send_draft", { draft_id: "d" })).isError).toBe(true);
      expect(sent("gmail_send_draft")).toBe(0);

      googleHolds("first words");
      expect((await call("gmail_send_draft", { draft_id: "d" })).isError).toBeFalsy();
      expect(sent("gmail_send_draft")).toBe(1);
    });

    it("that cannot be read cannot be approved", async () => {
      google.mockResolvedValue({ isError: true, content: [{ type: "text", text: "no such draft" }] });
      const held = await call("gmail_send_draft", { draft_id: "d" });
      expect(held.content[0].text).toBe(ASK_FIRST_COPY.unreadable);
      expect(sent("gmail_send_draft")).toBe(0);
    });
  });

  describe("a Drive file that goes out with a mail", () => {
    const file = (modifiedTime: string) =>
      google.mockImplementation(async ({ toolName }) => answer(toolName === "drive_get_file" ? { id: "f", name: "Budget.xlsx", modifiedTime } : { id: "sent" }));

    it.each([
      ["by its id", ["f"], () => sent("gmail_send")],
      ["as an export", [{ file_id: "f", as: "pdf" }], () => sent("gmail_send")],
      ["as a reference", [{ type: "drive_file", file_id: "f" }], () => crossFile.mock.calls.length],
    ])("%s is named, and a yes does not cover it changed since", async (_how, attachments, went) => {
      file("monday");
      const held = await call("gmail_send", { ...MAIL, attachments });
      expect(await (await open(urlOf(held))).text()).toContain("Budget.xlsx");
      await press(urlOf(held), "yes");

      file("tuesday");
      expect((await call("gmail_send", { ...MAIL, attachments })).isError).toBe(true);
      expect(went()).toBe(0);

      file("monday");
      expect((await call("gmail_send", { ...MAIL, attachments })).isError).toBeFalsy();
      expect(went()).toBe(1);
    });

    it("that cannot be read cannot be approved", async () => {
      google.mockResolvedValue({ isError: true, content: [{ type: "text", text: "not found" }] });
      expect((await call("gmail_send", { ...MAIL, attachments: ["f"] })).content[0].text).toBe(ASK_FIRST_COPY.unreadable);
    });
  });

  it("does not put a reply to the user that does not say who it goes to", async () => {
    const reply = { message_id: "m", body: "x" };
    expect((await call("gmail_reply", reply)).content[0].text).toBe(ASK_FIRST_COPY["reply-recipients"]);
    const held = await call("gmail_reply", { ...reply, expected_to: "bo@example.net" });
    expect(await (await open(urlOf(held))).text()).toContain("bo@example.net");
  });

  it("names the file a share is for, and still asks when its name cannot be read", async () => {
    const share = { file_id: "f", email: "bo@example.net", role: "reader" };
    google.mockResolvedValue(answer({ name: "Salaries 2027", mimeType: "x" }));
    expect(await (await open(urlOf(await call("drive_share_file", share)))).text()).toContain("Salaries 2027");
    resetHeldCalls();
    google.mockRejectedValue(new Error("down"));
    expect(await (await open(urlOf(await call("drive_share_file", share)))).text()).toContain("It could not be read.");
    expect(sent("drive_share_file")).toBe(0);
  });

  it("escapes what a stranger wrote, and shows characters that draw nothing", async () => {
    const held = await call("gmail_send", { ...MAIL, subject: '<img src=x onerror="a()">', body: "pay\u202e\u{e0041}" });
    const page = await (await open(urlOf(held))).text();
    expect(page).not.toContain("<img");
    expect(page).toContain("pay[hidden character][hidden character]");
  });

  describe("who is not asked", () => {
    it.each([
      ["a user who did not turn it on", async () => void (await db.update(users).set({ askFirst: "off" }).where(eq(users.id, userId))), {}, MAIL],
      ["anybody, while the switch is off", async () => void (switchOn = false), {}, MAIL],
      ["the dashboard agent", async () => undefined, { surface: "agent" as const }, MAIL],
      ["a mail to the user's own address", async () => undefined, {}, { ...MAIL, to: "OWN" }],
    ])("%s", async (_what, before, opts, args) => {
      await before();
      const [me] = await db.select({ email: users.email }).from(users).where(eq(users.id, userId));
      expect((await call("gmail_send", args.to === "OWN" ? { ...args, to: me.email } : args, opts)).isError).toBeFalsy();
      expect(sent("gmail_send")).toBe(1);
    });
  });

  it("sends nothing when the setting cannot be read", async () => {
    settingFails = true;
    expect((await call("gmail_send", MAIL)).content[0].text).toBe(GENERIC_ERROR_MESSAGE);
    expect(google).not.toHaveBeenCalled();
  });

  it("is not metered, and no event or log holds any of the call", async () => {
    const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "warn"), vi.spyOn(console, "error")];
    await press(urlOf(await call("gmail_send", MAIL)), "yes");
    expect(trackToolCall.mock.calls.at(-1)?.[1].outcome).toMatchObject({ isError: true, heldForUser: true });
    expect(capture.mock.calls.map(([e]) => [e.event, e.properties])).toEqual([
      ["call_held_for_user", { tool: "gws-mcp__gmail_send" }],
      ["held_call_answered", { tool: "gws-mcp__gmail_send", approved: true }],
    ]);
    const written = JSON.stringify([trackToolCall.mock.calls.map(([, props]) => props), capture.mock.calls, logs.flatMap((l) => l.mock.calls)]);
    for (const secret of ["bo@example.net", "The secret body", '"Plan"']) expect(written).not.toContain(secret);
  });
});
