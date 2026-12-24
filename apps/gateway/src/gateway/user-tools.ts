import { eq, and } from "drizzle-orm";
import type { Database } from "@datatorag-mcp/db";
import { tools, mcpServers, connectedAccounts } from "@datatorag-mcp/db";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { PLUGIN_SERVICE_MAP, resolveServiceToken } from "./service-token";
import { NAMESPACE_SEPARATOR } from "./plugin-manager";
import { endClientSession } from "./mcp-client-session";
import {
  listUpstreamTools,
  supersededPlugin,
  upstreamListingKey,
  vendorConnectors,
  type VendorConnector,
} from "./upstream-tools";
import { listConnectedServiceIds } from "./connected-services";
import { publiclyListedTool } from "./gws-run-access";
import { accessFor, type AccessView } from "./access/access";
import { envValue } from "@datatorag-mcp/config";

/**
 * The single definition of "which registry tools can this user see" plus the
 * plugin-invocation mechanics, shared by the MCP front door (mcp-server.ts),
 * the agent's MCP client (src/mastra/mcp/client.ts) and the suggestions' direct
 * read (`executeUserTool` in playground/tools.ts). Each consumer shapes the
 * rows for its own protocol on top; the policy lives only here.
 */

export type UserToolRow = {
  namespacedName: string;
  description: string;
  /** Parsed JSON schema (inputSchemaJson is jsonb — drizzle already returns
   * an object; never JSON.parse it). Defaults to an empty object schema. */
  schema: Record<string, unknown>;
  /** Service the tool needs (from PLUGIN_SERVICE_MAP); undefined for tools
   * whose server has no service mapping — those are visible to everyone. */
  requiredService: string | undefined;
  /** MCP readOnlyHint annotation as the plugin server declared it: true =
   * read-only, false = mutating, null = unannotated.
   *
   * Recorded, not trusted. It used to decide the playground's write-approval
   * gate, which meant a server could exempt its own destructive tools from
   * being approved by annotating them read-only. The gate now classifies from
   * the tool name alone (see playground/tools.ts `classifyWrite`) and no code
   * path reads this field to make a security decision. It is kept because it
   * is a true record of what the server said, which is worth having when
   * auditing a plugin, and since SCRUM-326 tools/list serves it to external
   * clients as a hint (their approval decision, not ours). */
  readOnlyHint: boolean | null;
  /** MCP destructiveHint as the plugin declared it (SCRUM-468), null when it
   * did not. Recorded and served as a hint, never trusted, like readOnlyHint. */
  destructiveHint: boolean | null;
};

/** One connector's vendor tools for this user. */
export type VendorRows = (db: Database, userId: string, connector: VendorConnector) => Promise<UserToolRow[]>;

/** A row of the active tools registry, as the listing reads it. */
export type RegistryToolRow = {
  namespacedName: string;
  description: string | null;
  inputSchemaJson: unknown;
  readOnlyHint: boolean | null;
  destructiveHint: boolean | null;
  serverSlug: string;
};

/** Every enabled tool on an active server. */
export function readActiveRegistry(db: Database): Promise<RegistryToolRow[]> {
  return db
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
    .where(and(eq(mcpServers.status, "active"), eq(tools.enabled, true)));
}

/** What a caller may hand the listing instead of what it reads itself. A
 * request reads everything itself; the zero-diff command hands in one
 * registry read for the whole run, its own access view, and a vendor
 * listing that asks nobody. */
export type ListToolOptions = {
  /** How each vendor connector's tools are found: by asking the vendor with
   * the user's token, by default. */
  vendorRows?: VendorRows;
  /** The active registry, already read. */
  registry?: readonly RegistryToolRow[];
  /** The access view to decide with: the request's, when it decides
   * anything else, so the role is read once. */
  view?: AccessView;
};

/**
 * All tools from active servers whose required service the user has
 * connected. The connected set comes from connectedAccounts.connectorType
 * PRIMARILY, falling back to un-migrated serviceConnections ONLY when the
 * connectedAccounts set is empty. Tools are filtered to
 * mcpServers.status = "active" AND tools.enabled = true, and a tool the
 * access view switches off for this user is dropped (access/access.ts).
 * `view` is the request's own when it decides more than these rows
 * (tools/list hands the built-ins the same one), so the role is read once.
 */
export async function listUserToolRows(
  db: Database,
  userId: string,
  opts: ListToolOptions = {}
): Promise<UserToolRow[]> {
  const { vendorRows = upstreamToolRows } = opts;
  // Run user-specific and global queries in parallel. The connected set is
  // the shared definition in connected-services.ts (SCRUM-224), so the tool
  // list and the skills catalogue answer "what does this user have" the
  // same way.
  const [connectedServices, registeredTools] = await Promise.all([
    listConnectedServiceIds(db, userId),
    opts.registry ?? readActiveRegistry(db),
  ]);

  const view = opts.view ?? accessFor(db, userId);
  const result: UserToolRow[] = [];
  for (const t of registeredTools) {
    // SCRUM-511: a plugin whose connector the vendor's own server serves
    // lists nothing, whatever rows it still has in the registry.
    if (supersededPlugin(t.serverSlug)) continue;
    const requiredService = PLUGIN_SERVICE_MAP[t.serverSlug];

    // Skip tools for services the user hasn't connected.
    if (requiredService && !connectedServices.has(requiredService)) continue;

    // What the access view switches off is not listed (SCRUM-419: gws_run
    // for every account not on its allowlist; a restricted connector's tools
    // for every user who is not entitled to it). The dispatch paths refuse it
    // too, so leaving it off the list is not the only gate.
    if ((await view.tool(t.namespacedName)).state === "off") continue;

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
  // A vendor connector whose server the access view switches off for this
  // user is not asked at all: no token is resolved or refreshed for it and
  // the vendor hears nothing.
  const vendors: VendorConnector[] = [];
  for (const c of vendorConnectors()) {
    if (connectedServices.has(c.id) && (await view.server(c.upstream.slug)).state !== "off") vendors.push(c);
  }
  const listed = await Promise.all(vendors.map((c) => vendorRows(db, userId, c)));
  result.push(...listed.flat());

  return result;
}

/** One connector's vendor tools as tool rows, or none when the user's token
 * cannot be resolved or the vendor does not answer. The account is the
 * user's default for the service, as for any call that names none. Every
 * row says the tool can change data and cannot be undone, whatever the
 * vendor's own listing says: a vendor's tool is not one we have reviewed. */
export async function upstreamToolRows(db: Database, userId: string, connector: VendorConnector): Promise<UserToolRow[]> {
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

/**
 * The public registry snapshot (SCRUM-481): every enabled tool on an active
 * server, as a new user would get once each public service is connected, with
 * nothing read about any user. The public pages' filter applies, so gws_run
 * and the tools of a restricted plugin are never in it.
 */
export async function listPublicToolRows(db: Database): Promise<UserToolRow[]> {
  const rows = await db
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
    .where(and(eq(mcpServers.status, "active"), eq(tools.enabled, true), publiclyListedTool()))
    .orderBy(tools.namespacedName);
  return rows.map((t) => ({
    namespacedName: t.namespacedName,
    description: t.description ?? "",
    schema: (t.inputSchemaJson as Record<string, unknown>) ?? { type: "object" as const, properties: {} },
    requiredService: PLUGIN_SERVICE_MAP[t.serverSlug],
    readOnlyHint: t.readOnlyHint,
    destructiveHint: t.destructiveHint,
  }));
}

/** The registry row fields that say where a plugin server is reachable. Stated
 * once here, next to the function that turns it into a URL, so a consumer that
 * lists servers and a consumer that addresses one cannot drift apart. */
export type PluginServerRow = {
  slug: string;
  containerPort: number | null;
  githubRepoUrl: string | null;
};

/** URL of a plugin's MCP endpoint: locally-run plugins (githubRepoUrl set)
 * listen on localhost; containerized ones on their compose-network hostname,
 * unless DOCKER_HOST_OVERRIDE redirects (dev-against-remote-plugins). */
export function buildPluginServerUrl(server: PluginServerRow): string {
  if (server.githubRepoUrl) {
    return `http://localhost:${server.containerPort}/mcp`;
  }
  const dockerHostOverride = envValue("DOCKER_HOST_OVERRIDE");
  if (dockerHostOverride) {
    return `http://${dockerHostOverride}/mcp`;
  }
  return `http://dtrmcp-server-${server.slug}:${server.containerPort}/mcp`;
}

/** One MCP tool call on a fresh client: connect, call, end the session,
 * close. The client is closed whatever happens, and a failure to close never
 * replaces the call's own result or error. `signal` bounds the connect and
 * the call together. The plugin call and the vendor call
 * (`upstream-call.ts`) are both this, with their own URL and headers.
 *
 * The server is told the session is over (`endClientSession`), because a
 * close alone leaves it holding the session, and a plugin's session holds
 * the user's access token. That request is not waited for: the caller has
 * its answer, and a vendor's server is a round trip away. */
export async function callMcpToolOnce(opts: {
  url: URL | string;
  headers: Record<string, string>;
  toolName: string;
  args: Record<string, unknown>;
  clientName: string;
  signal?: AbortSignal;
}): Promise<Awaited<ReturnType<Client["callTool"]>>> {
  const transport = new StreamableHTTPClientTransport(new URL(opts.url), {
    requestInit: { headers: opts.headers },
  });
  const client = new Client({ name: opts.clientName, version: "0.1.0" }, { capabilities: {} });
  const params = { name: opts.toolName, arguments: opts.args };
  try {
    if (!opts.signal) {
      await client.connect(transport);
      return await client.callTool(params);
    }
    await client.connect(transport, { signal: opts.signal });
    return await client.callTool(params, undefined, { signal: opts.signal });
  } finally {
    void endClientSession(transport, opts.url, opts.headers);
    await client.close().catch(() => undefined);
  }
}

/** One-shot per-user-token plugin call: fresh StreamableHTTP client with the
 * X-User-Token header. (Tokenless calls use the shared ConnectionPool
 * instead, see pool.ts.) */
export async function callPluginToolOnce(opts: {
  serverUrl: string;
  userToken: string;
  toolName: string;
  args: Record<string, unknown>;
  clientName: string;
  /** What the plugin is handed beside the token (SCRUM-471,
   * `pluginContextHeaders`). The token is set last, so none replaces it. */
  contextHeaders?: Record<string, string>;
}): Promise<Awaited<ReturnType<Client["callTool"]>>> {
  return callMcpToolOnce({
    url: opts.serverUrl,
    headers: { ...opts.contextHeaders, "X-User-Token": opts.userToken },
    toolName: opts.toolName,
    args: opts.args,
    clientName: opts.clientName,
  });
}
