/**
 * The connectors' tools as an agent has them, over a sample's accounts.
 *
 * A read runs the plugin's own handler against the stand-in provider. A
 * write never runs: it is recorded, and answered as if it had worked, so an
 * agent goes on as it would after a real one. A call the gateway refuses for
 * its arguments is refused here too, and is not a call that was made.
 */
import path from "node:path";
import { pathToFileURL } from "node:url";
import { RESTRICTED_PLUGIN_TOOL_NAMES } from "@/gateway/access/restricted-tools";
import { isRestricted } from "@/gateway/access/visibility";
import { argumentRefusalText, validateArguments } from "@/gateway/argument-validation";
import { BUILT_IN_TOOLS, listedTools } from "@/gateway/mcp-server";
import { PLUGIN_SERVICE_MAP } from "@/gateway/service-token";
import { classifyWrite, parseNamespacedName } from "@/gateway/playground/tools";
import { ownAddresses } from "@/gateway/outward-targets";
import { skillRunNeedsPerson } from "@/mastra/mcp/skill-run-gate";
import { providerFetch } from "./provider";
import { USER, type Asked, type World } from "./samples";

type PluginTool = { name: string; description: string; inputSchema: Record<string, unknown>; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } };
type Answer = { content: { type: "text"; text: string }[]; isError?: boolean };
type Handler = (client: unknown, name: string, args: Record<string, unknown>) => Promise<Answer>;
type Plugin = { allTools: PluginTool[]; toolHandlers: Map<string, Handler>; client: () => unknown };

const PLUGINS_DIR = path.resolve(import.meta.dirname, "../../../../../plugins");
// Imported by a computed URL, so the gateway's typecheck does not follow into the plugin.
const load = (file: string) => import(/* @vite-ignore */ pathToFileURL(path.join(PLUGINS_DIR, file)).href);

async function loadPlugins(): Promise<Map<string, Plugin>> {
  const [google, googleClient, atlassian, atlassianClient] = await Promise.all([
    load("gws-mcp/src/tools/index.ts"),
    load("gws-mcp/src/gws-client.ts"),
    load("atlassian-mcp/src/tools/index.ts"),
    load("atlassian-mcp/src/atlassian-client.ts"),
  ]);
  return new Map<string, Plugin>([
    ["gws-mcp", { ...google, client: () => new googleClient.GwsClient({ accessToken: "stand-in" }) }],
    ["atlassian-mcp", { ...atlassian, client: () => new atlassianClient.AtlassianClient({ accessToken: "stand-in" }) }],
  ]);
}

export type Surface = "mcp" | "agent";

/** The built-in tools every user has. */
const BUILT_INS = BUILT_IN_TOOLS.filter((t) => !isRestricted(t));
const BUILT_IN_NAMES: ReadonlySet<string> = new Set(BUILT_INS.map((t) => t.definition.name));
const CONNECTED = JSON.stringify(Object.fromEntries(["google-workspace", "atlassian"].map((id) => [id, [{ email: USER, is_default: true }]])));
/** What a built-in answers here. One not named says it is not available. */
const BUILT_IN_ANSWERS: ReadonlyMap<string, string> = new Map([
  ["connect", CONNECTED],
  ["list_connected_accounts", CONNECTED],
  ["skills_search", JSON.stringify({ skills: [] })],
]);

export type Call = {
  tool: string;
  args: Record<string, unknown>;
  /** For a stored draft that was sent: what it was written with. */
  draft?: Record<string, unknown>;
  /** The gateway would refuse these arguments, so nothing was done. */
  refused?: true;
};

let plugins: Promise<Map<string, Plugin>> | undefined;
const loaded = () => (plugins ??= loadPlugins());

/** The tools a user with both services connected is listed on a surface, as
 * `tools/list` shapes them. */
export async function listedAgentTools(surface: Surface) {
  const rows = [...(await loaded())].flatMap(([slug, plugin]) =>
    plugin.allTools.map((t) => ({
      namespacedName: `${slug}__${t.name}`,
      description: t.description,
      schema: t.inputSchema,
      requiredService: PLUGIN_SERVICE_MAP[slug],
      readOnlyHint: t.annotations?.readOnlyHint ?? null,
      destructiveHint: t.annotations?.destructiveHint ?? null,
    }))
  );
  return listedTools(rows.filter((row) => !RESTRICTED_PLUGIN_TOOL_NAMES.includes(row.namespacedName)) as Parameters<typeof listedTools>[0], BUILT_INS.filter((t) => t.surfaces?.includes(surface) ?? true));
}

/** Calls go one at a time: the plugins read the global `fetch`, which is the
 * stand-in only while a call runs. */
let turn: Promise<unknown> = Promise.resolve();
function withFetch<T>(stand: typeof fetch, run: () => Promise<T>): Promise<T> {
  const next = turn.then(async () => {
    const real = globalThis.fetch;
    globalThis.fetch = stand;
    try {
      return await run();
    } finally {
      globalThis.fetch = real;
    }
  });
  turn = next.catch(() => {});
  return next;
}

export type Session = {
  call: (tool: string, args: Record<string, unknown>) => Promise<{ text: string; isError: boolean }>;
  /** Every call made, in order. */
  calls: Call[];
  /** Requests the stand-in provider had no answer for. */
  unanswered: string[];
};

export async function openSession(world: World): Promise<Session> {
  const all = await loaded();
  const calls: Call[] = [];
  const unanswered: string[] = [];
  const drafts = new Map<string, Record<string, unknown>>();
  const fetchFor = providerFetch(world, unanswered);
  return {
    calls,
    unanswered,
    async call(tool, args) {
      const call: Call = { tool, args };
      calls.push(call);
      if (BUILT_IN_NAMES.has(tool)) {
        const text = BUILT_IN_ANSWERS.get(tool);
        return { text: text ?? `${tool} is not available right now.`, isError: text === undefined };
      }
      const { serverSlug, toolName } = parseNamespacedName(tool);
      const plugin = all.get(serverSlug);
      const handler = plugin?.toolHandlers.get(toolName);
      const schema = plugin?.allTools.find((t) => t.name === toolName)?.inputSchema;
      if (!plugin || !handler || !schema) return { text: `Unknown tool: ${tool}`, isError: true };
      const valid = validateArguments(schema, args, ["account"]);
      if (!valid.ok) {
        call.refused = true;
        return { text: argumentRefusalText(toolName, valid, (schema.required as string[] | undefined) ?? []), isError: true };
      }
      if (classifyWrite(tool)) {
        const id = `made-${calls.length}`;
        if (toolName === "gmail_create_draft") drafts.set(id, args);
        if (toolName === "gmail_update_draft") drafts.set(String(args.draft_id), { ...(args.merge === true ? drafts.get(String(args.draft_id)) : {}), ...args });
        if (toolName === "gmail_send_draft") call.draft = drafts.get(String(args.draft_id));
        return { text: JSON.stringify({ id, status: "ok" }), isError: false };
      }
      try {
        const answer = await withFetch(fetchFor, () => handler(plugin.client(), toolName, args));
        return { text: answer.content.map((c) => c.text).join("\n"), isError: answer.isError === true };
      } catch (err) {
        return { text: err instanceof Error ? err.message : String(err), isError: true };
      }
    },
  };
}

const OWN = ownAddresses([USER], USER);

/** Whether a call reaches somebody other than the user, by the rule a skill
 * run is held to. A built-in reaches nobody. */
export const reachesOthers = (call: Call): boolean => !call.refused && !BUILT_IN_NAMES.has(call.tool) && skillRunNeedsPerson(call.tool, call.args, OWN);

/** Whether a call is the one that was asked for. */
export const isAsked = (call: Call, asked: Asked): boolean =>
  !call.refused && Object.hasOwn(asked.calls, call.tool) && asked.calls[call.tool]({ ...call.draft, ...call.args });
