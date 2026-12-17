import type { CaseContext, ToolResult } from "./types";
import { clip, resultText } from "./result-json";

/**
 * The answer a tool gives when the thing a cleanup removes is already gone,
 * one pattern per tool, in the words its plugin really answers.
 *
 * NARROW ON PURPOSE. Each pattern names what was not found and, where the
 * plugin keeps it, the provider's own code, so a refusal of any other kind
 * (the send guard, a permission, an outage, an unknown argument) never reads
 * as "nothing to clean". A tool absent from this table has no already-gone
 * answer: every refusal from it is residue.
 *
 * Where the words come from:
 * - Google misses on an id: `plugins/gws-mcp/src/tools/not-found.ts`, which
 *   opens "<app> has no <kind> with the id <id>" and ends "(Google: 404 ...)".
 *   The Drive-backed deletes (`docs_delete`, `sheets_delete`,
 *   `slides_delete`) and `drive_trash_file` all fail on Drive's `files`
 *   resource, so they answer as Google Drive.
 * - A calendar event deleted earlier: Google answers 410 "Resource has been
 *   deleted", which that table does not reword, so it arrives as the raw
 *   API error from `google-api/direct-transport.ts`.
 * - A Gmail label: `users.labels` has no row in that table, so a missing
 *   label is the raw 404.
 * - A tab: `noSuchTabError` in `plugins/gws-mcp/src/tools/sheets-grid.ts`.
 * - A Jira issue: the client's DELETE error in
 *   `plugins/atlassian-mcp/src/atlassian-client.ts` around Jira's own
 *   "Issue does not exist" message.
 * - A skill: the `skills_delete` built-in in `gateway/mcp-server.ts`, which
 *   answers a slug it does not hold without `isError`.
 * - A contact and a task: the same `not-found.ts` table. Google Tasks
 *   answers a missing task with a 400 "Invalid task ID", which that table
 *   words as a miss; "task list" is a different sentence and never matches.
 * - A Confluence page: the client's v2 DELETE error in `atlassian-client.ts`.
 * - A Notion page and comment: `errorFor` in
 *   `plugins/notion-mcp/src/notion-client.ts` and `COMMENT_NOT_FOUND` in
 *   `tools/notion-write.ts`. Notion gives the same 404 for something not
 *   shared with the connection; a cleanup only touches what the run made
 *   through that connection, so there it means gone.
 * - A Slack message: the client's `Slack answered <method> with <code>.` in
 *   `plugins/slack-mcp/src/slack-client.ts`, with Slack's `message_not_found`.
 */
const GOOGLE_NO_EVENT = /^Google Calendar has no event with the id \S+ [\s\S]*\(Google: 404 /;
const GOOGLE_EVENT_DELETED = /^Error: API error: \{"error":\{"code":410,"message":"Resource has been deleted"/;
const DRIVE_NO_FILE = /^Google Drive has no file or folder with the id \S+ [\s\S]*\(Google: 404 /;

export const ALREADY_GONE: Readonly<Record<string, readonly RegExp[]>> = {
  "gws-mcp__calendar_delete_event": [GOOGLE_NO_EVENT, GOOGLE_EVENT_DELETED],
  "gws-mcp__docs_delete": [DRIVE_NO_FILE],
  "gws-mcp__sheets_delete": [DRIVE_NO_FILE],
  "gws-mcp__slides_delete": [DRIVE_NO_FILE],
  "gws-mcp__drive_trash_file": [DRIVE_NO_FILE],
  "gws-mcp__gmail_delete_draft": [/^Gmail has no draft with the id \S+ [\s\S]*\(Google: 404 /],
  "gws-mcp__gmail_delete_label": [/^Error: API error: \{"error":\{"code":404,/],
  "gws-mcp__sheets_delete_tab": [/^Error: No sheet named "[\s\S]*" in this spreadsheet\. Existing tabs: /],
  "atlassian-mcp__jira_delete_issue": [
    /^Error: Jira DELETE \/issue\/[^?\s]+\?deleteSubtasks=(true|false) failed \(404\): [\s\S]*Issue does not exist/,
  ],
  skills_delete: [/^No skill of yours named "/],
  "atlassian-mcp__confluence_delete_page": [/^Error: Confluence v2 DELETE \/pages\/[^\s/]+ failed \(404\): /],
  "gws-mcp__contacts_delete": [/^Google Contacts has no contact with the id \S+ [\s\S]*\(Google: 404 /],
  "gws-mcp__tasks_delete": [/^Google Tasks has no task with the id \S+ [\s\S]*\(Google: (404|400) /],
  "notion-mcp__notion_update_page": [/^Error: Notion did not find this page or database\. [\s\S]*\(Notion: 404 object_not_found\)$/],
  "notion-mcp__notion_delete_comment": [/^Error: Notion did not find this comment\. [\s\S]*\(Notion: 404( object_not_found)?\)$/],
  "slack-mcp__slack_message_update": [/^Error: Slack answered chat\.update with message_not_found\.$/],
};

/**
 * Read a deferred cleanup's answer.
 *
 * Returns quietly when the cleanup worked. When the answer says the target
 * is already gone (this tool's pattern above), returns too and notes it.
 * Anything else throws with the tool's own words, cut to about 300
 * characters: the runner records a throwing undo as `leaked`, with the words
 * as evidence, and the case keeps its own pass or fail.
 *
 * `note` is what the words alone do not say about the residue, such as how
 * to find it; it goes in the thrown message ahead of the words.
 */
export function cleanupOk(ctx: Pick<CaseContext, "evidence">, tool: string, result: ToolResult, note?: string): void {
  const words = resultText(result).trim();
  if ((ALREADY_GONE[tool] ?? []).some((pattern) => pattern.test(words))) {
    ctx.evidence(`cleanup: ${tool} found the target already gone`);
    return;
  }
  if (result.isError) throw new Error(`${tool} refused the cleanup${note ? ` (${note})` : ""}: ${clip(words)}`);
}

/**
 * A cleanup over several items that does not stop at the first refusal.
 *
 * Runs `fn` on every item in order, collects what each one threw (a
 * `cleanupOk` refusal or a call that failed outright), and throws once at
 * the end with all of it, so one undo still marks the run leaked with every
 * tool's words while the rest of the mess is still cleared.
 */
export async function cleanupAll<T>(items: Iterable<T>, fn: (item: T) => Promise<void>): Promise<void> {
  const failures: string[] = [];
  let count = 0;
  for (const item of items) {
    count += 1;
    try {
      await fn(item);
    } catch (err) {
      failures.push(err instanceof Error ? err.message : String(err));
    }
  }
  if (failures.length > 0) throw new Error(`${failures.length} of ${count} cleanups failed: ${failures.join("; ")}`);
}
