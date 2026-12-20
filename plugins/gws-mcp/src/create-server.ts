import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { GwsClient, errorMessage } from "./gws-client.js";
import { allTools, toolHandlers } from "./tools/index.js";
import { validateArgs } from "./tools/validate.js";
import { errorMetaField, errorMetaFor } from "./error-meta.js";
import { officeFileRefusal } from "./tools/office-files.js";
import { notFoundAnswer } from "./tools/not-found.js";
import { noMailboxAnswer } from "./tools/no-mailbox.js";
import { withAliased, withFields } from "./tools/response.js";
import { withNamedToolLine } from "./tools/named-tool-hints.js";
import { ArgumentRefusal } from "./tools/argument-refusal.js";
import { GwsApiError, ResponseTooLargeError } from "./google-api/errors.js";
import { misplacedFieldLines } from "./tools/misplaced-field.js";
import { accountEcho, type CallContext } from "./call-context.js";

export const gwsClient = new GwsClient();

/** What to ask for instead when a response passes the size limit, per tool:
 * advice each tool can follow with what it takes (GWS step 1, item 4). The
 * error states the limit; this line follows it. */
const TOO_LARGE_ADVICE: Record<string, string> = {
  slides_get:
    'file_download_link with {"type":"drive_export","file_id":"<id>","format":"txt"} gives the deck\'s text.',
  drive_read_file:
    'file_download_link saves the file: {"type":"drive_file","file_id":"<id>"} for a stored file, or ' +
    '{"type":"drive_export","file_id":"<id>","format":"pdf"} for a Google Docs, Sheets, or Slides file.',
  docs_get: "Pass tab to read one tab, or start_index and end_index to read it in parts.",
  gws_run: "Ask for less: fields, a narrower range, or fewer results per page.",
};
// gws_run is listed only for some accounts, so the advice for every other
// tool names only what any caller holds.
const TOO_LARGE_GENERAL = "file_download_link can save the file instead.";

export function tooLargeAdvice(tool: string): string {
  return Object.hasOwn(TOO_LARGE_ADVICE, tool) ? TOO_LARGE_ADVICE[tool] : TOO_LARGE_GENERAL;
}

/** `context` is what the gateway's headers said for this session
 * (`call-context.ts`); absent, nothing is echoed. */
export function createMcpServer(client?: GwsClient, context: CallContext = {}): Server {
  const activeClient = client ?? gwsClient;
  const server = new Server(
    { name: "google-workspace", version: "1.0.0" },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: allTools,
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const { name, arguments: args = {} } = request.params;

    // Use the MCP bearer token for this call when the transport carries one
    const client = extra.authInfo?.token
      ? activeClient.withToken(extra.authInfo.token)
      : activeClient;

    try {
      const handler = toolHandlers.get(name);
      if (!handler) {
        return {
          content: [{ type: "text" as const, text: `Unknown tool: ${name}` }],
          isError: true,
          _meta: errorMetaField({ kind: "unknown_tool" }),
        };
      }
      // Validate against the tool's own advertised schema before the call
      // leaves us. The low-level Server does not do this, so without it a
      // missing or misspelled argument reaches Google and comes back as an
      // error describing Google's state rather than the caller's mistake.
      const tool = allTools.find((t) => t.name === name);
      const aliased = tool ? validateArgs(tool, args as Record<string, unknown>) : {};
      const called = args as Record<string, unknown>;
      // SCRUM-499: a raw call a named tool handles leads with that tool's line.
      const answer = withAliased(await handler(client, name, called), aliased);
      // GWS step 1, item 3: the account the gateway resolved, on drive_search.
      const echo = accountEcho(name, context);
      const echoed = Object.keys(echo).length > 0 ? (withFields(answer, echo) ?? answer) : answer;
      return withNamedToolLine(name, called, echoed);
    } catch (err) {
      // SCRUM-455: a Sheets, Docs or Slides request on an Office file gets
      // words that name the conversion instead of Google's bare 400.
      const office = await officeFileRefusal(client, name, err);
      // SCRUM-536: a Google account with no Gmail says so and names the account.
      const noMailbox = office ?? noMailboxAnswer(err, context);
      // SCRUM-493, SCRUM-495: an id Google cannot find gets words an agent
      // can act on, with Google's code and reason after them.
      const notFound = noMailbox ?? (await notFoundAnswer(client, err));
      const advice = err instanceof ResponseTooLargeError ? ` ${tooLargeAdvice(name)}` : "";
      // SCRUM-536: a Docs request field one level too high keeps Google's
      // message and gains a line naming the field's place.
      const misplaced =
        err instanceof GwsApiError && err.status === 400 ? misplacedFieldLines(err.request?.service, err.message) : [];
      const placed = misplaced.length > 0 ? `\n${misplaced.join("\n")}` : "";
      return {
        // An argument refusal is answered in its own words alone, so words
        // written to match the gateway's refusal reach the caller unchanged.
        content: [
          {
            type: "text" as const,
            text: notFound ?? (err instanceof ArgumentRefusal ? err.message : `Error: ${errorMessage(err)}${advice}${placed}`),
          },
        ],
        isError: true,
        _meta: errorMetaField(errorMetaFor(err)),
      };
    }
  });

  return server;
}
