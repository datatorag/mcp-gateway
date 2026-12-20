import { eq } from "drizzle-orm";
import type { Database } from "@datatorag-mcp/db";
import { mcpServers } from "@datatorag-mcp/db";
import { NAMESPACE_SEPARATOR } from "../plugin-manager";
import { PLUGIN_SERVICE_MAP, getServiceToken } from "../service-token";
import { buildPluginServerUrl, callPluginToolOnce } from "../user-tools";
import { callUpstreamTool } from "../upstream-call";
import { supersededPlugin, vendorServed } from "../upstream-tools";
import { GWS_RUN_REFUSAL } from "../gws-run-access";
import { accessFor } from "../access/access";

/**
 * Two things live here, and they are no longer one feature.
 *
 * The WRITE CLASSIFICATION — `isWriteTool`, `ALWAYS_WRITE_TOOLS`,
 * `classifyWrite`, `stripAccountArg` — is the product's security policy for
 * which tool calls a user has to approve. The agent runtime consumes it (see
 * `src/mastra/mcp/client.ts`, which sets `requireApproval` from it); it does
 * not depend on the runtime, which is why it outlived the hand-rolled loop
 * that used to be its only caller.
 *
 * `executeUserTool` and its helpers are the direct, non-agent tool call behind
 * POST /api/playground/call — the per-service tool tester on the connections
 * page. That path never went through the agent loop and is untouched by its
 * removal. The connected-service policy and plugin-invocation mechanics it
 * shares with the MCP front door live in ../user-tools.
 */

/** Thrown for pre-flight tool-call failures the route maps to a specific
 * HTTP status (mirrors what /api/playground/call returned before this
 * extraction). Genuine execution-time failures (network/connection errors
 * from the plugin call) propagate as plain Errors instead — the route maps
 * those to 500, same as before. */
export class ToolCallError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "ToolCallError";
    this.status = status;
  }
}

// Verbs (as `_`-delimited tokens in a tool's action name) that indicate the
// tool MUTATES state. Reads (list/get/search/read/freebusy/…) never match.
// Matching a token (not a substring) keeps `directory_search` a read while
// `docs_create` / `gmail_send` / `sheets_append` / `slides_batch_update` are
// writes. `run`/`exec`/`execute` cover arbitrary-operation runners (e.g.
// gws_run) that carry no other verb.
const WRITE_VERBS = new Set([
  "create", "update", "delete", "write", "send", "reply", "forward",
  "append", "add", "insert", "mark", "complete", "save", "transition",
  "respond", "move", "copy", "edit", "remove", "upload", "batch",
  "run", "exec", "execute", "publish", "share", "grant", "revoke",
  "archive", "trash", "rename", "submit", "restore", "cancel", "clear",
  // SCRUM-366: `notion_duplicate_page` creates a page. Without this it was a
  // write only by the fail-closed default, one allowlist entry from running
  // unprompted.
  "duplicate",
  // SCRUM-454: `slack_message_post` posts a message as the user. Without this
  // it was a write only by the fail-closed default.
  "post",
  // SCRUM-501: `notion_attach_file` puts a file on a page. The reads that
  // name an attachment end in `attachment`, a different token.
  "attach",
]);

/** The floor of the write classification: whether a namespaced tool mutates
 * state, judged by the action segment's verb tokens. Call {@link classifyWrite}
 * rather than this — it is the floor plus the escalation list below. */
export function isWriteTool(namespacedName: string): boolean {
  const sep = namespacedName.indexOf(NAMESPACE_SEPARATOR);
  const action = sep === -1 ? namespacedName : namespacedName.slice(sep + NAMESPACE_SEPARATOR.length);
  return action
    .toLowerCase()
    .split("_")
    .some((token) => WRITE_VERBS.has(token));
}

/**
 * Tools that must be treated as writes even though their name reads as one.
 *
 * This list can only ever RAISE a tool to "write". KNOWN_READ_TOOLS below can
 * mark a tool as a read, but never one whose name carries a write verb — the
 * verb floor is checked first, so nothing can dig under it.
 *
 * It lives in source, in this file, on purpose. Which of our tools can change
 * a user's data is a security decision, and a security decision belongs
 * somewhere a reviewer sees it in a diff — not in a value we fetch at runtime
 * from the very servers the gate exists to protect the user from.
 *
 * Currently empty, and that is a measurement rather than an oversight: every
 * tool in the registry today is already classified correctly by the verb
 * heuristic (see the classification snapshot test, which asserts exactly that,
 * tool by tool).
 */
export const ALWAYS_WRITE_TOOLS: ReadonlySet<string> = new Set<string>([]);

/**
 * The tools the gate lets run WITHOUT approval — every tool not named here
 * (and not carrying a write verb, which is checked first) is treated as a
 * write and prompts.
 *
 * This inverts the gate's old default. The verb heuristic used to be a
 * denylist: a name with no recognised write verb classified as a read and ran
 * unprompted, so a NEW tool with a verb nobody anticipated ("sync", "apply",
 * "merge"…) would have walked past the approval prompt in silence. Now the
 * unknown fails closed: the worst a surprising name can do is prompt when it
 * didn't need to.
 *
 * Seeded from the tool registry as of the inversion — the exact set the
 * classification snapshot test recorded as reads — so every tool that existed
 * that day behaves precisely as it did before. Like the escalation list above,
 * it lives in source so that granting a tool unprompted execution is a
 * reviewed, diff-visible decision, never a value fetched at runtime from the
 * servers the gate protects against. When a new read tool ships, its entry
 * here and its snapshot entry land in the same reviewed commit.
 *
 * Ordered by name so additions land as additions, not churn.
 */
export const KNOWN_READ_TOOLS: ReadonlySet<string> = new Set<string>([
  "atlassian-mcp__confluence_get_attachment",
  "atlassian-mcp__confluence_get_comments",
  "atlassian-mcp__confluence_get_page",
  "atlassian-mcp__confluence_list_pages",
  "atlassian-mcp__confluence_search",
  "atlassian-mcp__jira_get_attachment",
  "atlassian-mcp__jira_get_comments",
  "atlassian-mcp__jira_get_issue",
  "atlassian-mcp__jira_get_transitions",
  "atlassian-mcp__jira_list_fields",
  "atlassian-mcp__jira_list_issue_links",
  "atlassian-mcp__jira_list_worklogs",
  "atlassian-mcp__jira_search",
  "atlassian-mcp__jira_search_users",
  // The Brevo connector (SCRUM-468): its eleven reads. The recipients export
  // is a POST that changes nothing; it starts a file Brevo builds.
  "brevo-mcp__account_get",
  "brevo-mcp__campaign_export_recipients",
  "brevo-mcp__campaign_get",
  "brevo-mcp__campaigns_list",
  "brevo-mcp__contact_get",
  "brevo-mcp__contacts_search",
  "brevo-mcp__email_log",
  "brevo-mcp__email_stats",
  "brevo-mcp__lists_get",
  "brevo-mcp__process_get",
  "brevo-mcp__templates_get",
  "gws-mcp__calendar_freebusy",
  "gws-mcp__calendar_get_event",
  "gws-mcp__calendar_list_calendars",
  "gws-mcp__calendar_list_events",
  "gws-mcp__calendar_suggest_time",
  "gws-mcp__contacts_directory_search",
  "gws-mcp__contacts_get",
  "gws-mcp__contacts_list",
  "gws-mcp__contacts_search",
  "gws-mcp__docs_get",
  "gws-mcp__drive_get_file",
  "gws-mcp__drive_get_file_permissions",
  "gws-mcp__drive_list_recent_files",
  "gws-mcp__drive_read_file",
  "gws-mcp__drive_search",
  "gws-mcp__gmail_get_attachment",
  "gws-mcp__gmail_get_draft",
  "gws-mcp__gmail_list",
  "gws-mcp__gmail_list_drafts",
  "gws-mcp__gmail_list_filters",
  "gws-mcp__gmail_list_labels",
  "gws-mcp__gmail_read",
  "gws-mcp__gmail_read_thread",
  "gws-mcp__gmail_search",
  "gws-mcp__sheets_find_rows",
  "gws-mcp__sheets_get_metadata",
  "gws-mcp__sheets_query",
  "gws-mcp__sheets_read",
  "gws-mcp__slides_get",
  "gws-mcp__tasks_list",
  "gws-mcp__tasks_list_tasks",
  "notion-mcp__notion_get_comments",
  "notion-mcp__notion_get_database",
  "notion-mcp__notion_get_page",
  "notion-mcp__notion_list_meeting_notes",
  "notion-mcp__notion_list_users",
  "notion-mcp__notion_query_data_source",
  "notion-mcp__notion_search",
  // The PostHog connector (SCRUM-471): all ten tools are reads.
  "posthog-mcp__posthog_dashboards_list",
  "posthog-mcp__posthog_error_issues_list",
  "posthog-mcp__posthog_events_list",
  "posthog-mcp__posthog_hogql_query",
  "posthog-mcp__posthog_insight_get",
  "posthog-mcp__posthog_insights_list",
  "posthog-mcp__posthog_persons_search",
  "posthog-mcp__posthog_project_get",
  "posthog-mcp__posthog_trends_query",
  "posthog-mcp__posthog_web_overview",
  "slack-mcp__slack_channel_history",
  "slack-mcp__slack_channels_list",
  "slack-mcp__slack_files_list",
  "slack-mcp__slack_messages_search",
  "slack-mcp__slack_thread_read",
  "slack-mcp__slack_users_lookup",
]);

/**
 * Whether a tool must be user-approved before it is allowed to run.
 *
 * Deliberately decided from the tool's NAME and this file's escalation list,
 * and from nothing the plugin server told us about itself. We used to consult
 * the MCP `readOnlyHint` annotation and trust it over the heuristic. That made
 * a server's own claim about a tool authoritative over whether that tool is
 * gated — a server could mark a destructive tool read-only and walk straight
 * past the approval prompt. The MCP specification is explicit that annotations
 * are hints and must not be treated as guarantees; we were treating one as a
 * security control.
 *
 * Reading it was worth nothing even before that: measured across the whole
 * enabled registry, the annotation agreed with this heuristic on every single
 * tool and has never once changed an outcome. So this is not a patched bypass,
 * it is a deleted one — the code that could be lied to is gone.
 *
 * Decision order, and why it is that order:
 *   1. escalation list says write        → write (a human said so)
 *   2. name carries a write verb         → write (the floor; even a
 *      KNOWN_READ_TOOLS entry cannot lower a write-verbed name)
 *   3. name is in KNOWN_READ_TOOLS       → read  (a human reviewed it)
 *   4. otherwise                         → write (fail closed: unrecognised
 *      tools prompt until someone classifies them)
 *
 * Both sets are parameters with defaults so the raise-only and fail-closed
 * properties are testable without reaching into module state.
 */
export function classifyWrite(
  namespacedName: string,
  alwaysWrite: ReadonlySet<string> = ALWAYS_WRITE_TOOLS,
  knownRead: ReadonlySet<string> = KNOWN_READ_TOOLS
): boolean {
  if (alwaysWrite.has(namespacedName)) return true;
  if (isWriteTool(namespacedName)) return true;
  return !knownRead.has(namespacedName);
}

/**
 * Tool arguments with any `account` key removed.
 *
 * The playground acts as the user's DEFAULT account for a service, always. Our
 * plugins accept an `account` argument so an API caller can pick between
 * several connected mailboxes or calendars, but the playground has no UI for
 * choosing one and no way to show which one a result came from, so letting the
 * model pick would mean it silently guessing on the user's behalf.
 *
 * Whether the playground should support multiple accounts is a product
 * question, and a fair one — but it is not a question that changes its answer
 * because we changed which library runs the agent loop. Anything that swaps
 * machinery under a feature has to leave the feature behaving as it did.
 *
 * Non-objects are returned untouched, and an object without the key is returned
 * as-is rather than needlessly copied.
 */
export function stripAccountArg<T>(args: T): T {
  if (args === null || typeof args !== "object" || Array.isArray(args)) return args;
  if (!("account" in (args as Record<string, unknown>))) return args;
  const { account: _account, ...rest } = args as Record<string, unknown>;
  return rest as T;
}

export function parseNamespacedName(namespacedName: string): {
  serverSlug: string;
  toolName: string;
} {
  const separatorIndex = namespacedName.indexOf(NAMESPACE_SEPARATOR);
  if (separatorIndex === -1) {
    throw new ToolCallError(`Invalid tool name: ${namespacedName}`, 400);
  }
  return {
    serverSlug: namespacedName.slice(0, separatorIndex),
    toolName: namespacedName.slice(
      separatorIndex + NAMESPACE_SEPARATOR.length
    ),
  };
}

/** Flattens an MCP CallToolResult to the { text, isError } shape the
 * /api/playground/call route consumes: all `content[].text` blocks joined
 * with "\n"; isError only when the result explicitly says so. */
export function flattenToolResult(result: {
  content?: Array<{ type: string; text?: string }>;
  isError?: boolean;
}): { text: string; isError: boolean } {
  const text = (result.content ?? [])
    .filter((c) => c.type === "text" && c.text)
    .map((c) => c.text as string)
    .join("\n");
  return { text, isError: result.isError === true };
}

/**
 * Executes one namespaced tool for POST /api/playground/call — the connections
 * page's tool tester (slug split, PLUGIN_SERVICE_MAP, getServiceToken,
 * one-shot client — see user-tools.ts). Strips any `account` key from args:
 * that surface always uses the user's default account for the service, and the
 * multi-account limitation is accepted for v1.
 *
 * Throws a ToolCallError (with an HTTP status) for pre-flight failures
 * (bad name, unknown server, no service mapping, service not connected) so
 * the route can map them to the same status codes it always has. Plugin
 * connection/execution failures propagate as plain Errors — the route
 * maps those to 500, same as before.
 */
export async function executeUserTool(
  db: Database,
  userId: string,
  namespacedName: string,
  args: Record<string, unknown>
): Promise<{ text: string; isError: boolean }> {
  const { serverSlug, toolName } = parseNamespacedName(namespacedName);

  // SCRUM-419: gws_run is refused here for an account not on its allowlist,
  // as on the MCP path; this route does not consult the listing.
  if ((await accessFor(db, userId).tool(namespacedName)).state === "off") {
    throw new ToolCallError(GWS_RUN_REFUSAL, 403);
  }

  const vendor = vendorServed(serverSlug);
  const [mcpServer] = await db
    .select({
      id: mcpServers.id,
      containerPort: mcpServers.containerPort,
      githubRepoUrl: mcpServers.githubRepoUrl,
    })
    .from(mcpServers)
    // SCRUM-511: a vendor's tools hang off the connector's own registry
    // row, and the plugin it replaced answers to nothing.
    .where(eq(mcpServers.slug, vendor ? vendor.pluginSlug : serverSlug))
    .limit(1);

  if (!mcpServer || supersededPlugin(serverSlug)) {
    throw new ToolCallError(`Unknown server: ${serverSlug}`, 400);
  }

  const requiredService = vendor ? vendor.id : PLUGIN_SERVICE_MAP[serverSlug];
  if (!requiredService) {
    throw new ToolCallError(`No service mapping for ${serverSlug}`, 400);
  }

  const cleanArgs = stripAccountArg(args);

  const userToken = await getServiceToken(db, userId, requiredService);
  if (!userToken) {
    throw new ToolCallError(
      "Service not connected. Please connect from the dashboard first.",
      403
    );
  }

  const result = vendor
    ? await callUpstreamTool({
        url: vendor.upstream.url,
        serviceName: vendor.displayName,
        token: userToken,
        toolName,
        args: cleanArgs,
        clientName: "datatorag-playground",
      })
    : await callPluginToolOnce({
        serverUrl: buildPluginServerUrl({ slug: serverSlug, ...mcpServer }),
        userToken,
        toolName,
        args: cleanArgs,
        clientName: "datatorag-playground",
      });
  return flattenToolResult(
    result as { content?: Array<{ type: string; text?: string }>; isError?: boolean }
  );
}
