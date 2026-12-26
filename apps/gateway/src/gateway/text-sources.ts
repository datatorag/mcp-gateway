/**
 * Who can write the text a read tool returns.
 *
 * One table, one entry per read tool, keyed by the name the gateway lists the
 * tool under, `<plugin slug>__<tool>`. An entry is the widest set of people
 * whose words can be in the answer:
 *
 * - `anyone`: somebody nobody let in can put words there. They send a mail
 *   or an invitation, share a file to an address, fill in a public form,
 *   file a request on a support portal, or send an event to a public key.
 * - `shared`: people the user or their company let in, such as the members
 *   of a workspace, a site, or a channel.
 * - `own`: the user's own settings, or values the provider computes, such as
 *   free times and totals. Nobody else's words are in it.
 *
 * How a tool is classed:
 *
 * - By its widest case, because the answer does not say which case it is. A
 *   Doc is usually the user's, and can be one a stranger shared, so it is
 *   `anyone`, and so is every other tool that reads the same files.
 * - Names count. A file name, a subject, or a display name is text its
 *   writer chose.
 * - Text the provider copies counts as its first writer's: a reply draft
 *   quotes the mail it answers.
 * - In doubt, the wider class.
 *
 * A tool with no entry is not known here, and a caller treats it as
 * `anyone`. That includes tools that return other people's text and are not
 * on the list of known reads, such as a raw API call or a fetched web page.
 *
 * The table is data and changes nothing on its own. `text-sources.test.ts`
 * holds it equal to `KNOWN_READ_TOOLS`, so a new read tool fails there until
 * someone classes it.
 */
export type TextWriters = "anyone" | "shared" | "own";

/** Ordered by name, as `KNOWN_READ_TOOLS` is. */
export const TEXT_WRITERS: Readonly<Record<string, TextWriters>> = {
  // A site can let visitors with no account comment. The pages themselves,
  // and the names of their files, are written by people with an account.
  "atlassian-mcp__confluence_get_attachment": "shared",
  "atlassian-mcp__confluence_get_comments": "anyone",
  "atlassian-mcp__confluence_get_page": "shared",
  "atlassian-mcp__confluence_list_pages": "shared",
  "atlassian-mcp__confluence_search": "shared",
  // An issue can be a request filed on a public support portal, with its
  // attachments and comments, and a link names the other issue's summary.
  "atlassian-mcp__jira_get_attachment": "anyone",
  "atlassian-mcp__jira_get_comments": "anyone",
  "atlassian-mcp__jira_get_issue": "anyone",
  "atlassian-mcp__jira_get_transitions": "shared",
  "atlassian-mcp__jira_list_fields": "shared",
  "atlassian-mcp__jira_list_issue_links": "anyone",
  "atlassian-mcp__jira_list_worklogs": "shared",
  "atlassian-mcp__jira_search": "anyone",
  // A portal customer is an account too, under a name they chose.
  "atlassian-mcp__jira_search_users": "anyone",
  "brevo-mcp__account_get": "shared",
  "brevo-mcp__campaign_export_recipients": "own",
  "brevo-mcp__campaign_get": "shared",
  "brevo-mcp__campaigns_list": "shared",
  // A signup form fills in a contact's attributes.
  "brevo-mcp__contact_get": "anyone",
  "brevo-mcp__contacts_search": "anyone",
  // A bounce carries the words of the server that refused the mail.
  "brevo-mcp__email_log": "anyone",
  "brevo-mcp__email_stats": "own",
  "brevo-mcp__lists_get": "shared",
  "brevo-mcp__process_get": "own",
  "brevo-mcp__templates_get": "shared",
  "gws-mcp__calendar_freebusy": "own",
  "gws-mcp__calendar_get_event": "anyone",
  // A calendar somebody shared keeps the name they gave it.
  "gws-mcp__calendar_list_calendars": "shared",
  "gws-mcp__calendar_list_events": "anyone",
  "gws-mcp__calendar_suggest_time": "own",
  "gws-mcp__contacts_directory_search": "shared",
  // A contact saved from a mail takes the name its sender gave.
  "gws-mcp__contacts_get": "anyone",
  "gws-mcp__contacts_list": "anyone",
  "gws-mcp__contacts_search": "anyone",
  "gws-mcp__docs_get": "anyone",
  "gws-mcp__drive_get_file": "anyone",
  "gws-mcp__drive_get_file_permissions": "anyone",
  "gws-mcp__drive_list_recent_files": "anyone",
  "gws-mcp__drive_read_file": "anyone",
  "gws-mcp__drive_search": "anyone",
  "gws-mcp__gmail_get_attachment": "anyone",
  "gws-mcp__gmail_get_draft": "anyone",
  "gws-mcp__gmail_list": "anyone",
  "gws-mcp__gmail_list_drafts": "anyone",
  "gws-mcp__gmail_list_filters": "own",
  "gws-mcp__gmail_list_labels": "own",
  "gws-mcp__gmail_read": "anyone",
  "gws-mcp__gmail_read_thread": "anyone",
  "gws-mcp__gmail_search": "anyone",
  "gws-mcp__sheets_find_rows": "anyone",
  "gws-mcp__sheets_get_metadata": "anyone",
  "gws-mcp__sheets_query": "anyone",
  "gws-mcp__sheets_read": "anyone",
  "gws-mcp__slides_get": "anyone",
  "gws-mcp__tasks_list": "own",
  // A task made from a mail takes the mail's subject as its title.
  "gws-mcp__tasks_list_tasks": "anyone",
  // A page opened to the web can take comments from people outside.
  "notion-mcp__notion_get_comments": "anyone",
  "notion-mcp__notion_get_database": "shared",
  // A public form adds a row, and a row is a page with a title.
  "notion-mcp__notion_get_page": "anyone",
  // A transcript holds what outside guests said, and a note's title can come
  // from the calendar event.
  "notion-mcp__notion_list_meeting_notes": "anyone",
  "notion-mcp__notion_list_users": "shared",
  "notion-mcp__notion_query_data_source": "anyone",
  "notion-mcp__notion_search": "anyone",
  "posthog-mcp__posthog_dashboards_list": "shared",
  // The key that sends events is public, so an event's name and properties,
  // a person's, and an error's are whatever its sender wrote, in a list, a
  // query, or a breakdown.
  "posthog-mcp__posthog_error_issues_list": "anyone",
  "posthog-mcp__posthog_events_list": "anyone",
  "posthog-mcp__posthog_hogql_query": "anyone",
  "posthog-mcp__posthog_insight_get": "anyone",
  "posthog-mcp__posthog_insights_list": "shared",
  "posthog-mcp__posthog_persons_search": "anyone",
  "posthog-mcp__posthog_project_get": "shared",
  "posthog-mcp__posthog_trends_query": "anyone",
  "posthog-mcp__posthog_web_overview": "own",
  // An app can post a stranger's words into a channel: a form, a forwarded
  // mail, a support request.
  "slack-mcp__slack_channel_history": "anyone",
  "slack-mcp__slack_channels_list": "shared",
  "slack-mcp__slack_files_list": "anyone",
  "slack-mcp__slack_messages_search": "anyone",
  "slack-mcp__slack_thread_read": "anyone",
  "slack-mcp__slack_users_lookup": "shared",
};

/** Who can write the text this tool returns, by the name the gateway lists it
 * under. `anyone` for a tool the table does not have. */
export function textWritersOf(namespacedName: string): TextWriters {
  return Object.hasOwn(TEXT_WRITERS, namespacedName) ? TEXT_WRITERS[namespacedName] : "anyone";
}
