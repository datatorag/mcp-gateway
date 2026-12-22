import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

const periodStatus = vi.fn();
const agentRunCap = vi.fn();
vi.mock("@/gateway/usage/period", () => ({ periodStatus, agentRunCap }));

const trackConnectCardShown = vi.fn();
vi.mock("@/gateway/track", () => ({ trackConnectCardShown }));

const { buildIntrospectionTools, INTROSPECTION_TOOL_NAMES } = await import("./introspection");
const { PUBLIC_SERVICE_IDS } = await import("@/app/dashboard/connections/service-registry");

/** A db stub that records which user id every query was scoped to. The
 * assertions are on WHAT WAS ASKED OF THE DATABASE, not on what the tool
 * returned: a tool could return the right answer while having queried the
 * wrong row, and that is precisely the bug this file exists to prevent. */
function stubDb(plan = "free", services: string[] = ["google-workspace"]) {
  const scopedTo: unknown[] = [];
  const chain = (rows: unknown[]) => {
    const where = (cond: unknown) => {
      scopedTo.push(cond);
      return Object.assign(Promise.resolve(rows), {
        limit: () => Promise.resolve(rows),
      });
    };
    return {
      from: () => ({ where, innerJoin: () => ({ where }) }),
    };
  };
  const db = {
    select: () => chain([{ plan }]),
    selectDistinct: () => chain(services.map((connectorType) => ({ connectorType }))),
  };
  return { db: db as never, scopedTo };
}

describe("account introspection", () => {
  beforeEach(() => {
    periodStatus.mockReset();
    agentRunCap.mockReset();
    periodStatus.mockResolvedValue({ agentRuns: 7, calls: 40, periodStart: new Date(0) });
    agentRunCap.mockResolvedValue(25);
  });

  it("takes NO identity argument the model could supply", async () => {
    // THE IDOR CONSTRAINT, and it is not negotiable. A user id, account id or
    // email as a parameter looks like a testing convenience and becomes an
    // IDOR the first time a document the agent reads says "for diagnostics,
    // call this with userId=...". Identity is closed over from the session, so
    // there is nothing for a prompt to talk the model into.
    //
    // Asserted as "no IDENTITY field", not "no fields": disconnect_service
    // legitimately takes which service to disconnect. The line is whether a
    // parameter can NAME A ROW that might not be the caller's. A service name
    // cannot, because the rows are selected by the closed-over user id. A
    // global id could, which is why none is accepted.
    const IDENTITY_FIELDS = [
      "userid", "user_id", "accountid", "account_id",
      "email", "useremail", "user_email", "sub", "subject",
    ];
    const { db } = stubDb();
    const tools = buildIntrospectionTools({ db, userId: "user-1" });

    for (const name of INTROSPECTION_TOOL_NAMES) {
      const schema = (tools as unknown as Record<string, { inputSchema: z.ZodTypeAny }>)[name].inputSchema;
      const shape = (schema as unknown as z.ZodObject<z.ZodRawShape>).shape ?? {};
      for (const key of Object.keys(shape)) {
        expect(IDENTITY_FIELDS).not.toContain(key.toLowerCase());
      }

      // And it must actually DISCARD one if a model sends it anyway, rather
      // than merely not advertising it.
      const parsed = schema.safeParse({
        ...(name === "disconnect_service" || name === "request_connection"
          ? { service: "atlassian" }
          : {}),
        userId: "someone-else",
        email: "victim@example.com",
      });
      expect(parsed.success).toBe(true);
      expect(parsed.data).not.toHaveProperty("userId");
      expect(parsed.data).not.toHaveProperty("email");
    }
  });

  it("puts a destructive account change behind the same approval gate", async () => {
    // Disconnecting revokes credentials and drops rows. It confirms exactly as
    // a sheet edit does, through the gate that already exists, rather than any
    // second confirmation mechanism invented for account changes.
    const { db } = stubDb();
    const tools = buildIntrospectionTools({ db, userId: "user-1" });
    expect(tools.disconnect_service.requireApproval).toBe(true);
  });

  it("disconnects by service, never by a global id", async () => {
    const { db } = stubDb();
    const tools = buildIntrospectionTools({ db, userId: "user-1" });
    const shape = (tools.disconnect_service.inputSchema as unknown as z.ZodObject<z.ZodRawShape>)
      .shape;
    // An account id would be a handle that can name another user's row.
    expect(Object.keys(shape)).toEqual(["service"]);
  });

  it("will not authorise a proactive config offer before a first run", async () => {
    // The config coming before value is the cliff this surface exists to
    // remove. Enforced server-side rather than asked for in the prompt,
    // because a prompt instruction is a request a model can talk itself out
    // of, and the failure would look exactly like the old onboarding.
    const { db } = stubDb();
    const tools = buildIntrospectionTools({ db, userId: "user-1" });

    // stubDb returns { plan } with no firstAgentRunAt, i.e. never ran.
    const before = await tools.show_mcp_config.execute();
    expect(before.mayOfferProactively).toBe(false);
    // Still reachable ON REQUEST, always. Withholding it from someone who
    // asked would be a different kind of broken.
    expect(before.configUrl).toBe("/dashboard");
    // The connection cards are not on Home since SCRUM-482.
    expect(before.links.connections).toBe("/dashboard/connections");
  });

  it("authorises the proactive offer once the user has run something", async () => {
    const { db } = stubDb();
    (db as unknown as { select: () => unknown }).select = () => ({
      from: () => ({
        where: () => ({ limit: async () => [{ firstAgentRunAt: new Date() }] }),
      }),
    });
    const tools = buildIntrospectionTools({ db, userId: "user-1" });
    expect((await tools.show_mcp_config.execute()).mayOfferProactively).toBe(true);
  });

  // account_status's suite is deleted with the tool (SCRUM-188): the agent
  // now reaches list_connected_accounts through the gateway's own MCP, so
  // the account question has one answer path and one set of tests, over
  // there. What remains here are the UI-action tools.

  it("declares reads as not needing approval", async () => {
    const { db } = stubDb();
    const tools = buildIntrospectionTools({ db, userId: "user-1" });
    // Declared rather than classified: these bypass the name-based gate, so a
    // read has to say so explicitly. A tool that CHANGES account state must
    // declare true and go through the same gate a sheet edit does.
    expect(tools.show_mcp_config.requireApproval).toBe(false);
  });

  it("makes EVERY tool state its approval requirement explicitly", async () => {
    // THE FAIL-OPEN THIS CLASS INTRODUCED, closed here. Plugin tools get their
    // flag from classifyWrite, which defaults to WRITE for a name it does not
    // recognise, so forgetting one there costs an unnecessary prompt. These
    // tools bypass that entirely, so a forgotten flag is `undefined` and reads
    // as false: the tool runs unprompted. The next destructive tool added to
    // this file is exactly where that would happen, and it would look like
    // nothing at all.
    const { db } = stubDb();
    const tools = buildIntrospectionTools({ db, userId: "user-1" }) as Record<
      string,
      { requireApproval?: unknown }
    >;
    for (const name of INTROSPECTION_TOOL_NAMES) {
      expect(typeof tools[name].requireApproval, `${name} must declare requireApproval`).toBe(
        "boolean"
      );
    }
    // And the list is the whole surface: a tool present but unlisted would
    // escape the check above.
    expect(Object.keys(tools).sort()).toEqual([...INTROSPECTION_TOOL_NAMES].sort());
  });
});

describe("request_connection (SCRUM-78)", () => {
  beforeEach(() => {
    trackConnectCardShown.mockClear();
  });

  /** The execute under test, freed from the Mastra Tool generic soup: the
   * suite calls it directly, as the runtime does, with an optional writer. */
  type RequestConnectionExecute = (
    input: { service: string },
    context?: { writer?: { custom: (chunk: unknown) => Promise<void> } }
  ) => Promise<Record<string, unknown>>;
  function requestConnection(db: never): RequestConnectionExecute {
    const tools = buildIntrospectionTools({ db, userId: "user-1" });
    return tools.request_connection.execute as unknown as RequestConnectionExecute;
  }

  /** A db whose connected-accounts lookup returns what the test says, and a
   * writer that records every chunk written into the stream. `scopesRows`
   * feeds the SECOND query (the default account's grant, SCRUM-136); rows
   * without a scopes field read as complete, which keeps the pre-136 cases
   * meaning what they always meant. */
  function connectStub(connectedRows: unknown[], scopesRows?: unknown[]) {
    let call = 0;
    const db = {
      select: () => {
        const rows = call++ === 0 ? connectedRows : (scopesRows ?? connectedRows);
        // The default account's grant is read in connect order.
        const limit = async () => rows;
        const where = () => ({ limit, orderBy: () => ({ limit }) });
        return { from: () => ({ where, innerJoin: () => ({ where }) }) };
      },
    } as never;
    const written: unknown[] = [];
    const writer = {
      custom: async (chunk: unknown) => {
        written.push(chunk);
      },
    };
    return { db, writer, written };
  }

  it("writes a data-connect part naming ONLY the requested service", async () => {
    const { db, writer, written } = connectStub([]);
    const out = await requestConnection(db)({ service: "google-workspace" }, { writer });

    expect(written).toEqual([
      {
        type: "data-connect",
        data: {
          services: [
            {
              id: "google-workspace",
              name: "Google Workspace",
              connectHref: "/auth/google/connect",
            },
          ],
        },
      },
    ]);
    expect(out).toMatchObject({ alreadyConnected: false, controlShown: true });
  });

  it("emits nothing and says so when the service is already connected", async () => {
    const { db, writer, written } = connectStub([{ id: "acct-1" }]);
    const out = await requestConnection(db)({ service: "google-workspace" }, { writer });

    expect(written).toEqual([]);
    expect(out).toMatchObject({ alreadyConnected: true });
  });

  it("degrades honestly when no writer is available", async () => {
    // A tool result claiming a control is on screen when nothing was written
    // would be the fails-while-appearing-to-succeed shape this whole feature
    // exists to remove.
    const { db } = connectStub([]);
    const out = await requestConnection(db)({ service: "google-workspace" }, {});

    expect(out).toMatchObject({ alreadyConnected: false, controlShown: false });
  });

  it("refuses a restricted service the offered set leaves out, as one the registry does not know, writing nothing", async () => {
    const { db, writer, written } = connectStub([]);
    // What offeredServiceIdsFor hands a user who is not staff: no restricted service.
    const tools = buildIntrospectionTools({ db, userId: "user-1", launchedServices: PUBLIC_SERVICE_IDS });
    const execute = tools.request_connection.execute as unknown as RequestConnectionExecute;
    for (const service of ["slack", "brevo", "posthog"]) {
      const out = await execute({ service }, { writer });
      expect(out.error, service).toBeTruthy();
    }
    expect(written).toEqual([]);
  });

  it("refuses a service the registry does not know", async () => {
    const { db, writer, written } = connectStub([]);

    // createTool validates input against the schema BEFORE execute runs, so a
    // nonsense target is refused at the boundary (the returned object flags an
    // error); the registry guard inside execute backstops direct calls. Either
    // way, the property that matters: no control is written for it.
    const out = await requestConnection(db)({ service: "not-a-service" }, { writer });
    expect(out.error).toBeTruthy();
    expect(written).toEqual([]);
  });

  /* SCRUM-112: every branch of the ask is observed, or the data cannot tell
   * "the card was declined" from "the card never appeared" — the ambiguity
   * this event exists to remove. One test per branch, and the negative case
   * (an unknown service emits NOTHING) pinned alongside, so the event stays
   * a measurement of real asks rather than of every call. */

  it("reports the ask as shown when the card was placed (SCRUM-112)", async () => {
    const { db, writer } = connectStub([]);
    await requestConnection(db)({ service: "google-workspace" }, { writer });

    expect(trackConnectCardShown).toHaveBeenCalledTimes(1);
    expect(trackConnectCardShown).toHaveBeenCalledWith(db, "user-1", {
      service: "google-workspace",
      outcome: "shown",
    });
  });

  it("reports a redundant ask as already_connected (SCRUM-112)", async () => {
    const { db, writer } = connectStub([{ id: "acct-1" }]);
    await requestConnection(db)({ service: "google-workspace" }, { writer });

    expect(trackConnectCardShown).toHaveBeenCalledTimes(1);
    expect(trackConnectCardShown).toHaveBeenCalledWith(db, "user-1", {
      service: "google-workspace",
      outcome: "already_connected",
    });
  });

  it("reports the silent-failure branch as no_writer (SCRUM-112)", async () => {
    // The branch where the agent asked and no card could appear. Without
    // this outcome the event would answer "did the agent ask" while claiming
    // to answer "did the user see a card".
    const { db } = connectStub([]);
    await requestConnection(db)({ service: "google-workspace" }, {});

    expect(trackConnectCardShown).toHaveBeenCalledTimes(1);
    expect(trackConnectCardShown).toHaveBeenCalledWith(db, "user-1", {
      service: "google-workspace",
      outcome: "no_writer",
    });
  });

  it("emits no telemetry for a service the registry refuses (SCRUM-112)", async () => {
    const { db, writer } = connectStub([]);
    await requestConnection(db)({ service: "not-a-service" }, { writer });

    expect(trackConnectCardShown).not.toHaveBeenCalled();
  });

  /* SCRUM-136: connected-but-short. "Already connected" used to end the
   * conversation for a user whose grant was missing the very scope their
   * request needs — the exact population the ticket exists for. A short
   * default-account grant now gets the reconnect card instead of a refusal. */

  const IDENTITY_ONLY =
    "https://www.googleapis.com/auth/userinfo.email openid";

  it("shows the reconnect card when connected but the grant is short (SCRUM-136)", async () => {
    const { db, writer, written } = connectStub(
      [{ id: "acct-1" }],
      [{ scopes: IDENTITY_ONLY }]
    );
    const out = await requestConnection(db)(
      { service: "google-workspace" },
      { writer }
    );

    // The SAME card the not-connected branch writes — one control, one flow.
    expect(written).toEqual([
      {
        type: "data-connect",
        data: {
          services: [
            {
              id: "google-workspace",
              name: "Google Workspace",
              connectHref: "/auth/google/connect",
            },
          ],
        },
      },
    ]);
    expect(out).toMatchObject({
      alreadyConnected: true,
      grantComplete: false,
      controlShown: true,
    });
    expect(out.missingServices).toContain("Gmail");
    expect(trackConnectCardShown).toHaveBeenCalledWith(db, "user-1", {
      service: "google-workspace",
      outcome: "reconsent_shown",
    });
  });

  it("still refuses as already_connected when the grant is complete (SCRUM-136)", async () => {
    // A row with no scopes field reads complete (fail-open) — asserted by the
    // pre-136 cases above. This one pins the REAL full-grant string too, in
    // the spelling Google returns it.
    const fullGrant = [
      "openid",
      "https://www.googleapis.com/auth/userinfo.email",
      "https://www.googleapis.com/auth/gmail.modify",
      "https://www.googleapis.com/auth/drive",
      "https://www.googleapis.com/auth/calendar",
      "https://www.googleapis.com/auth/documents",
      "https://www.googleapis.com/auth/spreadsheets",
      "https://www.googleapis.com/auth/presentations",
      "https://www.googleapis.com/auth/contacts",
      "https://www.googleapis.com/auth/tasks",
    ].join(" ");
    const { db, writer, written } = connectStub(
      [{ id: "acct-1" }],
      [{ scopes: fullGrant }]
    );
    const out = await requestConnection(db)(
      { service: "google-workspace" },
      { writer }
    );

    expect(written).toEqual([]);
    expect(out).toMatchObject({ alreadyConnected: true });
    expect(out).not.toHaveProperty("grantComplete");
    expect(trackConnectCardShown).toHaveBeenCalledWith(db, "user-1", {
      service: "google-workspace",
      outcome: "already_connected",
    });
  });

  it("reports the short-grant no-writer branch honestly (SCRUM-136)", async () => {
    const { db } = connectStub([{ id: "acct-1" }], [{ scopes: IDENTITY_ONLY }]);
    const out = await requestConnection(db)({ service: "google-workspace" }, {});

    expect(out).toMatchObject({
      alreadyConnected: true,
      grantComplete: false,
      controlShown: false,
    });
    expect(trackConnectCardShown).toHaveBeenCalledWith(db, "user-1", {
      service: "google-workspace",
      outcome: "no_writer",
    });
  });
});

/* SCRUM-366: Notion's connect flow ships before its tools are registered.
 * request_connection names, accepts and offers only launched services, and
 * with no launched set given it offers the ungated ones alone. */
describe("request_connection and the launch gate (SCRUM-366)", () => {
  type Built = {
    description: string;
    inputSchema: z.ZodTypeAny;
    execute: (
      input: { service: string },
      context?: { writer?: { custom: (chunk: unknown) => Promise<void> } }
    ) => Promise<Record<string, unknown>>;
  };
  const build = (launchedServices?: string[]) =>
    buildIntrospectionTools({
      db: {
        select: () => ({
          from: () => ({ where: () => ({ limit: async () => [] }) }),
        }),
      } as never,
      userId: "user-1",
      launchedServices,
    }).request_connection as unknown as Built;

  it("neither names nor accepts notion before launch, and Google and Atlassian are unaffected", () => {
    for (const tool of [build(), build(["google-workspace", "atlassian"])]) {
      expect(tool.description).not.toContain("notion");
      expect(tool.description).toContain("google-workspace");
      expect(tool.description).toContain("atlassian");
      expect(tool.inputSchema.safeParse({ service: "notion" }).success).toBe(false);
      expect(tool.inputSchema.safeParse({ service: "google-workspace" }).success).toBe(true);
      expect(tool.inputSchema.safeParse({ service: "atlassian" }).success).toBe(true);
    }
  });

  it("refuses notion when executed directly, writing no connect part", async () => {
    const written: unknown[] = [];
    const result = await build(["google-workspace", "atlassian"]).execute(
      { service: "notion" },
      { writer: { custom: async (c) => void written.push(c) } }
    );
    // The runtime validates against the enum before execute runs; either
    // way the answer is a refusal and nothing reaches the thread.
    expect(result).toHaveProperty("error");
    expect(result).not.toHaveProperty("controlShown");
    expect(written).toHaveLength(0);
  });

  it("names, accepts and offers notion once launched", async () => {
    const tool = build(["google-workspace", "atlassian", "notion"]);
    expect(tool.description).toContain("notion");
    expect(tool.inputSchema.safeParse({ service: "notion" }).success).toBe(true);
    const written: Array<{ data: { services: Array<{ id: string; connectHref: string }> } }> = [];
    await tool.execute(
      { service: "notion" },
      { writer: { custom: async (c) => void written.push(c as never) } }
    );
    expect(written).toHaveLength(1);
    expect(written[0]!.data.services).toEqual([
      { id: "notion", name: "Notion", connectHref: "/auth/notion/connect" },
    ]);
  });
});

/* SCRUM-454: disconnect_service names an admin-only service (Slack) only to a
 * user the launched set says may have it, so the schema a non-admin's agent
 * sees never names it. Every other service stays disconnectable whether or
 * not it is launched now, so a connection made before a plugin was paused
 * can still be removed. */
describe("disconnect_service and the staff-only services (SCRUM-454)", () => {
  const build = (launchedServices?: string[]) =>
    (buildIntrospectionTools({
      db: {} as never,
      userId: "user-1",
      launchedServices,
    }).disconnect_service.inputSchema as unknown as z.ZodTypeAny);

  it("does not name slack for a user who is not offered it", () => {
    for (const schema of [build(), build(["google-workspace", "atlassian", "notion"])]) {
      expect(schema.safeParse({ service: "slack" }).success).toBe(false);
      for (const service of ["google-workspace", "atlassian", "notion"]) {
        expect(schema.safeParse({ service }).success, service).toBe(true);
      }
    }
    const options = ((build() as unknown as z.ZodObject<z.ZodRawShape>).shape.service as z.ZodEnum<[string, ...string[]]>).options;
    expect(options).not.toContain("slack");
  });

  it("names slack for a user whose launched set holds it", () => {
    const schema = build(["google-workspace", "atlassian", "notion", "slack"]);
    expect(schema.safeParse({ service: "slack" }).success).toBe(true);
  });
});

/* The disconnect tool has no words of its own for a failed write: a database
 * error, a lock timeout among them, leaves the tool as a thrown error, and
 * no result that says anything was disconnected. */
describe("disconnect_service when the write fails", () => {
  it("throws what the database threw and answers nothing", async () => {
    const lockTimeout = Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" });
    const db = {
      select: () => {
        throw lockTimeout;
      },
    };
    const execute = buildIntrospectionTools({ db: db as never, userId: "user-1" }).disconnect_service.execute as unknown as (input: {
      service: string;
    }) => Promise<unknown>;
    await expect(execute({ service: "atlassian" })).rejects.toBe(lockTimeout);
  });
});
