import { SCENARIOS } from "./tests/scenarios";
import { parseScope } from "./tests/scope";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListToolsRequestSchema,
  McpError,
  type CallToolRequest,
  type CallToolResult,
  type GetPromptRequest,
} from "@modelcontextprotocol/sdk/types.js";
import { getAllSkills } from "@/lib/skills";
import {
  findSkill,
  searchSkills,
  skillApplyText,
  skillSummary,
  echoName,
  topResultKind,
} from "./skills-catalogue";
import { trackCallHeldForUser, trackConnectLinkEvent, trackSkillApplied, trackSkillEvent, trackSkillSearched } from "./track";
import { gwsRunFields } from "./usage/gws-run-fields";
import { argumentNames } from "./usage/argument-names";
import { EVENTS } from "../lib/analytics";
import { GENERIC_ERROR_MESSAGE, UserFacingError } from "../lib/errors";
import { createUserSkill, deleteUserSkill, forkSkill, updateUserSkill, type WriteResult } from "./skills/catalogue-store";
import { eq, and } from "drizzle-orm";
import type { Database } from "@datatorag-mcp/db";
import { mcpServers, tools } from "@datatorag-mcp/db";
import { argumentRefusalText, validateArguments } from "./argument-validation";
import { holdForUser } from "./ask-first";
import { PoolTimeoutError, type ConnectionPool } from "./pool";
import { NAMESPACE_SEPARATOR } from "./plugin-manager";
import { callUpstreamTool, upstreamErrorNote } from "./upstream-call";
import {
  hasUpstreamCallRule,
  listUpstreamTools,
  supersededPlugin,
  upstreamListingKey,
  upstreamUsageName,
  vendorServed,
} from "./upstream-tools";
import {
  PLUGIN_SERVICE_MAP,
  ambiguousAccountMessage,
  resolveServiceToken,
  defaultAccountOf,
  pluginContextHeaders,
  countServiceAccounts,
} from "./service-token";
import {
  listUserToolRows,
  buildPluginServerUrl,
  callPluginToolOnce,
  type UserToolRow,
} from "./user-tools";
import {
  accountsGrantingScope,
  listConnectedAccounts,
} from "./connected-accounts";
import { trackToolCall } from "./track";
import { trackMcpToolsListed } from "./mcp-analytics";
import { msSince, poolStats, timed, timingProps, type PhaseTimings } from "./mcp-timings";
import { checkCallAllowance } from "./billing/enforce";
import { GWS_RUN_REFUSAL } from "./gws-run-access";
import { accessFor, displayableAccounts, listUsableServiceIds, usableAccounts, type AccessView } from "./access/access";
import { GWS_RUN_TOOL } from "./access/restricted-tools";
import { isRestricted, type VisibilityDecl } from "./access/visibility";
import {
  checkScopeForTool,
  missingAccessFor403,
  missingScopeMessage,
  rewriteScopeError,
  scopeDelta,
  GOOGLE_WORKSPACE_SERVICE,
  MISSING_SCOPE_ERROR_MARKER,
} from "./scope-grant";
import { isScopeRefusal, PLUGIN_ERROR_META_KEY, pluginFailureOf, type PluginFailure } from "./usage/classify";
import { grantLine, type ConnectedAccountLine } from "./account-grant-line";
import { cleanWorkspaceName } from "./untrusted-text";
import { getConnectableService, PUBLIC_SERVICE_IDS } from "@/app/dashboard/connections/service-registry";
import { connectionDead } from "./refresh-failure";
import { crossFile, filePathsFor } from "./file-crossing";
import { createDownloadLink, createUploadLink, DOWNLOAD_TOOL, revokeCarriedLinks, UPLOAD_TOOL } from "./file-download";
import { downloadDepsFor } from "./file-download-route";
import { sourceResolversFor } from "./file-source";
import type { Surface } from "./scope-grant";
import {
  markNotConnected,
  notConnectedReasonFor,
  NOT_CONNECTED_ERROR_MARKER,
  notConnectedResult,
  withoutNotConnectedMark,
  type NotConnectedReason,
} from "./not-connected";
import { issueConnectLink, type ConnectLinkPath } from "./connect-links";
import { isDuplicateProvider } from "./connect-duplicate";
import { CONNECT_TOOL, CONNECT_TOOL_DESCRIPTION, connectToolResult } from "./connect-tool";
import { promptConnect, supportsUrlElicitation, type CallExtra } from "./connect-elicitation";
import { SCRAPE_TOOLS } from "./scrape/tools";
import { runScrapeTool, scrapeConfig, scrapeResult } from "./scrape/run";

/** What one tracked path of a tool call says about it. The rest (who called,
 * through which client, in which test run, with which argument names) is the
 * same for every path of one call and is added by the call's `track`. */
type TrackedCall = Omit<
  Parameters<typeof trackToolCall>[1],
  "userId" | "clientId" | "clientName" | "testRunId" | "argumentNames"
>;

const ACCOUNT_PARAM_SCHEMA = {
  type: "string",
  description:
    "Optional email address of the connected account to use (e.g. 'user@gmail.com'). If omitted, the default account is used.",
} as const;

/** The words for a failed refresh (SCRUM-190). The reconnect answer carries
 * the not-connected mark that pauses a schedule; the others do not.
 * A refusal of the user's grant that the dead rule does not yet call dead
 * (a first strike for any provider but Google) is said as the stored
 * credential having stopped working, the words the forced-refresh 401 path
 * uses for a grant it cannot settle: the provider answered, so it is not said
 * as silence. A refusal of our own client (`invalid_client`) is not about the
 * user's grant and keeps the transient words.
 * A provider that did not respond is not a broken connection: the call's
 * error goes back to the agent, which may try again within the run, and a
 * scheduled run that ends normally is recorded as succeeded, counts no
 * failure toward the auto-pause, and runs again at its next scheduled time. */
export function refreshFailedMessage(
  failed: {
    service: string;
    accountEmail: string | null;
    reconnectNeeded: boolean;
    grantRefused?: boolean;
  },
  connectUrl: string
): string {
  const service = getConnectableService(failed.service)?.name ?? failed.service;
  if (failed.reconnectNeeded) {
    const account = failed.accountEmail ? ` ${failed.accountEmail}` : "";
    return `Your ${service} account${account} needs reconnecting: ${service} no longer accepts the access it granted. Reconnect it at ${connectUrl}.`;
  }
  if (failed.grantRefused) return refusedCredentialMessage(failed.service, failed.accountEmail);
  return `${service} did not respond to a token refresh just now. Try the call again in a moment.`;
}

/** A stored credential the provider refused at call time, when a refresh
 * did not settle whether the grant is gone (SCRUM-180): the account is named,
 * because it is connected, and the likely cause is said as likely. */
export function refusedCredentialMessage(service: string, accountEmail: string | null): string {
  const name = getConnectableService(service)?.name ?? service;
  const account = accountEmail ? ` for ${accountEmail}` : "";
  return `The stored ${name} credential${account} stopped working; it may have been revoked. Reconnect it.`;
}

/** The provider refused the stored access token, and a refresh issued a new
 * one: the account is fine, and the call is worth one more try. */
export function reissuedTokenMessage(service: string, accountEmail: string | null): string {
  const name = getConnectableService(service)?.name ?? service;
  const account = accountEmail ? ` for ${accountEmail}` : "";
  return `${name} refused the stored access token${account}, and a new one was issued just now. Try the call again.`;
}

/** The fields a user's skill is saved from (SCRUM-226); one definition for
 * skills_create and skills_update. */
const SKILL_FIELDS = {
  title: { type: "string", description: "Query-shaped, like a published skill's title." },
  situation: { type: "string", description: "The problem, in your words. Optional." },
  produces: { type: "string", description: "What the run produces. Optional." },
  source: { type: "string", description: "The skill file itself, markdown with frontmatter." },
  tools: { type: "array", items: { type: "string" }, description: "The tools it uses, by name." },
  accounts: { type: "string", enum: ["single", "multiple"], description: "Optional; single by default." },
} as const;

/** The answer to a write: the saved skill's identity, or the reason it was
 * refused in plain words, never an error. */
function writeAnswer(result: WriteResult, verb: string): string {
  if (result.ok) {
    return JSON.stringify({
      [verb]: true,
      slug: result.skill.slug,
      version: result.skill.version,
      layer: result.skill.layer,
      title: result.skill.title,
      forkedFrom: result.skill.forkedFrom,
      note:
        result.skill.layer === "yours"
          ? "This is your version. It runs in place of any published skill with the same slug, for you only."
          : undefined,
    });
  }
  switch (result.reason) {
    case "invalid":
      return `Not ${verb}: ${result.field}: ${result.error}.`;
    case "cap":
      return `Not ${verb}: you already have ${result.cap} skills of your own, which is the limit. Delete one first.`;
    case "exists":
      return `Not ${verb}: you already have your version of that skill. Update it with skills_update, or delete it to start again.`;
    case "not_found":
    default:
      return `No skill of yours by that slug${verb === "forked" ? ", and no published skill either" : ""}. Call skills_search to see what you have.`;
  }
}

type BuiltinResult = {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  /** A metered built-in's failure that is ours or a provider's carries the
   * plugins' marker (`datatorag.com/error`), read the same way (SCRUM-510). */
  _meta?: Record<string, unknown>;
};

/** The scrape tools' answer when their settings are absent. Not reached
 * through a session, which neither lists nor dispatches them then. */
const SCRAPE_OFF: BuiltinResult = {
  content: [{ type: "text", text: "Scraping is not configured on this service." }],
  isError: true,
};

/**
 * A missing or malformed `run_id`, refused in the words a VALIDATION
 * failure is refused in (SCRUM-303).
 *
 * Not cosmetic. The contract check probes every read tool with `{}` and
 * requires an error that reads as "you left out an argument"; a built-in is
 * served by a raw request handler with nothing validating its input schema
 * first, so without this the runner's own two read tools answer "No run with
 * that id." and the first baseline contains two failures that mean nothing.
 * A suite whose first run cries wolf is a suite people learn to skim.
 */
function missingRunId(value: unknown, tool: string): BuiltinResult | null {
  if (typeof value === "string" && value.trim() !== "") return null;
  return {
    content: [
      {
        type: "text" as const,
        text: `${tool}: run_id is required. Pass the run id that tests_run returned.`,
      },
    ],
    isError: true,
  };
}

/** Whether a built-in is one an ordinary user's MCP client is served: it is
 * not restricted and not kept off the MCP surface. The open tool list and
 * the docs' all-tools page both ask this, so they cannot differ. */
export function isPublicBuiltin(t: VisibilityDecl & { surfaces?: readonly string[] }): boolean {
  return !isRestricted(t) && (!t.surfaces || t.surfaces.includes("mcp"));
}

/**
 * Gateway built-in tools — served by this process, no plugin behind them.
 *
 * This registry IS the metering boundary for built-ins (SCRUM-66).
 * ListTools appends exactly these definitions, and CallTool dispatches every
 * name found here through one shared path that emits a tool_call event with
 * `builtin: true` — which classifies to metered:false, so the event reaches
 * analytics and neither billing sink runs (see usage/classify.ts). Before the
 * registry, the two built-ins were handled inline and emitted nothing; that
 * silence was undocumented, so a third built-in would have inherited it by
 * default. An entry added here inherits emission and non-metering by
 * construction, and mcp-server.builtins.test.ts iterates the registry, so a
 * new entry is covered without anyone remembering to cover it.
 *
 * `visibility` and `entitledTo` (from `VisibilityDecl`, `access/visibility.ts`)
 * are who the tool is for. Absent is public, for everyone. `"restricted"`
 * serves it only to users who match one of `entitledTo`; the runner and
 * scrape tools are restricted to `staff`, `users.role = 'admin'`
 * (SCRUM-302). Enforced in BOTH directions by `visibleBuiltins` and
 * `findVisibleBuiltin` below: the listing filter is presentation, the call
 * lookup is the guard, and a guard that lives only in the listing is not
 * one. */
export const BUILT_IN_TOOLS: (VisibilityDecl & {
  definition: {
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
  };
  /** DECLARED approval requirement (SCRUM-188), read by the agent's tool
   * wrapper. Built-ins live outside the plugin registry, so the name-based
   * classifier's snapshot suites must never carry them — the declaration
   * lives here, in the same object a new built-in is added to, so
   * classification cannot be forgotten separately from creation. A parity
   * test asserts every entry declares one. "read" runs unprompted; anything
   * that changes state declares "write" and gets the confirm card. */
  approval: "read" | "write";
  /** Counted as one call, like a plugin tool (SCRUM-420). Absent on every
   * entry but the one that moves a file through the gateway's memory. The
   * dispatch also reports a metered entry's own `isError`, so a refusal is
   * classified the way a plugin's refusal is. */
  metered?: true;
  /** Needs a person in the conversation: it answers something only a
   * person can act on. Hidden from, and refused in, a session built with
   * `unattended` (a skill run), in both the listing and the call lookup. */
  attended?: true;
  /** The surfaces the tool is served on; absent means every one. `connect`
   * is MCP only (SCRUM-466): the agent has its own connect card. Applied with
   * `attended`, to the listing and the call lookup alike. */
  surfaces?: Surface[];
  /** Served only while this answers true, read when a session is built:
   * absent means always. The scrape tools (SCRUM-510) are off without their
   * token and host hash key, neither listed nor callable. */
  available?: () => boolean;
  handler: (
    args: Record<string, unknown> | undefined,
    /** `pool` is here for the test runner (SCRUM-303), which builds a second
     * in-process server and needs the same plugin connections this one uses.
     * Passed through rather than reached for as a singleton: the server is
     * already given its pool, and a module-level one would be a second
     * lifetime to get wrong. */
    ctx: {
      db: Database;
      userId: string;
      connectionsUrl: string;
      pool: ConnectionPool;
      /** Absolute origin of this gateway, or "" when the session was built
       * without one. */
      baseUrl: string;
      surface: Surface;
      /** A connect link for this user and provider, or null when none can be
       * made on this surface (SCRUM-466). */
      /** A connect link for this user and provider, or null when none can
       * be made on this surface (SCRUM-466). With `prompt`, the link is also
       * sent as a URL elicitation when the client declared one, never
       * awaited. */
      connectLink: (service: string, prompt?: boolean) => Promise<string | null>;
    }
  ) => Promise<BuiltinResult>;
})[] = [
  /* THE TEST RUNNER, AS THREE TOOLS (SCRUM-303). Admin-only: they are
   * filtered out of tools/list for everyone else AND refused by the call
   * lookup, so a non-admin naming one gets the answer a name nobody ever
   * registered gets.
   *
   * They exist so the daily check is three calls rather than a person
   * reading a sheet and executing it by hand, and so the same thing the
   * dashboard page does is available to whatever is driving the day. */
  {
    definition: {
      name: "tests_run",
      description:
        "Start a run of the gateway's own test suite. Returns at once with a run id; poll tests_status for progress and read tests_results when it finishes. Optionally scope the run to one scenario or to named case ids, but not both. A scenario is one service's lifecycle, run in order. Refuses if a run is already going, and names the one that is.",
      inputSchema: {
        type: "object" as const,
        properties: {
          scenario: {
            type: "string",
            // The REGISTERED scenarios, not the planned ones. Advertising a
            // key that does not exist yet is how an agent is invited to ask
            // for an empty run.
            enum: SCENARIOS.map((s) => s.key),
            description:
              "Run only this service's lifecycle, its steps in order. Omit to run everything.",
          },
          case_ids: {
            type: "array",
            items: { type: "string" },
            description: 'Run only these cases, by id (for example ["D15", "C1"]).',
          },
        },
      },
    },
    /* WRITE, not read: a run sends mail and creates files. The send guard
     * bounds where that mail goes; it does not make the run read-only. */
    approval: "write",
    visibility: "restricted",
    entitledTo: ["staff"],
    handler: async (args, { db, userId, pool }) => {
      /* ONE PARSER, SHARED WITH THE ADMIN ROUTE. This path is driven by a
       * model, so the ordinary emissions are the ones that used to widen:
       * an empty list meaning "no filter", a bare string where an array is
       * declared, a number where a key is. Every one of them ran the whole
       * suite and sent real mail. */
      const parsed = parseScope(args ?? {});
      if (!parsed.ok) {
        return { content: [{ type: "text" as const, text: parsed.error }], isError: true };
      }
      const scope = parsed.scope;

      const { startTestRun } = await import("./tests/execute");
      const started = await startTestRun({ db, pool, userId, trigger: "mcp", scope });
      if (!started.ok && started.reason === "empty_scope") {
        return {
          content: [
            {
              type: "text" as const,
              text: "That scope selects no cases, so there is nothing to run. An empty run would finish with no failures and read as a pass.",
            },
          ],
          isError: true,
        };
      }
      if (!started.ok) {
        return {
          content: [
            {
              type: "text" as const,
              text: `A run is already in progress: ${started.runId}. Wait for it, or read its results.`,
            },
          ],
          isError: true,
        };
      }
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ run_id: started.runId, status: "running", cases: started.cases }, null, 2),
          },
        ],
      };
    },
  },
  {
    definition: {
      name: "tests_status",
      description:
        "Progress of one test run: its status, when it started and finished, the gateway and plugin shas it ran against, how many results are in, and the totals so far.",
      inputSchema: {
        type: "object" as const,
        properties: { run_id: { type: "string", description: "The run id tests_run returned" } },
        required: ["run_id"],
      },
    },
    approval: "read",
    visibility: "restricted",
    entitledTo: ["staff"],
    handler: async (args, { db }) => {
      const invalid = missingRunId(args?.run_id, "tests_status");
      if (invalid) return invalid;
      const { readRunStatus } = await import("./tests/read");
      const status = await readRunStatus(db, String(args?.run_id));
      if (!status) {
        return { content: [{ type: "text" as const, text: "No run with that id." }], isError: true };
      }
      return { content: [{ type: "text" as const, text: JSON.stringify(status, null, 2) }] };
    },
  },
  {
    definition: {
      name: "tests_results",
      description:
        "Results of one test run. Defaults to everything that is NOT a pass, because that is what a run is read for; the passes are in the totals. At most 100 results per call, with a cursor for the next page. Pass against with another run id to get the diff between the two instead.",
      inputSchema: {
        type: "object" as const,
        properties: {
          run_id: { type: "string", description: "The run to read" },
          against: {
            type: "string",
            description: "Another run id. Returns the diff between the two runs instead of a result list.",
          },
          status: {
            type: "array",
            items: { type: "string", enum: ["pass", "fail", "skip", "uncovered"] },
            description: "Filter to these statuses. Omit for everything that is not a pass.",
          },
          cursor: { type: "string", description: "Continue a previous page" },
        },
        required: ["run_id"],
      },
    },
    approval: "read",
    visibility: "restricted",
    entitledTo: ["staff"],
    handler: async (args, { db }) => {
      const invalid = missingRunId(args?.run_id, "tests_results");
      if (invalid) return invalid;
      const { readRunResults, readRunDiff } = await import("./tests/read");
      const runId = String(args?.run_id);
      const against = args?.against;
      if (typeof against === "string" && against !== "") {
        const diff = await readRunDiff(db, runId, against);
        if (!diff) {
          return { content: [{ type: "text" as const, text: "One of those runs does not exist." }], isError: true };
        }
        return { content: [{ type: "text" as const, text: JSON.stringify(diff, null, 2) }] };
      }
      const statuses = Array.isArray(args?.status)
        ? args.status.filter((s): s is string => typeof s === "string")
        : undefined;
      const page = await readRunResults(db, runId, {
        statuses,
        cursor: typeof args?.cursor === "string" ? args.cursor : undefined,
      });
      if (!page) {
        return { content: [{ type: "text" as const, text: "No run with that id." }], isError: true };
      }
      return { content: [{ type: "text" as const, text: JSON.stringify(page, null, 2) }] };
    },
  },
  /* THE SKILL CATALOGUE AS TOOLS (SCRUM-224), for clients that render tools
   * only. Both read the one catalogue the public pages, the dashboard and
   * the prompts read; `skills_get` hands over EXACTLY the text the prompt
   * hands over, so a model gets the same bytes whichever door it came
   * through. Noun-first names, per HQ decision, so they read like every
   * other registry tool. Read-only: they change nothing anywhere. */
  {
    approval: "read",
    definition: {
      name: "skills_search",
      description:
        "Search the published skill catalogue: routines that tell an agent what to do with the user's connected accounts and in what order. Returns each matching skill's slug, title, the situation it is for, what it produces, the tools it uses, the services it needs, and whether this user has them connected. Call skills_get with a slug to load one into this session.",
      inputSchema: {
        type: "object" as const,
        properties: {
          query: {
            type: "string",
            description:
              "Free text matched against titles, situations, outcomes and tool names. Omit to list every skill.",
          },
        },
      },
    },
    handler: async (args, { db, userId }) => {
      const query = typeof args?.query === "string" ? args.query : null;
      const [matches, connected] = await Promise.all([
        searchSkills(userId, query),
        listUsableServiceIds(db, userId),
      ]);
      // Search text is user content: the event carries its length, the
      // result count and the top result's kind, never the string.
      void trackSkillSearched(db, userId, {
        queryLength: (query ?? "").length,
        results: matches.length,
        topResult: topResultKind(matches),
        surface: "mcp",
      });
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              skills: matches.map((skill) => skillSummary(skill, connected)),
              how_to_apply: "Call skills_get with a slug; follow the returned skill exactly as written.",
            }),
          },
        ],
      };
    },
  },
  {
    approval: "read",
    definition: {
      name: "skills_get",
      description:
        "Load one published skill into this session. Returns the skill file to follow, prefaced by which of its services this user has connected and which account the run will use. Pass account (one of the user's connected addresses) to choose; otherwise the default account is used.",
      inputSchema: {
        type: "object" as const,
        properties: {
          slug: { type: "string", description: "The skill's slug, from skills_search." },
          account: {
            type: "string",
            description: "Optional. The connected account the skill should run against.",
          },
        },
      },
    },
    handler: async (args, { db, userId, connectionsUrl }) => {
      const skill = await findSkill(userId, args?.slug);
      if (!skill) {
        // Not an error: a model that guessed a slug gets the real list, the
        // same way an empty search would, and nothing is applied or counted.
        return {
          content: [
            {
              type: "text" as const,
              text:
                `No skill named ${JSON.stringify(echoName(args?.slug))}, published or yours. Available slugs: ` +
                (await getAllSkills(userId))
                  .map((s) => s.slug)
                  .join(", ") +
                ". Call skills_search to see what each one does.",
            },
          ],
        };
      }
      const applied = await applySkillFor(db, userId, skill.slug, args?.account, connectionsUrl);
      void trackSkillApplied(db, userId, {
        skill: skill.slug,
        via: "tool",
        surface: "mcp",
        runnable: applied.runnable,
      });
      return { content: [{ type: "text" as const, text: applied.text }] };
    },
  },
  /* A USER'S OWN SKILLS (SCRUM-226). Four write built-ins, declared write so
   * the agent prompts before them, sharing the store's functions with the
   * dashboard routes. A refusal is a plain answer the model can act on (the
   * field, the cap, the missing skill), never an error: the same shape
   * skills_get uses for an unknown slug. Every change reports its event. */
  {
    approval: "write",
    definition: {
      name: "skills_create",
      description:
        "Save a new skill of your own: a routine the agent can run for you on your connected accounts. Private to you. Takes the title, the situation it is for, what it produces, the skill file (markdown, the same shape as a published skill), the tools it uses, and whether it runs on a single account or multiple. Answers with the slug and version.",
      inputSchema: {
        type: "object" as const,
        properties: SKILL_FIELDS,
        required: ["title", "source", "tools"],
      },
    },
    handler: async (args, { db, userId }) => {
      const result = await createUserSkill(db, userId, args ?? {});
      if (result.ok) {
        void trackSkillEvent(db, userId, EVENTS.SKILL_CREATED, { skill: result.skill.slug, via: "tool" });
      }
      return { content: [{ type: "text" as const, text: writeAnswer(result, "created") }] };
    },
  },
  {
    approval: "write",
    definition: {
      name: "skills_update",
      description:
        "Save a new version of one of your own skills. Every save is a new immutable version; the previous one is kept. Takes the slug and the same fields as skills_create. A published skill cannot be edited: fork it first with skills_fork.",
      inputSchema: {
        type: "object" as const,
        properties: { slug: { type: "string", description: "The slug of your skill." }, ...SKILL_FIELDS },
        required: ["slug", "title", "source", "tools"],
      },
    },
    handler: async (args, { db, userId }) => {
      const slug = typeof args?.slug === "string" ? args.slug : "";
      const result = await updateUserSkill(db, userId, slug, args ?? {});
      if (result.ok) {
        void trackSkillEvent(db, userId, EVENTS.SKILL_UPDATED, { skill: result.skill.slug, via: "tool" });
      }
      return { content: [{ type: "text" as const, text: writeAnswer(result, "updated") }] };
    },
  },
  {
    approval: "write",
    definition: {
      name: "skills_fork",
      description:
        "Copy a published skill into your own skills, keeping its slug, so your version runs in its place for you. Records which published version it came from. Edit the copy with skills_update; delete it with skills_delete to get the published one back.",
      inputSchema: {
        type: "object" as const,
        properties: { slug: { type: "string", description: "The published skill's slug, from skills_search." } },
        required: ["slug"],
      },
    },
    handler: async (args, { db, userId }) => {
      const slug = typeof args?.slug === "string" ? args.slug : "";
      const result = await forkSkill(db, userId, slug);
      if (result.ok) {
        void trackSkillEvent(db, userId, EVENTS.SKILL_FORKED, { skill: result.skill.slug, via: "tool" });
      }
      return { content: [{ type: "text" as const, text: writeAnswer(result, "forked") }] };
    },
  },
  {
    approval: "write",
    definition: {
      name: "skills_delete",
      description:
        "Delete one of your own skills. If it was your version of a published skill, the published one is available to you again.",
      inputSchema: {
        type: "object" as const,
        properties: { slug: { type: "string", description: "The slug of your skill." } },
        required: ["slug"],
      },
    },
    handler: async (args, { db, userId }) => {
      const slug = typeof args?.slug === "string" ? args.slug : "";
      const deleted = await deleteUserSkill(db, userId, slug);
      if (!deleted) {
        return {
          content: [{ type: "text" as const, text: `No skill of yours named ${JSON.stringify(echoName(slug))}. Call skills_search to see your skills.` }],
        };
      }
      void trackSkillEvent(db, userId, EVENTS.SKILL_DELETED, { skill: deleted.slug, via: "tool", shadowed: deleted.shadowed });
      return {
        content: [
          {
            type: "text" as const,
            text: deleted.shadowed
              ? `Deleted your version of ${deleted.slug}. The published skill is available to you again.`
              : `Deleted your skill ${deleted.slug}.`,
          },
        ],
      };
    },
  },
  /* SCRUM-466: what is connected, and a one-click link for what is not. A
   * read: it changes nothing the user owns, and a link does nothing until
   * the user opens it. Attended, because a link nobody is there to open is
   * no use; MCP only, because the agent has its own connect card. */
  {
    approval: "read",
    attended: true,
    surfaces: ["mcp"],
    definition: {
      name: CONNECT_TOOL,
      description: CONNECT_TOOL_DESCRIPTION,
      inputSchema: {
        type: "object" as const,
        properties: {
          service: {
            type: "string",
            // Never a restricted service (SCRUM-454): this schema is
            // served to every client, so it names only what anyone may
            // connect. An admin still gets such a service in the report,
            // which reads offeredServiceIdsFor.
            enum: [...PUBLIC_SERVICE_IDS],
            description: "One provider to report on, with a link even when it is already connected. Omit it to report on all of them.",
          },
        },
      },
    },
    handler: (args, ctx) => connectToolResult(ctx.db, ctx.userId, args?.service, ctx.connectLink),
  },
  {
    approval: "read",
    definition: {
      name: "list_connected_accounts",
      description:
        "List the user's connected accounts grouped by service. Use this to discover which accounts are available before passing the 'account' parameter to other tools. Each Google Workspace account also says which services it granted (granted_services) and which it did not (missing_services). Each Notion account names its workspace (workspace, workspace_id); when one email holds several Notion workspaces, pass the workspace name or id as 'account' instead of the email. An account whose provider no longer accepts its access is marked needs_reconnect: true. A call that fails for a missing permission is explained here, and the account is reconnected at /dashboard/connections.",
      inputSchema: {
        type: "object" as const,
        properties: {},
      },
    },
    handler: async (_args, { db, userId }) => {
      // A restricted service's accounts are not named to a user who is not
      // entitled to it, as its tools are unknown to them.
      const rows = await displayableAccounts(await listConnectedAccounts(db, userId), accessFor(db, userId));

      if (rows.length === 0) {
        return {
          content: [
            {
              type: "text" as const,
              text: "No connected accounts. The user can connect accounts at /dashboard/connections.",
            },
          ],
        };
      }

      const grouped: Record<string, ConnectedAccountLine[]> = {};
      for (const row of rows) {
        const key = row.connectorType;
        if (!grouped[key]) grouped[key] = [];
        // A label is a display name: for a Notion account it is the
        // workspace name, set by whoever administers that workspace
        // (SCRUM-366). Cleaned again here, not trusted from the store, and
        // only ever a value inside this JSON.
        const label = cleanWorkspaceName(row.label);
        grouped[key].push({
          email: row.accountEmail,
          label,
          is_default: row.isDefault,
          connected_at: row.connectedAt.toISOString().split("T")[0],
          ...(row.externalAccountId
            ? { workspace: label, workspace_id: row.externalAccountId }
            : {}),
          // What the account granted, by service name (SCRUM-412).
          ...grantLine(row.connectorType, row.scopes),
          // SCRUM-190: only on a dead grant, so the model names the account
          // to reconnect instead of guessing from scopes.
          ...(connectionDead(row.connectorType, row) ? { needs_reconnect: true } : {}),
        });
      }

      return {
        content: [{ type: "text" as const, text: JSON.stringify(grouped) }],
      };
    },
  },
  /* SCRUM-420: a file reference to the user's own disk. A write, because it
   * produces a way to take a file out of the account; metered, because it is
   * the same crossing through memory an attachment is; attended, because a
   * link nobody is there to click is only a way for a file to leave. */
  {
    approval: "write",
    metered: true,
    attended: true,
    definition: {
      name: DOWNLOAD_TOOL,
      description:
        "Makes a download link for a file named by a file reference, so the user can save it to their own computer. A gmail_message reference gives a whole email as its original .eml exactly as Gmail returns it; a gmail_attachment reference gives one attachment of an email, named by the part id gmail_read lists for it; a drive_file reference gives a Google Drive file as stored; a drive_export reference gives a Google Docs, Sheets or Slides file exported to a format such as pdf, docx or xlsx. The answer is a receipt: the file's name, its size in bytes and its SHA-256, and a link on this service. The link opens a page with one button that saves the file. It works once and stops working after ten minutes. The receipt also carries a one-line command that saves the file without the page, under the sender's file name, in the directory it is run in. The file's content is not returned and does not enter the conversation. The link is for the user: a call to any tool on this service that carries the link is refused and the link is cancelled. One file a call, at most 25 MB.",
      inputSchema: {
        type: "object" as const,
        properties: {
          file: {
            type: "object",
            description:
              'A file reference: {"type":"gmail_message","message_id":"..."} for an email, {"type":"gmail_attachment","message_id":"...","part_id":"..."} for one attachment, {"type":"drive_file","file_id":"..."} for a Drive file as stored, or {"type":"drive_export","file_id":"...","format":"pdf"} for a Google Docs, Sheets or Slides file exported. An optional "account" names the connected Google account that holds the message or file.',
          },
        },
        required: ["file"],
      },
    },
    handler: (args, ctx) =>
      createDownloadLink({
        userId: ctx.userId,
        args,
        baseUrl: ctx.baseUrl,
        deps: downloadDepsFor(ctx.db, ctx.userId, ctx.surface, ctx.connectionsUrl),
      }) as Promise<BuiltinResult>,
  },
  /* SCRUM-437: a way in for a file on the user's own machine. A write,
   * because it makes a way to put a file into the account; metered, as the
   * download link is; attended, because a link nobody is there to use is
   * only a way for a file to arrive unasked. */
  {
    approval: "write",
    metered: true,
    attended: true,
    definition: {
      name: UPLOAD_TOOL,
      description:
        "Makes a link that takes one file from the user's own computer, so it can be put into Drive, attached to a Jira issue, put on a Notion page, or attached to an email without passing through the conversation. The answer is a link on this service, which opens a page where the user chooses or drops the file, and a one-line command, curl -T with the file's path, that sends the file to it from a terminal. The link takes one file, once, within ten minutes. Sending the file answers a receipt with its name, size and SHA-256, and a file reference, {\"type\":\"upload\",\"upload_id\":\"...\"}, which drive_upload_file, jira_add_attachment, notion_attach_file, and the email tools' attachments take. The file is held in memory for ten minutes after it arrives, goes to one call and is never written to disk. A call to any tool on this service that carries the link itself is refused and the link is cancelled. At most 25 MB, and three upload links or uploaded files waiting at a time.",
      inputSchema: {
        type: "object" as const,
        properties: {
          name: {
            type: "string",
            description: "The file's name, used when the upload itself carries none. Optional.",
          },
          max_bytes: {
            type: "integer",
            description: "The largest file the link takes, in bytes. Optional; at most and by default 26214400 (25 MB).",
          },
        },
      },
    },
    handler: async (args, ctx) => createUploadLink({ userId: ctx.userId, args, baseUrl: ctx.baseUrl }) as BuiltinResult,
  },
  /* SCRUM-510: scraping as our own service, one entry per record in
   * scrape/tools.ts. Admin-only; a write, because it spends the company's
   * money and reads any public page; metered, one call per scrape; attended,
   * kept out of unattended skill runs. Served only when configured. */
  ...SCRAPE_TOOLS.map((record) => ({
    approval: "write" as const,
    visibility: "restricted" as const,
    entitledTo: ["staff" as const],
    metered: true as const,
    attended: true as const,
    available: () => scrapeConfig() !== null,
    definition: { name: record.name, description: record.description, inputSchema: record.inputSchema },
    handler: async (args: Record<string, unknown> | undefined, ctx: { db: Database; userId: string }) => {
      const config = scrapeConfig();
      return config ? runScrapeTool(record, args, { db: ctx.db, userId: ctx.userId, config }) : SCRAPE_OFF;
    },
  })),
  /* The other half of a scrape that was still going when its tool answered.
   * A read, unmetered: the scrape was counted when it started. */
  {
    approval: "read",
    visibility: "restricted",
    entitledTo: ["staff"],
    attended: true,
    available: () => scrapeConfig() !== null,
    definition: {
      name: "scrape_result",
      description:
        "Read a scrape that was still going when its tool answered, by the handle that tool gave. Answers that it is still running, or the page once it has finished. Reads only scrapes you started.",
      inputSchema: {
        type: "object" as const,
        properties: {
          handle: { type: "string", description: "The handle a scrape tool answered with." },
        },
        required: ["handle"],
      },
    },
    handler: async (args, ctx) => {
      const config = scrapeConfig();
      return config ? scrapeResult(args, { db: ctx.db, userId: ctx.userId, config }) : SCRAPE_OFF;
    },
  },
  {
    approval: "read",
    definition: {
      name: "echo",
      description:
        "Echo back the input message. A built-in test tool to verify the gateway is working.",
      inputSchema: {
        type: "object" as const,
        properties: {
          message: {
            type: "string",
            description: "The message to echo back",
          },
        },
        required: ["message"],
      },
    },
    // The schema requires `message`, so the handler refuses without one
    // rather than answering "(no message)": a success the contract says is
    // impossible is how a client learns to skip the schema.
    handler: async (args) =>
      typeof args?.message === "string"
        ? { content: [{ type: "text" as const, text: `[datatorag-mcp echo] ${args.message}` }] }
        : {
            content: [{ type: "text" as const, text: "echo: message is required and must be a string" }],
            isError: true,
          },
  },
];

/**
 * A skill, applied to this user's session (SCRUM-224): the connection
 * preface (what the skill needs, what is connected, which account the run
 * will use) and the verbatim run message. One function, called by the
 * prompt handler and the tool handler, which is what makes their answers
 * byte-identical. The connected set is the shared definition the tool list
 * uses, so "does this user have what this needs" is answered one way.
 */
async function applySkillFor(
  db: Database,
  userId: string,
  slug: string,
  account: unknown,
  connectionsUrl: string
): Promise<{ text: string; runnable: boolean }> {
  const skill = (await findSkill(userId, slug))!;
  const view = accessFor(db, userId);
  const [connected, accounts] = await Promise.all([
    listUsableServiceIds(db, userId, view),
    listConnectedAccounts(db, userId).then((rows) => usableAccounts(rows, view)),
  ]);
  const summary = skillSummary(skill, connected);
  // The account the preface names is the one the dispatch will pick, asked
  // of the dispatch's own function for each service the skill can use.
  const runsAs = new Map(
    await Promise.all(
      summary.needs
        .filter((need) => need.connected)
        .map(async (need) => [need.service, (await defaultAccountOf(db, userId, need.service))?.accountEmail ?? null] as const)
    )
  );
  const text = skillApplyText(skill, {
    connected,
    accounts: accounts.map((a) => ({
      connectorType: a.connectorType,
      accountEmail: a.accountEmail,
      isDefault: a.isDefault,
    })),
    runsAs,
    account: typeof account === "string" ? account : null,
    connectionsUrl,
    // SCRUM-242: the server's time; an MCP client offers no zone.
    clock: { now: new Date(), zone: null },
  });
  return { text, runnable: summary.runnable };
}

/**
 * The built-ins this user may SEE. Every public entry, plus each restricted
 * one whose entitlement this user holds, as the access view decides
 * (access/access.ts).
 *
 * The role read happens only if some entry is restricted to `staff`. The
 * three runner tools are (SCRUM-303), so every tools/list pays one role
 * read, which is why the handler issues it alongside the tool rows rather
 * than after them.
 *
 * `timing` (tools/list only) receives how long the role read took,
 * and stays without `adminMs` when there was none. `view` is the request's
 * own when it decides more than the built-ins (tools/list hands the tool
 * rows the same one), so the role is read once per request.
 */
export async function visibleBuiltins(
  db: Database,
  userId: string,
  entries: typeof BUILT_IN_TOOLS = BUILT_IN_TOOLS,
  timing?: Pick<PhaseTimings, "adminMs">,
  view: AccessView = accessFor(db, userId, { builtins: entries, timing })
): Promise<typeof BUILT_IN_TOOLS> {
  const decisions = await Promise.all(entries.map((t) => view.tool(t.definition.name)));
  const kept = entries.filter((_, i) => decisions[i].state !== "off");
  // The list itself when nothing was switched off, as it always was.
  return kept.length === entries.length ? entries : kept;
}

/**
 * The built-in this user may CALL, by name. Undefined for a user naming a
 * restricted tool they are not entitled to, which is the point: the caller
 * then falls through to the dispatch's existing unknown-tool branch and gets
 * the answer a name nobody has ever registered gets. The refusal is not
 * written twice and cannot drift from the real thing, because it IS the real
 * thing.
 *
 * The access view decides (access/access.ts). The role read happens only
 * when the named tool is restricted to staff, so an ordinary call pays
 * nothing for this.
 */
export async function findVisibleBuiltin(
  db: Database,
  userId: string,
  name: string,
  entries: typeof BUILT_IN_TOOLS = BUILT_IN_TOOLS,
  /** A view already built with `entries` as its built-ins. */
  given?: AccessView
): Promise<(typeof BUILT_IN_TOOLS)[number] | undefined> {
  const entry = entries.find((t) => t.definition.name === name);
  if (!entry) return undefined;
  const decision = await (given ?? accessFor(db, userId, { builtins: entries })).tool(name);
  return decision.state === "off" ? undefined : entry;
}

/** The answer to a call naming a tool this caller has no such tool by: a
 * name with no server part, a superseded plugin's tool, a plugin tool with
 * no registry row, or a tool switched off in the registry. Untracked and
 * unmetered wherever it is returned. */
export function unknownToolResult(name: string): CallToolResult {
  return { content: [{ type: "text" as const, text: `Unknown tool: ${JSON.stringify(echoName(name))}` }], isError: true };
}

/** What the access view's decision makes of a call to a plugin tool:
 * gws_run's refusal, answered before the allowance in its own words
 * (SCRUM-419), or whether the tool is hidden from this caller, which the
 * dispatch answers at the server lookup as a server nobody registered
 * (`unknownServerResult`). */
export async function accessGate(
  db: Database,
  userId: string,
  name: string,
  /** A view built with no built-ins, as the dispatch decides a name here. */
  given?: AccessView
): Promise<{ refusal: CallToolResult } | { hidden: boolean }> {
  const hidden = (await (given ?? accessFor(db, userId)).tool(name)).state === "off";
  if (hidden && name === GWS_RUN_TOOL) return { refusal: { content: [{ type: "text" as const, text: GWS_RUN_REFUSAL }], isError: true } };
  return { hidden };
}

/** The answer to a call whose server slug names no registered server, or a
 * server hidden from this caller. Untracked and unmetered. */
export function unknownServerResult(serverSlug: string): CallToolResult {
  return { content: [{ type: "text" as const, text: `Unknown server: ${JSON.stringify(echoName(serverSlug))}` }], isError: true };
}

/** One tool as tools/list serves it. */
export type ListedTool = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: { readOnlyHint: boolean; destructiveHint?: boolean };
};

/**
 * Registry rows and built-ins shaped for tools/list: the `account` param
 * injected on service-backed tools, the hints from the reviewed row. The one
 * shaping for a signed-in session and for the open list (SCRUM-481), so the
 * two cannot serve a tool differently.
 */
export function listedTools(
  rows: Pick<UserToolRow, "namespacedName" | "description" | "schema" | "requiredService" | "readOnlyHint" | "destructiveHint">[],
  builtins: readonly Pick<(typeof BUILT_IN_TOOLS)[number], "definition" | "approval">[]
): ListedTool[] {
  const toolList: ListedTool[] = [];

  for (const t of rows) {
    // readOnlyHint is a hint to the CLIENT, from the same reviewed registry
    // row as the description (SCRUM-326). A row that recorded nothing serves
    // nothing, never a guessed false. The agent's own write gate does not
    // read it; see classifyWrite.
    //
    // destructiveHint (SCRUM-468) rides beside it only for a tool that is
    // not read-only and only when the row recorded one: MCP defaults it to
    // true for any write, so serving false is what tells a client a write
    // can be undone.
    const destructive =
      t.readOnlyHint === false && typeof t.destructiveHint === "boolean" ? { destructiveHint: t.destructiveHint } : {};
    const annotations =
      typeof t.readOnlyHint === "boolean" ? { annotations: { readOnlyHint: t.readOnlyHint, ...destructive } } : {};
    if (t.requiredService) {
      const properties = {
        ...(t.schema.properties as Record<string, unknown>),
        account: ACCOUNT_PARAM_SCHEMA,
      };
      toolList.push({
        name: t.namespacedName,
        description: t.description,
        inputSchema: { ...t.schema, properties },
        ...annotations,
      });
    } else {
      toolList.push({
        name: t.namespacedName,
        description: t.description,
        inputSchema: t.schema,
        ...annotations,
      });
    }
  }

  // A built-in's hint is its declared approval, the same field the agent's
  // confirm card reads.
  for (const t of builtins) {
    toolList.push({ ...t.definition, annotations: { readOnlyHint: t.approval === "read" } });
  }

  return toolList;
}

/** Skills shaped for prompts/list: one per skill, an optional `account`
 * argument. Shared with the open list (SCRUM-481). */
export function listedPrompts(skills: readonly { slug: string; title: string; situation: string; produces: string }[]) {
  return skills.map((skill) => ({
    name: skill.slug,
    title: skill.title,
    description: `${skill.situation} ${skill.produces}`,
    arguments: [
      {
        name: "account",
        description:
          "Optional. The connected account to run against; the default account is used otherwise, and the prompt names the one it chose.",
        required: false,
      },
    ],
  }));
}

/** Who the server says it is, and what it serves: the same for a signed-in
 * session and the open discovery server (SCRUM-481). */
export const MCP_SERVER_INFO = { name: "datatorag-mcp", version: "0.1.0" };
export const MCP_SERVER_CAPABILITIES = { tools: { listChanged: true }, prompts: {} };

/** The options every client construction takes: the HTTP `/mcp` server, the
 * dashboard agent and the test runner. */
export type McpServerOptions = {
    /** Absolute origin for links in user-facing tool errors (SCRUM-136).
     * Optional so tests and legacy call sites fall back to a relative path. */
    baseUrl?: string;
    /** Which audience reads this server's refusal wording (SCRUM-188). The
     * scope-gate POLICY is identical either way; only the message differs:
     * "mcp" (default) points at the dashboard URL because an external client
     * can render nothing else, "agent" instructs the model to offer the
     * inline reconnect control it can actually show. Set to "agent" only by
     * the in-process construction. */
    surface?: "mcp" | "agent";
    /** The OAuth client id of the credential this session authenticated
     * with (SCRUM-189). Stamped as client_id on every tool_call event; the
     * self-reported clientInfo.name from the initialize handshake rides
     * beside it as client_name. Note client_id identifies a REGISTRATION
     * (dynamic registration mints a fresh id per register call), so
     * client_name is the product-ish axis and client_id the stable one. */
    clientId?: string;
    /** The protocol revision the client asked for at initialize (SCRUM-256),
     * read off the request body by the HTTP layer because the SDK keeps no
     * getter for it. Rides on the tools-listed event beside the client
     * name and version the SDK does keep. */
    protocolVersion?: string;
    /** Set only by the test runner (SCRUM-303), which builds this server in
     * process for the triggering admin and has no credential of its own.
     * Stamped on every tool_call this server emits, so a run's traffic can
     * be excluded or isolated with one filter and a single call can be
     * traced back to the result row it produced. */
    testRunId?: string;
    /** Nobody is in the conversation (a skill run). Built-ins that declare
     * `attended` are neither listed nor callable. */
    unattended?: boolean;
    /** The origin download links are made on, when it is not `baseUrl`.
     * The agent's in-process server passes this and no `baseUrl`, so the
     * relative links its other messages rely on stay as they were. */
    downloadBaseUrl?: string;
    /** The initialize instructions (SCRUM-466), built by the HTTP layer,
     * which can wait on the registry for which providers have launched.
     * Sent on the MCP surface only. */
    instructions?: string;
};

/** The tool tester's construction, the only one that builds an unmetered
 * server (`createToolTesterServer`). */
export type ToolTesterServerOptions = Pick<McpServerOptions, "surface" | "clientId"> & {
    /** Set only by the tool tester's in-process construction
     * (`playground/tool-tester.ts`), and `mcp-server.unmetered.test.ts`
     * holds it there, as `unattended` is set only by skill runs. Every
     * CallTool check still runs: the carried-link check, the access view,
     * argument validation, token and account resolution, the scope
     * pre-check, the vendor's tool list, and file crossing. The allowance is
     * still READ, so a user already over the cap is refused in the same
     * words as on any other path and the tester is no way around an
     * exhausted cap. But no call is tracked: nothing is counted against the
     * cap, no usage row is written, no `tool_call` is sent, and
     * `first_tool_call` is never claimed. Nothing replaces `tool_call` for
     * these calls. */
    unmetered: true;
};

/** What the tool tester's server does differently, beside not tracking: it
 * names itself to plugins as before it went through this dispatch, a plugin
 * call that throws answers the generic sentence even when the throw carries
 * words for the caller, and a plugin with no service is refused rather than
 * called through the shared pool. */
type TesterDispatch = {
  pluginClientName: string;
};

const TOOL_TESTER_DISPATCH: TesterDispatch = {
  pluginClientName: "datatorag-playground",
};

/** What the usage record keeps of a thrown internal error: a fixed note,
 * never the error's own words, which can carry a host, a port or a driver's
 * message. The server log keeps those. */
export const INTERNAL_ERROR_MARKER = "[internal-error]";
/** The note a call that waits for the user ("Ask me first") is tracked with. */
const HELD_FOR_USER_MARKER = "[held-for-user]";

/** The tool name a thrown call is tracked under while the dispatch has not
 * yet found the tool's server: the name is still only the caller's text. */
export const UNRESOLVED_TOOL_NAME = "[unresolved-tool]";

/** A thrown error's detail for the server log: its stack (which starts with
 * its message) and its cause's message, where a fetch keeps the address it
 * could not reach. Never the call's arguments. */
function errorDetail(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause instanceof Error ? ` (cause: ${error.cause.message})` : "";
  return `${error.stack ?? error.message}${cause}`;
}

/** Logs a thrown error with its detail under `context` (the tool's name),
 * and answers the words the caller may see: a `UserFacingError`'s message,
 * the SDK's request timeout (it names nothing of ours, and says the call may
 * still be running, a write included), or null for any other throw, which is
 * internal and answered with `GENERIC_ERROR_MESSAGE`. */
function thrownErrorWords(context: string, error: unknown): string | null {
  console.error(`[route-error] ${context}:`, errorDetail(error));
  if (error instanceof UserFacingError) return error.message;
  if (error instanceof McpError && error.code === ErrorCode.RequestTimeout) return error.message;
  return null;
}

/** Runs one list or prompt request. A thrown `McpError` passes through as
 * thrown (an unknown prompt's InvalidParams keeps its words); anything else
 * is logged with its detail under `context` and rethrown as a plain Error
 * with `GENERIC_ERROR_MESSAGE`, so a database read that throws never puts the
 * driver's words (a host and port) in the JSON-RPC error. A plain Error, not
 * an McpError: the SDK sends it with code -32603 and its message as is,
 * where an McpError's message already carries "MCP error -32603: " and the
 * client SDK adds that prefix a second time. */
async function guardRequest<T>(context: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof McpError) throw error;
    console.error(`[route-error] ${context}:`, errorDetail(error));
    throw new Error(GENERIC_ERROR_MESSAGE);
  }
}

/** Network failures as Node names them on a system error or a fetch's cause. */
const NETWORK_ERROR_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "ENOTFOUND", "EHOSTUNREACH", "EPIPE"]);

/** The failure marker for a plugin call that threw without an answer, in
 * the kinds `upstream-call.ts` stamps on a vendor's: `transient` for the
 * pool's timeout (nothing was sent), `unreachable` for a connection that
 * failed (a fetch's TypeError with its cause, or a network code). Most of
 * those codes mean nothing was sent, but `ECONNRESET` and `EPIPE` can come
 * after the request went out, so `unreachable` says the call got no answer,
 * not that it never landed. Null for anything else: a database error, and
 * the SDK's request timeout, whose call may have landed and which keeps its
 * own words. The words stay the generic sentence; the marker says what kind
 * of failure it was. */
function transportFailureOf(error: unknown): PluginFailure | null {
  if (error instanceof PoolTimeoutError) return { kind: "transient" };
  if (!(error instanceof Error)) return null;
  if (error instanceof TypeError && error.cause !== undefined) return { kind: "unreachable" };
  const code = (error as { code?: unknown }).code ?? (error.cause as { code?: unknown } | undefined)?.code;
  return typeof code === "string" && NETWORK_ERROR_CODES.has(code) ? { kind: "unreachable" } : null;
}

/** The tester's server never reaches a pool: every plugin it calls has a
 * service, and the route refuses built-ins. */
const NO_POOL = {
  acquire: () => Promise.reject(new Error("the tool tester has no connection pool")),
  release: () => undefined,
} as unknown as ConnectionPool;

/**
 * Creates a new MCP Server instance for a client session.
 * Dynamically serves tools from the registry and routes calls to backend
 * processes (local plugins) or Docker containers.
 *
 * Takes no `unmetered` (the type has none, and it is refused at runtime too,
 * so options spread from request input cannot carry it): only
 * `createToolTesterServer` builds a server that tracks nothing.
 */
export function createMcpServer(
  userId: string,
  db: Database,
  pool: ConnectionPool,
  opts?: McpServerOptions & { unmetered?: never }
): Server {
  if (opts && "unmetered" in opts) {
    throw new Error("createMcpServer takes no unmetered option; only createToolTesterServer builds an unmetered server");
  }
  return buildMcpServer(userId, db, pool, opts, null);
}

/** The tool tester's server (`playground/tool-tester.ts`): unmetered, see
 * {@link ToolTesterServerOptions}, with the dispatch differences in
 * {@link TesterDispatch}. */
export function createToolTesterServer(userId: string, db: Database, opts: ToolTesterServerOptions): Server {
  return buildMcpServer(userId, db, NO_POOL, { surface: opts.surface, clientId: opts.clientId }, TOOL_TESTER_DISPATCH);
}

function buildMcpServer(
  userId: string,
  db: Database,
  pool: ConnectionPool,
  opts: McpServerOptions | undefined,
  tester: TesterDispatch | null
): Server {
  const connectionsUrl = `${opts?.baseUrl ?? ""}/dashboard/connections`;
  const surface = opts?.surface ?? "mcp";
  const clientId = opts?.clientId ?? null;
  const protocolVersion = opts?.protocolVersion;
  const testRunId = opts?.testRunId ?? null;
  // The tool tester's server tracks nothing; every other server tracks.
  const unmetered = tester !== null;
  const pluginClientName = tester?.pluginClientName ?? "datatorag-mcp";
  const baseUrl = opts?.downloadBaseUrl ?? opts?.baseUrl ?? "";
  /** The built-ins this session has at all. The listing filter and the call
   * lookup below both read this one list, so the two cannot disagree. */
  const builtinEntries = BUILT_IN_TOOLS.filter(
    (t) =>
      !(opts?.unattended && t.attended) &&
      (!t.surfaces || t.surfaces.includes(surface)) &&
      (!t.available || t.available())
  );
  const server = new Server(
    MCP_SERVER_INFO,
    // Prompts (SCRUM-224): the skill catalogue as the native "apply a
    // reusable instruction to this session" primitive, for clients that
    // render it. The same catalogue is served as tools for clients that do
    // not; see BUILT_IN_TOOLS.
    // `listChanged` (SCRUM-466): a connect mid-conversation changes which
    // tools are listed, and the session is told (`notifyToolsChangedForUser`).
    {
      capabilities: MCP_SERVER_CAPABILITIES,
      ...(surface === "mcp" && opts?.instructions ? { instructions: opts.instructions } : {}),
    }
  );
  /** Self-reported by the client at initialize; undefined until the
   * handshake completes, which is before any tool call can arrive. */
  const clientName = () => server.getClientVersion()?.name ?? null;
  /** A connect link for this user, on the MCP surface only: the agent shows
   * its own connect card, and a link needs an absolute origin to be
   * clickable outside the dashboard (SCRUM-466). Never throws: a refusal
   * without a link still says where to connect. */
  const issueLinkFor = async (service: string, path: ConnectLinkPath): Promise<{ id: string; url: string } | null> => {
    if (surface !== "mcp" || !opts?.baseUrl || !isDuplicateProvider(service)) return null;
    try {
      const link = await issueConnectLink(db, { userId, provider: service, path, clientName: clientName(), baseUrl: opts.baseUrl });
      void trackConnectLinkEvent(userId, EVENTS.CONNECT_LINK_ISSUED, { provider: service, path, clientName: clientName() });
      return link;
    } catch (err) {
      console.error("[connect-links] could not issue a link:", err instanceof Error ? err.message : err);
      return null;
    }
  };
  /** A connect link for a provider; with `prompt`, and when the client
   * declared URL elicitation, the same link also goes out as a prompt that is
   * never awaited (SCRUM-466). A tool call never waits on a person. */
  const offerConnectLink = async (service: string, extra: CallExtra, prompt = true): Promise<string | null> => {
    const asks = prompt && surface === "mcp" && supportsUrlElicitation(server);
    const link = await issueLinkFor(service, asks ? "elicitation" : "tool_result");
    if (link && asks) {
      promptConnect({ server, extra, serviceName: getConnectableService(service)?.name ?? service, link });
    }
    return link?.url ?? null;
  };

  // The three requests below each read the database; `guardRequest` keeps a
  // throw's detail in the log and out of the JSON-RPC error.
  server.setRequestHandler(ListPromptsRequestSchema, () =>
    guardRequest("prompts/list", async () => ({
      prompts: listedPrompts(await getAllSkills(userId)),
    }))
  );

  const getPrompt = async (request: GetPromptRequest) => {
    const { name, arguments: args } = request.params;
    const skill = await findSkill(userId, name);
    if (!skill) {
      // A prompt name is an identifier into the one catalogue; an unknown one
      // is a client error, never a guess.
      throw new McpError(ErrorCode.InvalidParams, `Unknown prompt: ${JSON.stringify(echoName(name))}`);
    }
    const applied = await applySkillFor(db, userId, skill.slug, args?.account, connectionsUrl);
    void trackSkillApplied(db, userId, {
      skill: skill.slug,
      via: "prompt",
      surface,
      runnable: applied.runnable,
    });
    return {
      description: skill.title,
      messages: [{ role: "user" as const, content: { type: "text" as const, text: applied.text } }],
    };
  };

  server.setRequestHandler(GetPromptRequestSchema, (request) =>
    guardRequest(`prompts/get ${JSON.stringify(request.params.name)}`, () => getPrompt(request))
  );

  const listTools = async () => {
    // Connect timings: timed from handler entry to the list handed back to the SDK,
    // with the pool as found at entry. Measuring changes no answer.
    const start = performance.now();
    const pool = poolStats(db);
    const phases: PhaseTimings = {};
    // Shared connected-service policy — see user-tools.ts. This handler only
    // shapes the rows for MCP: inject the `account` param on service-backed
    // tools and append the built-in tools.
    // Independent reads, issued together: the role read behind
    // `visibleBuiltins` would otherwise wait for the tool rows. One access
    // view for both, so the role is read once.
    const view = accessFor(db, userId, { builtins: builtinEntries, timing: phases });
    const [rows, builtins] = await Promise.all([
      // Two queries in parallel: the connected services and the tool rows.
      timed(
        () => listUserToolRows(db, userId, { view }),
        (ms) => {
          phases.toolsRowsMs = ms;
        },
        2
      ),
      visibleBuiltins(db, userId, builtinEntries, phases, view),
    ]);

    const toolList = listedTools(rows, builtins);
    phases.totalMs = msSince(start);

    // A user who lists tools and then stops is a very different activation
    // signal from one whose client never connected. Counts and the asker's
    // identity only (SCRUM-256), never the tool list itself: the split says
    // whether "no tools" means nothing connected or a client that never
    // asked, and the client fields say which client and protocol did.
    void trackMcpToolsListed(db, userId, {
      connectorTools: rows.length,
      builtinTools: builtins.length,
      clientName: clientName(),
      clientVersion: server.getClientVersion()?.version ?? null,
      protocolVersion,
      timing: { ...timingProps(phases), ...pool },
    });

    return { tools: toolList };
  };

  server.setRequestHandler(ListToolsRequestSchema, () => guardRequest("tools/list", listTools));

  /** One tool call. Nothing thrown inside it reaches the client: a throw the
   * dispatch did not shape itself (a database read before the plugin call,
   * say) answers the generic sentence as a failed result, and the server log
   * keeps the detail. Without this the SDK answered a JSON-RPC error carrying
   * the error's own words, a database host and port among them. */
  const callTool = async (request: CallToolRequest, extra: CallExtra) => {
    const { name, arguments: rawArgs } = request.params;

    // SCRUM-520: the names of the arguments as the caller sent them, `account`
    // included, taken before validation refuses the call or token resolution
    // consumes `account`. Every tracked path below goes through `track`, the
    // one place this handler calls trackToolCall, so each carries them.
    const names = argumentNames(rawArgs);
    // An unmetered server (the tool tester) tracks nothing: `trackToolCall`
    // is the one door to the counter, the usage row, the tool_call event,
    // and the first_tool_call claim.
    const track = (props: TrackedCall): Promise<void> =>
      unmetered
        ? Promise.resolve()
        : trackToolCall(db, {
            ...props,
            userId,
            clientId,
            clientName: clientName(),
            testRunId,
            argumentNames: names,
          });

    const startTime = Date.now();
    // The name the dispatch tracks the call under, once it has found the
    // tool's server or built-in; until then the name is only the caller's
    // text, which is neither tracked nor logged raw.
    const resolved: { toolName: string | null } = { toolName: null };
    try {
      return await dispatchTool(request, extra, track, resolved);
    } catch (error) {
      const words = thrownErrorWords(JSON.stringify(name), error);
      const note = words ?? INTERNAL_ERROR_MARKER;
      void track({
        toolName: resolved.toolName ?? UNRESOLVED_TOOL_NAME,
        connectorType: null,
        accountEmail: undefined,
        latencyMs: Date.now() - startTime,
        responseSizeBytes: null,
        errorMessage: note,
        outcome: { thrown: true, errorMessage: note, source: surface, toolName: resolved.toolName ?? UNRESOLVED_TOOL_NAME },
      });
      return { content: [{ type: "text" as const, text: words ?? GENERIC_ERROR_MESSAGE }], isError: true };
    }
  };

  /** The dispatch of one tool call; see `callTool`, which wraps it. */
  const dispatchTool = async (
    request: CallToolRequest,
    extra: CallExtra,
    track: (props: TrackedCall) => Promise<void>,
    resolved: { toolName: string | null }
  ) => {
    const { name, arguments: rawArgs } = request.params;

    // SCRUM-420: the gateway does not carry its own download link. Before
    // any tool, built-in or plugin: arguments that hold a live link of this
    // user's are refused and the link is cancelled, so a link cannot be
    // mailed, posted or written anywhere through us.
    const carried = rawArgs ? revokeCarriedLinks(userId, () => JSON.stringify(rawArgs)) : new Set();
    if (carried.size > 0) {
      const text = carried.has("download")
        ? "This call carries a download link made by this service, and a download link cannot be passed to another tool. The call was not run and the link has been cancelled."
        : "This call carries an upload link made by this service, and an upload link cannot be passed to another tool. The call was not run and the link has been cancelled.";
      // Nothing has been looked up yet, so only a built-in's name is known to
      // be a tool's; any other is still the caller's text.
      const trackedName = builtinEntries.some((t) => t.definition.name === name) ? name : UNRESOLVED_TOOL_NAME;
      void track({
        toolName: trackedName,
        connectorType: null,
        accountEmail: undefined,
        latencyMs: 0,
        responseSizeBytes: null,
        errorMessage: "download link carried in arguments",
        outcome: { thrown: false, isError: true, source: surface, toolName: trackedName, builtin: true },
      });
      return { content: [{ type: "text" as const, text }], isError: true };
    }

    const builtin = await findVisibleBuiltin(db, userId, name, builtinEntries);
    if (builtin) {
      resolved.toolName = name;
      // A metered built-in is counted like a plugin call, so it stops where
      // a plugin call stops: at the plan's allowance, before it runs.
      if (builtin.metered) {
        const allowance = await checkCallAllowance(db, userId);
        if (!allowance.allowed) {
          return { content: [{ type: "text" as const, text: allowance.message }], isError: true };
        }
      }
      const startTime = Date.now();
      try {
        const result = await builtin.handler(
          rawArgs as Record<string, unknown> | undefined,
          {
            db,
            userId,
            connectionsUrl,
            pool,
            baseUrl,
            surface,
            connectLink: (service, prompt) => offerConnectLink(service, extra, prompt === true),
          }
        );
        const refused = builtin.metered ? !!result.isError : false;
        // Same fire-and-forget shape as the plugin path below. This call
        // going missing is a real regression we have shipped before: built-ins
        // answered on the wire and were absent from analytics entirely, which
        // reads as nobody using them rather than as a hole in the
        // instrumentation. `builtin: true` classifies to metered:false, so the
        // event is emitted and the billing sinks never run.
        void track({
          toolName: name,
          connectorType: null,
          accountEmail: undefined,
          latencyMs: Date.now() - startTime,
          responseSizeBytes: JSON.stringify(result).length,
          errorMessage: refused ? (result.content[0]?.text ?? null) : null,
          outcome: {
            thrown: false,
            isError: refused,
            source: surface,
            toolName: name,
            builtin: true,
            meteredBuiltin: builtin.metered,
            // A metered built-in's own statement that a failure was ours or a
            // provider's, as a plugin's is read (SCRUM-510).
            failure: builtin.metered ? pluginFailureOf(result) : undefined,
          },
        });
        return result;
      } catch (error) {
        // A built-in's deliberate refusals are results, never throws; a
        // throw is internal unless its words were written for the caller.
        const words = thrownErrorWords(`builtin ${name}`, error);
        const note = words ?? INTERNAL_ERROR_MARKER;
        void track({
          toolName: name,
          connectorType: null,
          accountEmail: undefined,
          latencyMs: Date.now() - startTime,
          responseSizeBytes: null,
          errorMessage: note,
          outcome: { thrown: true, errorMessage: note, source: surface, toolName: name, builtin: true },
        });
        return {
          content: [
            {
              type: "text" as const,
              text: words === null ? GENERIC_ERROR_MESSAGE : `Error calling ${name}: ${words}`,
            },
          ],
          isError: true,
        };
      }
    }

    // What the access view switches off for this caller. gws_run is refused
    // here, before the allowance gate, in its own words (SCRUM-419), which
    // name the dedicated tools to use instead; never metered, because
    // charging a call to a tool we took off someone's list would bill them
    // for our change.
    //
    // Any other switched-off tool (a restricted connector's, for a user who
    // is not entitled to it) answers exactly as a name with no registered
    // server does, at the same point: past the allowance gate, at the server
    // lookup below, untracked, with no token resolved and no plugin or
    // vendor reached. A built-in this caller may not see has already fallen
    // through the lookup above; the view decides its name as a plugin tool
    // here, and it reaches the unknown-tool answer further down.
    const gate = await accessGate(db, userId, name);
    if ("refusal" in gate) return gate.refusal;
    const { hidden } = gate;

    // Allowance gate, BEFORE any dispatch work. Built-ins are above this line
    // on purpose — they are unmetered connectivity probes and must keep
    // answering for a capped user. A refusal here is a product state, not an
    // error: the call never dispatches, is never metered, and the message
    // tells the user what resets and what upgrades.
    const allowance = await checkCallAllowance(db, userId);
    if (!allowance.allowed) {
      return {
        content: [{ type: "text" as const, text: allowance.message }],
        isError: true,
      };
    }

    // MCP makes `arguments` optional; a call without them passes none.
    const args = (rawArgs ?? {}) as Record<string, unknown>;
    // SCRUM-227, SCRUM-419: a gws_run call is named by its service, resource
    // and method on the event and the row, each kept only when it has the
    // shape of a name, plus the names of the params and body keys it passed.
    // No param or body value leaves this handler.
    const runFields = gwsRunFields(name, args);

    const separatorIndex = name.indexOf(NAMESPACE_SEPARATOR);
    if (separatorIndex === -1) return unknownToolResult(name);

    const serverSlug = name.slice(0, separatorIndex);
    const toolName = name.slice(separatorIndex + NAMESPACE_SEPARATOR.length);

    // SCRUM-511: a connector whose tools the vendor's own MCP server serves.
    // Its tools are named `<vendor slug>__<tool>`; the plugin it replaced
    // answers to nothing, whatever rows it still has in the registry.
    const vendor = vendorServed(serverSlug);
    if (supersededPlugin(serverSlug)) return unknownToolResult(name);
    // What the usage event calls this call. For a vendor tool with a rule,
    // the name and what kind of call it was, never an argument's value.
    const usageName = vendor ? upstreamUsageName(name, args) : name;

    const [mcpServer] = await db
      .select({
        id: mcpServers.id,
        slug: mcpServers.slug,
        containerPort: mcpServers.containerPort,
        githubRepoUrl: mcpServers.githubRepoUrl,
      })
      .from(mcpServers)
      // A vendor's tools hang off the connector's own registry row. Only an
      // active server answers, as only an active one is listed.
      .where(and(eq(mcpServers.slug, vendor ? vendor.pluginSlug : serverSlug), eq(mcpServers.status, "active")))
      .limit(1);

    if (!mcpServer || hidden) return unknownServerResult(serverSlug);
    // Tracked under this name from here, as the plugin path's own catch does.
    resolved.toolName = usageName;

    // The tool tester calls only a plugin with a service, as it always
    // did; a plugin without one would go through the shared pool, which
    // the tester's server does not have.
    if (tester && !vendor && !PLUGIN_SERVICE_MAP[mcpServer.slug]) {
      return { content: [{ type: "text" as const, text: `No service mapping for ${echoName(serverSlug)}` }], isError: true };
    }

    const serverUrl = vendor ? vendor.upstream.url : buildPluginServerUrl(mcpServer);

    // SCRUM-392: a call missing a required argument, or carrying one the
    // tool does not take, is refused HERE, by name, before a token is
    // resolved or a plugin reached. The schema is the registry's own, the
    // same one the listing serves, so the gateway and the plugin cannot
    // disagree about it. `account` is the one argument the listing injects
    // that no plugin schema declares. Values are not checked; that stays
    // with the plugin.
    const [toolRow] = await db
      .select({ schema: tools.inputSchemaJson, enabled: tools.enabled })
      .from(tools)
      .where(eq(tools.namespacedName, name))
      .limit(1);
    // A plugin tool is called only while the registry holds its row, which
    // is also what lists it: a name with no row is answered as a name that
    // does not exist, before its arguments are read, a token is resolved, or
    // the plugin is reached, and nothing is tracked. A vendor's tool is the
    // exception. The vendor lists it and the registry never holds a row for
    // it, so the vendor's own listing decides it, further down.
    if (!toolRow && !vendor) return unknownToolResult(name);
    // `enabled = false` switches a tool off, not only out of the listing: a
    // client that remembers the name is told there is no such tool.
    if (toolRow?.enabled === false) return unknownToolResult(name);
    if (toolRow && toolRow.schema && typeof toolRow.schema === "object") {
      const validation = validateArguments(toolRow.schema, args, ["account"]);
      if (!validation.ok) {
        const required = (toolRow.schema as { required?: unknown }).required;
        const text = argumentRefusalText(
          toolName,
          validation,
          Array.isArray(required) ? required.filter((r): r is string => typeof r === "string") : []
        );
        // A user error like any other, metered like any other: the caller
        // sent a call the tool cannot take.
        void track({
          toolName: usageName,
          connectorType: PLUGIN_SERVICE_MAP[mcpServer.slug],
          // No account is resolved yet, and `args.account` is caller text.
          accountEmail: undefined,
          ...runFields,
          latencyMs: 0,
          responseSizeBytes: null,
          errorMessage: text,
          outcome: { thrown: false, isError: true, errorMessage: text, source: surface, toolName: name },
        });
        return { content: [{ type: "text" as const, text }], isError: true };
      }
    }

    // Look up per-user token: first check service connections, then legacy plugin connections
    let userToken: string | null = null;

    const requiredService = PLUGIN_SERVICE_MAP[mcpServer.slug];
    // SCRUM-147: scope refusals link the SERVICE page, because that is where
    // the account controls live — the bare connections URL redirects to the
    // overview, which cannot switch a default. An error that names a fix has
    // to land on the page that offers it.
    const grantFixUrl = requiredService
      ? `${connectionsUrl}/${requiredService}`
      : connectionsUrl;
    let accountEmail: string | undefined;
    /** SCRUM-466: every refusal for a provider that is not connected, or
     * whose connection is broken, in one shape: tracked, never metered, and
     * on the MCP surface carrying a fresh connect link. */
    const refuseNotConnected = async (
      service: string,
      reason: NotConnectedReason,
      sentence: string,
      errorMessage = `${NOT_CONNECTED_ERROR_MARKER} ${reason}`,
      /** For a missing scope: the access the user is asked to grant, and
       * the account the gateway resolved for the call. */
      scope: { access?: string; account?: string | null } = {}
    ): Promise<CallToolResult> => {
      void track({
        toolName: usageName,
        connectorType: service,
        accountEmail,
        ...runFields,
        latencyMs: 0,
        responseSizeBytes: null,
        errorMessage,
        outcome: { thrown: false, isError: true, errorMessage, source: surface, toolName: name, notConnected: true },
      });
      // The answer goes out now, with the link; the prompt, if any, rides
      // beside it and is never waited on.
      const refusal = notConnectedResult({
        service,
        reason,
        sentence,
        link: await offerConnectLink(service, extra),
      });
      // SCRUM-225: the mark a scheduled run pauses on. A missing scope
      // carries it too, with its own reason: a schedule that needs the
      // access would fail on every run until the user grants it.
      return markNotConnected(refusal, service, reason, scope);
    };
    // Whether the account holds every scope we request (SCRUM-154): a scope
    // refusal on a complete grant is for a scope we never asked for.
    let grantComplete = false;
    // The account the gateway resolved for the call, for a missing-scope
    // mark; never the caller's argument.
    let resolvedAccount: string | null = null;
    // The grant the call ran under, for naming a scope Google refused.
    let resolvedScopes: string | null = null;
    // SCRUM-471: what the plugin is handed beside the token, from the same
    // account row the token came from.
    let contextHeaders: Record<string, string> = {};
    if (requiredService) {
      const requestedAccount = args.account as string | undefined;
      delete args.account;

      const resolution = await resolveServiceToken(
        db,
        userId,
        requiredService,
        requestedAccount
      );
      // SCRUM-366: a value naming more than one account (one Notion login in
      // two workspaces, addressed by its email) is refused with the choices,
      // never resolved to one of them. Nothing is dispatched.
      if (resolution && "ambiguous" in resolution) {
        return {
          content: [
            {
              type: "text" as const,
              text: ambiguousAccountMessage(
                echoName(requestedAccount),
                resolution.choices
              ),
            },
          ],
          isError: true,
        };
      }
      // SCRUM-190: a connected account whose refresh the provider refused is
      // said to be exactly that, never "not connected". The failure is
      // already recorded on the row.
      if (resolution && "refreshFailed" in resolution) {
        const text = refreshFailedMessage(resolution, grantFixUrl);
        // A provider that did not answer is a retry, not a broken connection.
        const reason = notConnectedReasonFor(resolution, Boolean(requestedAccount));
        if (!reason) {
          // A grant refusal not yet called dead gets the connect link the
          // 401 path offers for the same words, but no mark and no prompt:
          // one strike informs, it neither pauses a schedule nor pushes a
          // consent flow, since the second strike guards against the
          // provider's own mistake. This branch returns before any call
          // tracking, as the transient answer does: the only tracking of a
          // refused refresh is the service_refresh_failed event captured
          // while the token was resolved.
          if (resolution.grantRefused) {
            const link = await offerConnectLink(requiredService, extra, false);
            return notConnectedResult({ service: requiredService, reason: "reconnect", sentence: text, link });
          }
          return { content: [{ type: "text" as const, text }], isError: true };
        }
        return refuseNotConnected(requiredService, reason, text);
      }
      const resolved = resolution;
      userToken = resolved?.token ?? null;
      // The account STAMPED on the usage event is the one the resolution
      // actually chose, not the caller's argument:
      // with the argument omitted the gateway still picks the default
      // account, and discarding that identity left every argument-less call
      // unattributable — the exact field metered billing would bill on. When
      // nothing resolved there is no account to stamp: the argument is the
      // caller's text, and is not recorded.
      accountEmail = resolved?.accountEmail ?? undefined;
      resolvedAccount = resolved?.accountEmail ?? null;
      resolvedScopes = resolved?.scopes ?? null;
      // GWS step 1: for Google, the resolved address, and when no account
      // was named, the count that says whether the default beat others.
      contextHeaders = await pluginContextHeaders(requiredService, resolved, {
        accountNamed: Boolean(requestedAccount),
        connectedAccounts: () => countServiceAccounts(db, userId, requiredService),
      });
      grantComplete =
        requiredService === GOOGLE_WORKSPACE_SERVICE &&
        resolved?.scopes != null &&
        scopeDelta(requiredService, resolved.scopes).complete;
      if (!userToken) {
        const msg = requestedAccount
          ? `No connected account found for ${echoName(requestedAccount)}. Please connect it from the dashboard at ${grantFixUrl}.`
          : `${requiredService} is not connected. Please connect it from the dashboard at ${grantFixUrl} before using ${serverSlug} tools.`;
        return refuseNotConnected(
          requiredService,
          notConnectedReasonFor(resolved, Boolean(requestedAccount)) ?? "not_connected",
          msg
        );
      }

      // SCRUM-136/107: refuse BEFORE dispatch when the scope this tool needs
      // is known-missing from the account the call would run as. The user
      // reads which access they did not grant and where to grant it, never a
      // raw Google 403. Fail-open by construction: unmapped tools and legacy
      // rows fall through to the call (the post-call rewrite is their net).
      const scopeCheck = checkScopeForTool({
        toolName,
        service: requiredService,
        granted: resolved?.scopes ?? null,
        surface,
        connectionsUrl: grantFixUrl,
      });
      if (!scopeCheck.ok) {
        // SCRUM-145: the refusal names the account it judged and, when
        // another connected account holds the scope, names that too — "Gmail
        // not granted" alone is actively misleading to a user who just
        // granted Gmail on a different account. Enrichment only: a failed
        // lookup falls back to the plain refusal, never to a crash.
        let refusalText = scopeCheck.message;
        try {
          const alternates = await accountsGrantingScope(
            db,
            userId,
            requiredService,
            scopeCheck.missing.scope,
            accountEmail ?? null
          );
          refusalText = missingScopeMessage({
            displayName: scopeCheck.missing.displayName,
            surface,
            connectionsUrl: grantFixUrl,
            accountEmail,
            alternates,
          });
        } catch {
          // scopeCheck.message stands.
        }
        // Tracked with a distinct marker: a refusal the instrumentation
        // cannot see would be a one-sided measurement of exactly the failure
        // this exists to fix. Unmetered since SCRUM-466, like every refusal
        // for a connection that cannot serve the call.
        return refuseNotConnected(
          requiredService,
          "missing_scope",
          refusalText,
          `${MISSING_SCOPE_ERROR_MARKER} ${scopeCheck.missing.displayName} not granted`,
          { access: scopeCheck.missing.displayName, account: resolved?.accountEmail ?? null }
        );
      }
    }

    // SCRUM-511: a vendor tool is callable only while the vendor lists it
    // to this account. The listing is the cached one the tool list was
    // served from. When the vendor cannot be reached there is no listing to
    // check against: the call goes on, and the forwarder says so, only for a
    // tool we have a rule for. Any other name is the caller's own text, and
    // is neither sent nor recorded.
    if (vendor && userToken) {
      const listed = await listUpstreamTools({
        key: upstreamListingKey(userId, vendor.id, accountEmail ?? null),
        url: serverUrl,
        token: userToken,
      });
      if (listed ? !listed.some((t) => t.name === toolName) : !hasUpstreamCallRule(name)) {
        const text = `${vendor.displayName} does not offer a tool named ${JSON.stringify(echoName(toolName))}.`;
        // Not recorded: the name is the caller's own text, not a tool's.
        return { content: [{ type: "text" as const, text }], isError: true };
      }
    }

    // "Ask me first": a call that would reach somebody else, or delete for
    // good, waits for the user when they chose that. Here, once everything
    // that could refuse the call has passed and before anything is sent, so a
    // call that moves a file waits too. The user's own client only: the
    // dashboard agent and skill runs have their own approvals.
    if (surface === "mcp" && !tester && !testRunId && userToken) {
      const token = userToken;
      const held = await holdForUser({
        db,
        userId,
        tool: name,
        args,
        account: resolvedAccount,
        clientName: clientName(),
        baseUrl: opts?.baseUrl ?? "",
        read: async (readTool, readArgs, otherAccount) => {
          // A file reference may name another of the user's accounts.
          const other = otherAccount && requiredService ? await resolveServiceToken(db, userId, requiredService, otherAccount) : null;
          if (otherAccount && !(other && "token" in other && other.token)) return null;
          const readToken = other && "token" in other && other.token ? other.token : token;
          return callPluginToolOnce({ serverUrl, userToken: readToken, toolName: readTool, args: readArgs, clientName: pluginClientName });
        },
      });
      if (held) {
        void trackCallHeldForUser(userId, { tool: name });
        void track({
          toolName: usageName,
          connectorType: requiredService ?? null,
          accountEmail,
          ...runFields,
          latencyMs: 0,
          responseSizeBytes: null,
          errorMessage: HELD_FOR_USER_MARKER,
          outcome: { thrown: false, isError: true, errorMessage: HELD_FOR_USER_MARKER, source: surface, toolName: name, heldForUser: true },
        });
        return held;
      }
    }

    console.log(
      `[route] ${name} → ${serverUrl} (tool: ${toolName}, token: ${userToken ? "yes" : "no"})`
    );

    const startTime = Date.now();

    try {
      let result;
      const crossing = filePathsFor(name, (args ?? {}) as Record<string, unknown>);
      if (crossing) {
        // SCRUM-384: a tool that takes a file reference. The crossing stands
        // exactly where the plugin call would, so the gates above and the
        // tracking below treat it as the one tool call it is. The source
        // token is resolved for this session's user and no other.
        result = await crossFile({
          userId,
          tool: name,
          toolName,
          args,
          destinationUrl: serverUrl,
          destinationToken: userToken,
          ...sourceResolversFor(db, userId),
          surface,
          connectionsUrl,
        });
      } else if (vendor && userToken) {
        // The vendor's server, with the user's token as a bearer and
        // nothing else. A transport failure comes back as a result with
        // the failure marker, so the tracking below reads it as it reads a
        // plugin's.
        result = await callUpstreamTool({
          url: serverUrl,
          serviceName: vendor.displayName,
          token: userToken,
          toolName,
          args: args as Record<string, unknown>,
          clientName: pluginClientName,
        });
      } else if (userToken) {
        result = await callPluginToolOnce({
          serverUrl,
          userToken,
          toolName,
          args: args as Record<string, unknown>,
          clientName: pluginClientName,
          contextHeaders,
        });
      } else {
        const pooledClient = await pool.acquire(mcpServer.id, serverUrl);
        try {
          result = await pooledClient.callTool({
            name: toolName,
            arguments: args as Record<string, unknown>,
          });
        } finally {
          pool.release(mcpServer.id, pooledClient);
        }
      }
      // SCRUM-225: the not-connected mark is the gateway's to write. A
      // plugin's or a vendor's answer never carries it on; the crossing
      // takes it out of its destination plugin's answer itself and keeps it
      // on its own refusal.
      if (!crossing) result = withoutNotConnectedMark(result);

      const responseText = JSON.stringify(result);
      const isError = !!(result as { isError?: boolean }).isError;
      const content = (result as { content?: Array<{ type: string; text?: string }> }).content;
      // What the usage row keeps of a failure. A plugin's error text is
      // ours. A vendor's is not: it can repeat the call's own arguments, so
      // for a vendor call the row keeps a fixed note of what kind of failure
      // it was and none of the vendor's words (SCRUM-511). The caller still
      // gets the vendor's answer whole.
      const errorMessage = !isError
        ? null
        : vendor
          ? upstreamErrorNote(vendor.displayName, result)
          : content
              ?.filter((c) => c.type === "text")
              .map((c) => c.text)
              .join(" ") ?? null;

      // SCRUM-136: the at-failure net behind the pre-call check. A Google
      // insufficient-scope 403 that slipped through (unmapped tool, stale
      // row) reaches the user in words with a reconnect path; the RAW error
      // is what the usage row and the server log keep — the truth is metered,
      // the words are served.
      const scopeRewrite = rewriteScopeError({
        toolName,
        service: requiredService ?? null,
        errorText: errorMessage,
        surface,
        connectionsUrl: grantFixUrl,
      });
      if (scopeRewrite) {
        console.warn(`[scope-error] ${name}: ${errorMessage}`);
        result = {
          ...(result as Record<string, unknown>),
          content: [{ type: "text" as const, text: scopeRewrite }],
        };
      }
      // SCRUM-466: the provider refused a token it issued (a grant revoked on
      // its side). The plugin's words stand, followed by a connect link, in
      // the same shape as the gateway's own refusals; never metered.
      const failure = isError ? pluginFailureOf(result) : null;
      // SCRUM-225: Google refused our own plugin's call for a scope the
      // account lacks, said in the plugin's structured failure (status and
      // reason), never in words. It pauses a schedule like the pre-check's
      // refusal: marked missing_scope, but only with an access that can be
      // named truthfully from the grant (`missingAccessFor403`: the tool's
      // own scope when missing, else the one missing scope), never a guess
      // from the tool's name. Not when the grant holds every scope we
      // request (granting again cannot help).
      const scopeAccess = missingAccessFor403(toolName, resolvedScopes);
      if (
        // Google's service is served by our own gws-mcp plugin and no
        // vendor, whose error marker is stripped where its result enters.
        !vendor &&
        requiredService === GOOGLE_WORKSPACE_SERVICE &&
        isScopeRefusal(failure) &&
        !grantComplete &&
        scopeAccess
      ) {
        result = markNotConnected(result as CallToolResult, requiredService, "missing_scope", {
          access: scopeAccess,
          account: resolvedAccount,
        });
      }
      // Never metered, whichever way the refresh below goes.
      const tokenRefused = !!requiredService && failure?.kind === "http" && failure.status === 401;
      if (tokenRefused && requiredService) {
        // SCRUM-180: one refresh settles what the 401 meant. A grant the
        // provider no longer honours is refused at refresh and recorded on
        // the row, so the account reads needs_reconnect everywhere; a token
        // that was only stale comes back new, and nothing needs reconnecting.
        const check = await resolveServiceToken(db, userId, requiredService, accountEmail, { forceRefresh: true }).catch(
          () => null
        );
        if (check && "token" in check && check.token) {
          result = { content: [{ type: "text" as const, text: reissuedTokenMessage(requiredService, accountEmail ?? null) }], isError: true };
        } else {
          const refused = !!check && "refreshFailed" in check && check.reconnectNeeded;
          const sentence = refused
            ? refreshFailedMessage(check, grantFixUrl)
            : refusedCredentialMessage(requiredService, accountEmail ?? null);
          const link = await offerConnectLink(requiredService, extra);
          result = {
            ...(result as Record<string, unknown>),
            ...notConnectedResult({ service: requiredService, reason: "reconnect", sentence, link }),
          };
          // SCRUM-225: a refresh the provider refused for good is a dead
          // connection and pauses a schedule; one that settled nothing is not
          // known to be dead and does not.
          if (refused) result = markNotConnected(result, requiredService, "reconnect");
        }
      }
      // Fire-and-forget: metering must never slow the tool response. Latency
      // and sizes are already captured into the props here; trackToolCall is
      // self-contained (never throws) so the floating promise is safe.
      void track({
        toolName: usageName,
        connectorType: requiredService ?? null,
        accountEmail,
        ...runFields,
        latencyMs: Date.now() - startTime,
        responseSizeBytes: responseText.length,
        errorMessage,
        outcome: {
          thrown: false,
          isError,
          errorMessage,
          source: surface,
          toolName: name,
          failure,
          grantComplete,
          notConnected: tokenRefused,
        },
      });

      return result;
    } catch (error) {
      // A throw here is the transport's (a refused connection naming a
      // loopback port, the pool's timeout naming a server id, a plugin's raw
      // HTTP error body) or the file crossing's words for the caller. Only
      // the latter is shown; a failed result the plugin returned is not a
      // throw and never comes here.
      const words = thrownErrorWords(`${serverSlug}/${toolName} @ ${serverUrl}`, error);
      const note = words ?? INTERNAL_ERROR_MARKER;
      const failure = transportFailureOf(error);

      // Fire-and-forget (see the success path above): metering off the response
      // path, self-contained and never throwing.
      void track({
        toolName: usageName,
        connectorType: requiredService ?? null,
        accountEmail,
        ...runFields,
        latencyMs: Date.now() - startTime,
        responseSizeBytes: null,
        errorMessage: note,
        outcome: { thrown: true, errorMessage: note, source: surface, toolName: name },
      });

      return {
        content: [
          {
            type: "text" as const,
            // The tool tester's page shows a person no transport detail
            // (a host, a port, a path); the log line above keeps it.
            text:
              tester || words === null
                ? GENERIC_ERROR_MESSAGE
                : `Error calling ${echoName(serverSlug)}/${echoName(toolName)}: ${words}`,
          },
        ],
        isError: true,
        // A transport failure carries its kind, so a caller can tell a retry
        // from an error without the words (the test runner retries on it).
        ...(words === null && failure ? { _meta: { [PLUGIN_ERROR_META_KEY]: failure } } : {}),
      };
    }
  };
  server.setRequestHandler(CallToolRequestSchema, (request, extra) => callTool(request, extra));

  return server;
}
