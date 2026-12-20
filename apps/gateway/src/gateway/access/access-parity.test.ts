/**
 * Parity: plain `/mcp`, through the access view and the personal-space
 * filter, answers exactly what the oracle answers.
 *
 * The oracle below is the deciding code this replaced, copied as it stood
 * before the access view and visibility (only `export` dropped), and called
 * against the same real Postgres as the code under test. For each fixture
 * user every answer is compared as JSON text: the whole tools/list answer
 * as the MCP server sends it, the built-in names, the offered services, the
 * initialize instructions, the connected set, every connection read, and
 * the gate outcome of a call to every registry tool and every built-in.
 *
 * Only analytics, the plan allowance, and the vendor's own listing are
 * stand-ins. The allowance refuses every plugin call with a fixed sentence,
 * so a call either stops at the access gate or reaches the allowance, and
 * nothing is dispatched.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, desc, eq, sql } from "drizzle-orm";
import { connectedAccounts, mcpServers, serviceConnections, tools, users, type Database } from "@datatorag-mcp/db";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { getTestDb, insertTestUser, isDockerAvailable, stopTestDb } from "../../test-utils/db";
import { seedConnection } from "../../test-utils/seed-connection";

vi.mock("../../lib/posthog-server", () => ({ getPosthog: () => null, shutdownPosthog: vi.fn() }));
vi.mock("../../lib/slack", () => ({ sendSlack: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../lib/brevo", () => ({ isInternalEmail: () => false }));
const ALLOWANCE = "parity: the call reached the allowance";
vi.mock("../billing/enforce", () => ({
  checkCallAllowance: vi.fn(async () => ({ allowed: false, message: ALLOWANCE })),
}));
const VENDOR_TOOLS = [{ name: "vendor_probe", description: "A vendor tool.", inputSchema: { type: "object", properties: {} } }];
vi.mock("../upstream-tools", async (orig) => ({
  ...(await orig<typeof import("../upstream-tools")>()),
  listUpstreamTools: vi.fn(async () => VENDOR_TOOLS),
}));

const { createMcpServer, listedTools, visibleBuiltins: nextVisibleBuiltins, findVisibleBuiltin: nextFindVisibleBuiltin } =
  await import("../mcp-server");
const { listUserToolRows: nextListUserToolRows } = await import("../user-tools");
const { offeredServiceIdsFor: nextOfferedServiceIdsFor, launchedServiceIds } = await import("../service-launch");
const { listConnectedServiceIds: nextListConnectedServiceIds } = await import("../connected-services");
const { listConnectedAccounts: nextListConnectedAccounts } = await import("../connected-accounts");
const { resolveServiceToken: nextResolveServiceToken, PLUGIN_SERVICE_MAP } = await import("../service-token");
const { serverInstructions } = await import("../server-instructions");
const { GWS_RUN_REFUSAL } = await import("../gws-run-access");
const { GWS_RUN_TOOL } = await import("./restricted-tools");
const { supersededPlugin, upstreamListingKey, vendorConnectors, listUpstreamTools } = await import("../upstream-tools");
const { isAdmin } = await import("../admin");
const { resolveUserEmail } = await import("../user-email");
const { timed } = await import("../mcp-timings");
const { NAMESPACE_SEPARATOR } = await import("../plugin-manager");
const { openToken, TokenOpenError } = await import("../token-crypto");
const { accountMatches, choiceFor } = await import("../account-choice");
const { isConnectorId, CONNECTOR_REGISTRY } = await import("../connectors/registry");
const { CONNECTOR_TOKENS } = await import("../connectors/token-calls");
const { recordRefreshFailure } = await import("../refresh-failure");
// Today's entries with the audience keys they had before visibility replaced
// audience, which the oracle reads.
const { BUILT_IN_TOOLS, CONNECTABLE_SERVICES, PUBLIC_SERVICE_IDS } = await import("./access-parity.main-shapes");
const { REGISTRY_CLASSIFICATION } = await import("../playground/registry-snapshot");
const { RESTRICTED_PLUGIN_SLUGS } = await import("@/app/dashboard/connections/service-registry");

type ConnectionPool = import("../pool").ConnectionPool;
type UserToolRow = import("../user-tools").UserToolRow;
type VendorConnector = import("../upstream-tools").VendorConnector;
type PhaseTimings = import("../mcp-timings").PhaseTimings;
type TokenRow = import("../token-crypto").TokenRow;
type ConnectorId = import("../connectors/registry").ConnectorId;
type ConnectionRef = import("../service-token").ConnectionRef;
type RefreshOutcome = import("../service-token").RefreshOutcome;
type ResolvedServiceToken = import("../service-token").ResolvedServiceToken;
type RefreshFailed = import("../service-token").RefreshFailed;
type AmbiguousAccount = import("../account-choice").AmbiguousAccount;
type AccountRow = import("../account-choice").AccountRow;
type SealedPair = { accessTokenSealed?: string | null; refreshTokenSealed?: string | null };

// ---------------------------------------------------------------------------
// The oracle: the deciding code this replaced, as it stood.
// ---------------------------------------------------------------------------

async function listConnectedServiceIds(
  db: Database,
  userId: string
): Promise<Set<string>> {
  const accountRows = await db
    .selectDistinct({ connectorType: connectedAccounts.connectorType })
    .from(connectedAccounts)
    .where(eq(connectedAccounts.userId, userId));
  const connected = new Set<string>();
  for (const row of accountRows) connected.add(row.connectorType);
  if (connected.size === 0) {
    const legacyRows = await db
      .selectDistinct({ service: serviceConnections.service })
      .from(serviceConnections)
      .where(eq(serviceConnections.userId, userId));
    for (const row of legacyRows) connected.add(row.service);
  }
  return connected;
}

async function listConnectedAccounts(db: Database, userId: string) {
  return db
    .select({
      id: connectedAccounts.id,
      connectorType: connectedAccounts.connectorType,
      accountEmail: connectedAccounts.accountEmail,
      label: connectedAccounts.label,
      externalAccountId: connectedAccounts.externalAccountId,
      isDefault: connectedAccounts.isDefault,
      createdAt: connectedAccounts.createdAt,
      scopes: serviceConnections.scopes,
      connectedAt: serviceConnections.connectedAt,
      serviceConnectionId: connectedAccounts.serviceConnectionId,
      // SCRUM-190: reason codes and a count, never a token.
      lastRefreshError: serviceConnections.lastRefreshError,
      refreshPermanentFailures: serviceConnections.refreshPermanentFailures,
    })
    .from(connectedAccounts)
    .innerJoin(
      serviceConnections,
      eq(connectedAccounts.serviceConnectionId, serviceConnections.id)
    )
    .where(eq(connectedAccounts.userId, userId));
}

function openPair(row: TokenRow, sealed: SealedPair): { accessToken: string | null; refreshToken: string | null } {
  const open = (value: string | null | undefined, column: "access_token" | "refresh_token") =>
    value ? openToken(value, { table: "service_connections", column, ...row }) : null;
  return {
    accessToken: open(sealed.accessTokenSealed, "access_token"),
    refreshToken: open(sealed.refreshTokenSealed, "refresh_token"),
  };
}

const REFRESH_FN: Record<
  ConnectorId,
  (db: Database, conn: ConnectionRef, rt: string) => Promise<RefreshOutcome>
> = {
  "google-workspace": (db, conn, rt) => CONNECTOR_TOKENS["google-workspace"].refresh(db, conn, rt),
  atlassian: (db, conn, rt) => CONNECTOR_TOKENS.atlassian.refresh(db, conn, rt),
  notion: (db, conn, rt) => CONNECTOR_TOKENS.notion.refresh(db, conn, rt),
  brevo: (db, conn, rt) => CONNECTOR_TOKENS.brevo.refresh(db, conn, rt),
  slack: (db, conn, rt) => CONNECTOR_TOKENS.slack.refresh(db, conn, rt),
  posthog: (db, conn, rt) => CONNECTOR_TOKENS.posthog.refresh(db, conn, rt),
};

async function resolveServiceToken(
  db: Database,
  userId: string,
  service: string,
  accountEmail?: string,
  /** Refresh even when the stored token has not expired: the provider has
   * just refused it (SCRUM-180), and only a refresh can tell a stale token
   * from a revoked grant. A refused refresh is recorded like any other. */
  opts?: { forceRefresh?: boolean }
): Promise<ResolvedServiceToken | AmbiguousAccount | RefreshFailed | null> {
  type ConnRow = {
    id: string;
    accessTokenSealed: string | null;
    refreshTokenSealed: string | null;
    tokenExpiresAt: Date | null;
    scopes: string | null;
    /** Null only on the legacy path, where no connected_accounts row exists
     * and there is genuinely no account identity to report. */
    accountEmail: string | null;
    externalAccountId: string | null;
  };

  const connColumns = {
    id: serviceConnections.id,
    accessTokenSealed: serviceConnections.accessTokenSealed,
    refreshTokenSealed: serviceConnections.refreshTokenSealed,
    tokenExpiresAt: serviceConnections.tokenExpiresAt,
    scopes: serviceConnections.scopes,
    accountEmail: connectedAccounts.accountEmail,
    externalAccountId: connectedAccounts.externalAccountId,
  };
  const forUser = [
    eq(connectedAccounts.userId, userId),
    eq(connectedAccounts.connectorType, service),
  ];

  let conn: ConnRow | undefined;
  if (accountEmail) {
    // Every account the user holds for this service, so a value can be
    // judged ambiguous and each choice offered by a value that is not. A
    // user's accounts for one service are a handful of rows.
    const rows = await db
      .select({
        ...connColumns,
        label: connectedAccounts.label,
      })
      .from(connectedAccounts)
      .innerJoin(
        serviceConnections,
        eq(connectedAccounts.serviceConnectionId, serviceConnections.id)
      )
      .where(and(...forUser));
    const asAccount = (r: (typeof rows)[number]): AccountRow => ({
      email: r.accountEmail,
      label: r.label,
      externalAccountId: r.externalAccountId,
    });
    const all = rows.map(asAccount);
    const matches = rows.filter((r) => accountMatches(asAccount(r), accountEmail));
    if (matches.length > 1) {
      return {
        ambiguous: true,
        choices: matches.map((m) => choiceFor(asAccount(m), all)),
      };
    }
    conn = matches[0];
  } else {
    conn = (
      await db
        .select(connColumns)
        .from(connectedAccounts)
        .innerJoin(
          serviceConnections,
          eq(connectedAccounts.serviceConnectionId, serviceConnections.id)
        )
        .where(and(...forUser, eq(connectedAccounts.isDefault, true)))
        .limit(1)
    )[0];
  }

  // Fallback: direct lookup for un-migrated rows (no explicit account requested)
  if (!conn && !accountEmail) {
    const [legacy] = await db
      .select({
        id: serviceConnections.id,
        accessTokenSealed: serviceConnections.accessTokenSealed,
        refreshTokenSealed: serviceConnections.refreshTokenSealed,
        tokenExpiresAt: serviceConnections.tokenExpiresAt,
        scopes: serviceConnections.scopes,
      })
      .from(serviceConnections)
      .where(
        and(
          eq(serviceConnections.userId, userId),
          eq(serviceConnections.service, service)
        )
      )
      // A token lookup must never depend on heap order (SCRUM-145): widest
      // grant first, then most recent, then id so the pick can never flap
      // between two calls for the same user.
      .orderBy(
        sql`length(${serviceConnections.scopes}) DESC NULLS LAST`,
        desc(serviceConnections.connectedAt),
        serviceConnections.id
      )
      .limit(1);
    if (legacy) conn = { ...legacy, accountEmail: null, externalAccountId: null };
  }

  if (!conn) return null;
  const resolvedEmail = conn.accountEmail;
  const external = conn.externalAccountId ? { externalAccountId: conn.externalAccountId } : {};

  // Read sealed, never plain (SCRUM-442). A row with no sealed token would
  // be a defect, since the backfill gate keeps any from reaching this
  // release; it is refused rather than served from the plain column, which
  // would hide it.
  let tokens: { accessToken: string | null; refreshToken: string | null };
  try {
    tokens = openPair({ userId, rowId: conn.id }, conn);
  } catch (e) {
    if (!(e instanceof TokenOpenError)) throw e;
    console.warn(`[service-token] ${e.message}`);
    return null;
  }
  const accessToken = tokens.accessToken;
  if (!accessToken) {
    console.warn(`[service-token] ${service} connection has no sealed token`);
    return null;
  }

  const isExpired =
    opts?.forceRefresh || (conn.tokenExpiresAt && conn.tokenExpiresAt.getTime() < Date.now());

  if (!isExpired)
    return {
      token: accessToken,
      accountEmail: resolvedEmail,
      scopes: conn.scopes,
      ...external,
    };

  if (tokens.refreshToken) {
    const refreshFn = isConnectorId(service) ? REFRESH_FN[service] : undefined;
    if (refreshFn) {
      const outcome = await refreshFn(db, { id: conn.id, userId }, tokens.refreshToken);
      // A refresh never widens the grant, so the stored scopes still hold.
      if (outcome && "token" in outcome)
        return { token: outcome.token, accountEmail: resolvedEmail, scopes: conn.scopes, ...external };
      if (outcome && "failure" in outcome) {
        const reconnectNeeded = await recordRefreshFailure(db, { id: conn.id, userId }, service, outcome.failure);
        return { refreshFailed: true, service, accountEmail: resolvedEmail, reconnectNeeded };
      }
    }
  }

  return null;
}

async function listUserToolRows(
  db: Database,
  userId: string
): Promise<UserToolRow[]> {
  // Run user-specific and global queries in parallel. The connected set is
  // the shared definition in connected-services.ts (SCRUM-224), so the tool
  // list and the skills catalogue answer "what does this user have" the
  // same way.
  const [connectedServices, registeredTools] = await Promise.all([
    listConnectedServiceIds(db, userId),
    db
      .select({
        namespacedName: tools.namespacedName,
        description: tools.description,
        inputSchemaJson: tools.inputSchemaJson,
        readOnlyHint: tools.readOnlyHint,
        destructiveHint: tools.destructiveHint,
        serverSlug: mcpServers.slug,
      })
      .from(tools)
      .innerJoin(mcpServers, eq(tools.mcpServerId, mcpServers.id))
      .where(and(eq(mcpServers.status, "active"), eq(tools.enabled, true))),
  ]);

  const result: UserToolRow[] = [];
  for (const t of registeredTools) {
    // SCRUM-511: a plugin whose connector the vendor's own server serves
    // lists nothing, whatever rows it still has in the registry.
    if (supersededPlugin(t.serverSlug)) continue;
    const requiredService = PLUGIN_SERVICE_MAP[t.serverSlug];

    // Skip tools for services the user hasn't connected.
    if (requiredService && !connectedServices.has(requiredService)) continue;

    // SCRUM-419: gws_run only for the allowlisted accounts. The dispatch
    // paths refuse it too, so leaving it off the list is not the only gate.
    if (await gwsRunHiddenFrom(db, userId, t.namespacedName)) continue;

    result.push({
      namespacedName: t.namespacedName,
      description: t.description ?? "",
      schema: (t.inputSchemaJson as Record<string, unknown>) ?? {
        type: "object" as const,
        properties: {},
      },
      requiredService,
      readOnlyHint: t.readOnlyHint,
      destructiveHint: t.destructiveHint,
    });
  }

  // SCRUM-511: the tools a vendor's own MCP server lists to this user, for
  // each such connector they have connected. Read with their token, cached,
  // and in the vendor's words; a vendor that cannot be reached lists
  // nothing here and holds nothing else up.
  const vendorRows = await Promise.all(
    vendorConnectors()
      .filter((c) => connectedServices.has(c.id))
      .map((c) => upstreamToolRows(db, userId, c))
  );
  result.push(...vendorRows.flat());

  return result;
}

async function upstreamToolRows(db: Database, userId: string, connector: VendorConnector): Promise<UserToolRow[]> {
  const resolved = await resolveServiceToken(db, userId, connector.id).catch(() => null);
  if (!resolved || !("token" in resolved) || typeof resolved.token !== "string") return [];
  const listed = await listUpstreamTools({
    key: upstreamListingKey(userId, connector.id, resolved.accountEmail ?? null),
    url: connector.upstream.url,
    token: resolved.token,
  });
  return (listed ?? []).map((t) => ({
    namespacedName: `${connector.upstream.slug}${NAMESPACE_SEPARATOR}${t.name}`,
    description: t.description,
    schema: t.inputSchema,
    requiredService: connector.id,
    readOnlyHint: false,
    destructiveHint: true,
  }));
}

async function visibleBuiltins(
  db: Database,
  userId: string,
  entries: typeof BUILT_IN_TOOLS = BUILT_IN_TOOLS,
  timing?: Pick<PhaseTimings, "adminMs">
): Promise<typeof BUILT_IN_TOOLS> {
  if (!entries.some((t) => t.audience)) return entries;
  const admin = timing
    ? await timed(
        () => isAdmin(db, userId),
        (ms) => {
          timing.adminMs = ms;
        }
      )
    : await isAdmin(db, userId);
  return entries.filter((t) => !t.audience || admin);
}

async function findVisibleBuiltin(
  db: Database,
  userId: string,
  name: string,
  entries: typeof BUILT_IN_TOOLS = BUILT_IN_TOOLS
): Promise<(typeof BUILT_IN_TOOLS)[number] | undefined> {
  const entry = entries.find((t) => t.definition.name === name);
  if (!entry) return undefined;
  if (!entry.audience) return entry;
  return (await isAdmin(db, userId)) ? entry : undefined;
}

async function offeredServiceIdsFor(
  db: Database,
  userId: string,
  timing?: Pick<PhaseTimings, "launchMs" | "adminMs">
): Promise<Set<string>> {
  const launched = timing
    ? await timed(
        () => launchedServiceIds(db),
        (ms) => {
          timing.launchMs = ms;
        }
      )
    : await launchedServiceIds(db);
  const gated = CONNECTABLE_SERVICES.filter((s) => s.audience === "admin" && launched.has(s.id));
  if (gated.length === 0) return launched;
  let admin = false;
  try {
    admin = timing
      ? await timed(
          () => isAdmin(db, userId),
          (ms) => {
            timing.adminMs = ms;
          }
        )
      : await isAdmin(db, userId);
  } catch {
    admin = false;
  }
  if (!admin) for (const s of gated) launched.delete(s.id);
  return launched;
}

function allowedAccounts(): Set<string> {
  return new Set(
    (process.env.GWS_RUN_ALLOWED_ACCOUNTS ?? "")
      .split(",")
      .map((e) => e.trim().toLowerCase())
      .filter((e) => e.length > 0)
  );
}

function gwsRunAllowedFor(email: string | null | undefined): boolean {
  if (!email) return false;
  return allowedAccounts().has(email.trim().toLowerCase());
}

async function gwsRunHiddenFrom(
  db: Database,
  userId: string,
  namespacedName: string
): Promise<boolean> {
  if (namespacedName !== GWS_RUN_TOOL) return false;
  return !gwsRunAllowedFor(await resolveUserEmail(db, userId));
}

// ---------------------------------------------------------------------------
// The comparison.
// ---------------------------------------------------------------------------

const dockerAvailable = isDockerAvailable();

const poolMock = { acquire: vi.fn(), release: vi.fn() } as unknown as ConnectionPool;

/** The built-ins a signed-in /mcp session has, as createMcpServer filters
 * them: its surface, and those available in this process. */
const sessionEntries = BUILT_IN_TOOLS.filter(
  (t) => (!t.surfaces || t.surfaces.includes("mcp")) && (!t.available || t.available())
);

const ADMIN_SERVICE_IDS = CONNECTABLE_SERVICES.filter((s) => s.audience === "admin").map((s) => s.id);

type Fixture = {
  name: string;
  staff: boolean;
  onGwsList: boolean;
  services: readonly string[];
};

const FIXTURES: Fixture[] = [
  { name: "a plain user with no connections", staff: false, onGwsList: false, services: [] },
  { name: "staff with no connections", staff: true, onGwsList: false, services: [] },
  { name: "a plain user with every public connection", staff: false, onGwsList: false, services: PUBLIC_SERVICE_IDS },
  { name: "a user on the gws_run list with every public connection", staff: false, onGwsList: true, services: PUBLIC_SERVICE_IDS },
  {
    name: "staff on the gws_run list with every connection",
    staff: true,
    onGwsList: true,
    services: [...PUBLIC_SERVICE_IDS, ...ADMIN_SERVICE_IDS],
  },
  { name: "a non-staff user holding a Slack connection", staff: false, onGwsList: false, services: ["slack"] },
];

/** Seeds the registry from the reviewed snapshot: one active server per
 * plugin the snapshot names, plus every connector's plugin so each launch
 * gate is open, and one row per tool with its hints. */
async function seedRegistry(db: Database) {
  const slugs = new Set<string>(REGISTRY_CLASSIFICATION.map(([name]) => name.slice(0, name.indexOf(NAMESPACE_SEPARATOR))));
  for (const c of CONNECTOR_REGISTRY) slugs.add(c.pluginSlug);
  for (const s of CONNECTABLE_SERVICES) if (s.launchPluginSlug) slugs.add(s.launchPluginSlug);
  const ids = new Map<string, string>();
  let port = 41000;
  for (const slug of slugs) {
    const [row] = await db
      .insert(mcpServers)
      .values({ slug, name: slug, containerPort: port++, status: "active" })
      .returning({ id: mcpServers.id });
    ids.set(slug, row.id);
  }
  await db.insert(tools).values(
    REGISTRY_CLASSIFICATION.map(([namespacedName, kind], i) => {
      const slug = namespacedName.slice(0, namespacedName.indexOf(NAMESPACE_SEPARATOR));
      return {
        mcpServerId: ids.get(slug)!,
        name: namespacedName.slice(slug.length + NAMESPACE_SEPARATOR.length),
        namespacedName,
        description: `Fixture description of ${namespacedName}.`,
        inputSchemaJson: i % 7 === 0 ? null : { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
        readOnlyHint: i % 5 === 0 ? null : kind === "read",
        destructiveHint: kind === "write" ? i % 2 === 0 : null,
      };
    })
  );
}

/** One connection per service; Google gets a second, non-default account
 * and Notion carries a workspace id and name, so named resolution is read. */
async function seedConnections(db: Database, userId: string, services: readonly string[]) {
  for (const service of services) {
    await seedConnection(db, {
      userId,
      service,
      email: `${service}-${userId}@example.com`,
      isDefault: true,
      scopes: service === "google-workspace" ? "openid email" : null,
      ...(service === "notion" ? { externalAccountId: `ws-${userId}`, label: "Fixture workspace" } : {}),
    });
    if (service === "google-workspace") {
      await seedConnection(db, { userId, service, email: `second-${userId}@example.com`, isDefault: false });
    }
  }
}

/** The tools/list answer exactly as the server hands it to the transport. */
async function rawToolsList(db: Database, userId: string, instructions: string) {
  const server = createMcpServer(userId, db, poolMock, { baseUrl: "https://gw.example.test", instructions });
  const client = new Client({ name: "parity-client", version: "0.0.0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  await client.connect(ct);
  const seen: JSONRPCMessage[] = [];
  const onmessage = ct.onmessage!;
  ct.onmessage = (m, extra) => {
    seen.push(m);
    onmessage(m, extra);
  };
  await client.listTools();
  const answer = seen.find((m) => "result" in m && m.result && "tools" in m.result) as { result: unknown } | undefined;
  return { client, instructions: client.getInstructions(), toolsResult: answer?.result };
}

const text = (r: unknown) => ((r as { content?: { text?: string }[] }).content?.[0]?.text ?? null);

async function oracleGate(db: Database, userId: string, name: string): Promise<string> {
  if (await findVisibleBuiltin(db, userId, name, sessionEntries)) return "built-in runs";
  if (await gwsRunHiddenFrom(db, userId, name)) return GWS_RUN_REFUSAL;
  return ALLOWANCE;
}

// The one approved change since the oracle was copied: a restricted
// connector's tools are unknown to every user who is not entitled to it. The
// oracle's listing for a user who is not staff loses those tools (here, the
// non-staff Slack holder's Slack tools). Its gate outcomes need no change: a
// call to one answers past the allowance, as a name with no registered server
// does, and the stand-in allowance stops both there. Every other expectation
// is the oracle's.
const approvedHidden = (f: Fixture, name: string) =>
  !f.staff && RESTRICTED_PLUGIN_SLUGS.includes(name.slice(0, name.indexOf("__")));

async function nextGate(db: Database, userId: string, name: string, client: Client): Promise<string | null> {
  if (await nextFindVisibleBuiltin(db, userId, name, sessionEntries)) return "built-in runs";
  return text(await client.callTool({ name, arguments: {} }));
}

describe.skipIf(!dockerAvailable)("personal space: today's product, byte for byte", () => {
  let db: Database;
  const userIds = new Map<string, string>();
  const savedList = process.env.GWS_RUN_ALLOWED_ACCOUNTS;

  beforeAll(async () => {
    db = await getTestDb();
    await seedRegistry(db);
    const listed: string[] = [];
    for (const f of FIXTURES) {
      const userId = await insertTestUser(db);
      userIds.set(f.name, userId);
      if (f.staff) await db.update(users).set({ role: "admin" }).where(eq(users.id, userId));
      if (f.onGwsList) listed.push(`test-${userId}@example.com`);
      await seedConnections(db, userId, f.services);
    }
    process.env.GWS_RUN_ALLOWED_ACCOUNTS = listed.join(",");
  }, 120_000);

  afterAll(async () => {
    if (savedList === undefined) delete process.env.GWS_RUN_ALLOWED_ACCOUNTS;
    else process.env.GWS_RUN_ALLOWED_ACCOUNTS = savedList;
    await stopTestDb();
  });

  it("covers what it claims: gws_run, staff built-ins, and every connector are in play", async () => {
    expect(REGISTRY_CLASSIFICATION.some(([n]) => n === GWS_RUN_TOOL)).toBe(true);
    expect(BUILT_IN_TOOLS.some((t) => t.audience === "admin")).toBe(true);
    const everything = userIds.get("staff on the gws_run list with every connection")!;
    expect([...(await listConnectedServiceIds(db, everything))].sort()).toEqual(CONNECTABLE_SERVICES.map((s) => s.id).sort());
  });

  describe.each(FIXTURES)("$name", (f) => {
    const user = () => userIds.get(f.name)!;

    it("lists the same tools/list answer, byte for byte, and the same built-ins", async () => {
      const oracleRows = (await listUserToolRows(db, user())).filter((r) => !approvedHidden(f, r.namespacedName));
      const oracleBuiltins = await visibleBuiltins(db, user(), sessionEntries);
      const { toolsResult } = await rawToolsList(db, user(), "");
      expect(JSON.stringify(toolsResult)).toBe(JSON.stringify({ tools: listedTools(oracleRows, oracleBuiltins) }));
      expect(JSON.stringify(await nextListUserToolRows(db, user()))).toBe(JSON.stringify(oracleRows));
      expect(JSON.stringify((await nextVisibleBuiltins(db, user(), sessionEntries)).map((t) => t.definition.name))).toBe(
        JSON.stringify(oracleBuiltins.map((t) => t.definition.name))
      );
      expect(JSON.stringify((await nextVisibleBuiltins(db, user())).map((t) => t.definition.name))).toBe(
        JSON.stringify((await visibleBuiltins(db, user())).map((t) => t.definition.name))
      );
    });

    it("offers the same services and sends the same initialize instructions", async () => {
      const oracleOffered = await offeredServiceIdsFor(db, user());
      const nextOffered = await nextOfferedServiceIdsFor(db, user());
      expect(JSON.stringify([...nextOffered])).toBe(JSON.stringify([...oracleOffered]));
      const { instructions } = await rawToolsList(db, user(), serverInstructions(nextOffered));
      expect(instructions).toBe(serverInstructions(oracleOffered));
    });

    it("reads every connection the same way", async () => {
      expect(JSON.stringify([...(await nextListConnectedServiceIds(db, user()))])).toBe(
        JSON.stringify([...(await listConnectedServiceIds(db, user()))])
      );
      const accounts = await listConnectedAccounts(db, user());
      expect(JSON.stringify(await nextListConnectedAccounts(db, user()))).toBe(JSON.stringify(accounts));
      expect(accounts).toHaveLength(f.services.length + (f.services.includes("google-workspace") ? 1 : 0));

      for (const service of CONNECTABLE_SERVICES.map((s) => s.id)) {
        expect(JSON.stringify(await nextResolveServiceToken(db, user(), service)), `${service} default`).toBe(
          JSON.stringify(await resolveServiceToken(db, user(), service))
        );
      }
      for (const a of accounts) {
        for (const named of [a.accountEmail, a.label, a.externalAccountId, "nobody@example.com"]) {
          if (!named) continue;
          expect(JSON.stringify(await nextResolveServiceToken(db, user(), a.connectorType, named)), `${a.connectorType} ${named}`).toBe(
            JSON.stringify(await resolveServiceToken(db, user(), a.connectorType, named))
          );
        }
      }
    });

    it("gives every registry tool and every built-in the same call gate outcome", async () => {
      const { client } = await rawToolsList(db, user(), "");
      const names = [...REGISTRY_CLASSIFICATION.map(([n]) => n), ...BUILT_IN_TOOLS.map((t) => t.definition.name)];
      const outcomes = { oracle: [] as (string | null)[], next: [] as (string | null)[] };
      for (const name of names) {
        outcomes.oracle.push(`${name}: ${await oracleGate(db, user(), name)}`);
        outcomes.next.push(`${name}: ${await nextGate(db, user(), name, client)}`);
      }
      expect(JSON.stringify(outcomes.next)).toBe(JSON.stringify(outcomes.oracle));
      // The gate decides something here: gws_run is refused unless listed.
      expect(outcomes.next).toContain(`${GWS_RUN_TOOL}: ${f.onGwsList ? ALLOWANCE : GWS_RUN_REFUSAL}`);
    });
  });
});
