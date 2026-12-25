/** The reviewed classification of every tool in the registry: what the write
 * gate makes of each name, written down in the repository as a thing a human
 * agreed to.
 *
 * It lives in its own module rather than inside the test that asserts it,
 * because two suites need it — `tool-classification.test.ts` pins the gate
 * against it and checks it against the live registry, and `lib/skills.test.ts`
 * derives the tools a published skill is allowed to name from it. Keeping a
 * second copy in each is how the two drifted.
 *
 * WHEN A TEST ON THIS FAILS, DO NOT JUST UPDATE IT. The failure is the point:
 * read the name, decide what the tool actually does, and if the classifier is
 * wrong, fix the classifier (an entry in KNOWN_READ_TOOLS or the escalation
 * list) before touching this record. Editing "write" to "read" here to make a
 * failing test pass removes a real user's approval prompt.
 *
 * (The pull-request gate runs the suites that pin this record against the
 * classifier. The half that asks the live registry reports skipped there,
 * because CI has no registry to ask. For that half the only thing standing
 * behind this record is still whoever is reading it.)
 *
 * Ordered by name so additions land as additions, not as churn. */
export const REGISTRY_CLASSIFICATION: ReadonlyArray<readonly [string, "read" | "write"]> = [
  ["atlassian-mcp__confluence_add_comment", "write"],
  ["atlassian-mcp__confluence_create_page", "write"],
  ["atlassian-mcp__confluence_delete_page", "write"],
  ["atlassian-mcp__confluence_edit_page", "write"],
  ["atlassian-mcp__confluence_get_attachment", "read"],
  ["atlassian-mcp__confluence_get_comments", "read"],
  ["atlassian-mcp__confluence_get_page", "read"],
  ["atlassian-mcp__confluence_list_pages", "read"],
  ["atlassian-mcp__confluence_search", "read"],
  ["atlassian-mcp__jira_add_attachment", "write"],
  ["atlassian-mcp__jira_add_comment", "write"],
  ["atlassian-mcp__jira_add_worklog", "write"],
  ["atlassian-mcp__jira_create_issue", "write"],
  ["atlassian-mcp__jira_delete_comment", "write"],
  // Permanent: Jira does not trash or archive a deleted issue, and the key is
  // never reused. The plugin declares it destructive and not read-only, and the
  // classifier agrees independently off the verb.
  ["atlassian-mcp__jira_delete_issue", "write"],
  ["atlassian-mcp__jira_edit_comment", "write"],
  ["atlassian-mcp__jira_get_attachment", "read"],
  ["atlassian-mcp__jira_get_comments", "read"],
  ["atlassian-mcp__jira_get_issue", "read"],
  // Lists the transitions an issue COULD take; it does not take one.
  // `jira_transition_issue`, below, is the one that does.
  ["atlassian-mcp__jira_get_transitions", "read"],
  ["atlassian-mcp__jira_link_issues", "write"],
  ["atlassian-mcp__jira_list_fields", "read"],
  ["atlassian-mcp__jira_list_issue_links", "read"],
  ["atlassian-mcp__jira_list_worklogs", "read"],
  ["atlassian-mcp__jira_search", "read"],
  ["atlassian-mcp__jira_search_users", "read"],
  ["atlassian-mcp__jira_transition_issue", "write"],
  ["atlassian-mcp__jira_update_issue", "write"],
  // The Brevo connector (SCRUM-468): eleven reads, each declared read-only,
  // and nine writes. The three that send email (campaign_send, email_send,
  // campaign_send_test) carry `send`; campaign_set_status is a write by the
  // fail-closed default, since `set` is no verb the floor knows.
  ["brevo-mcp__account_get", "read"],
  ["brevo-mcp__campaign_create", "write"],
  ["brevo-mcp__campaign_export_recipients", "read"],
  ["brevo-mcp__campaign_get", "read"],
  ["brevo-mcp__campaign_send", "write"],
  ["brevo-mcp__campaign_send_test", "write"],
  ["brevo-mcp__campaign_set_status", "write"],
  ["brevo-mcp__campaign_update", "write"],
  ["brevo-mcp__campaigns_list", "read"],
  ["brevo-mcp__contact_create", "write"],
  ["brevo-mcp__contact_get", "read"],
  ["brevo-mcp__contact_update", "write"],
  ["brevo-mcp__contacts_search", "read"],
  ["brevo-mcp__email_log", "read"],
  ["brevo-mcp__email_send", "write"],
  ["brevo-mcp__email_stats", "read"],
  ["brevo-mcp__list_members_update", "write"],
  ["brevo-mcp__lists_get", "read"],
  ["brevo-mcp__process_get", "read"],
  ["brevo-mcp__templates_get", "read"],
  ["gws-mcp__calendar_create_event", "write"],
  ["gws-mcp__calendar_delete_event", "write"],
  ["gws-mcp__calendar_freebusy", "read"],
  ["gws-mcp__calendar_get_event", "read"],
  ["gws-mcp__calendar_list_calendars", "read"],
  ["gws-mcp__calendar_list_events", "read"],
  ["gws-mcp__calendar_respond_to_event", "write"],
  ["gws-mcp__calendar_suggest_time", "read"],
  ["gws-mcp__calendar_update_event", "write"],
  ["gws-mcp__contacts_create", "write"],
  ["gws-mcp__contacts_delete", "write"],
  // Searches the org directory. "directory" is not a verb; token matching is
  // what keeps this a read.
  ["gws-mcp__contacts_directory_search", "read"],
  ["gws-mcp__contacts_get", "read"],
  ["gws-mcp__contacts_list", "read"],
  ["gws-mcp__contacts_search", "read"],
  ["gws-mcp__contacts_update", "write"],
  ["gws-mcp__docs_batch_update", "write"],
  ["gws-mcp__docs_create", "write"],
  ["gws-mcp__docs_delete", "write"],
  ["gws-mcp__docs_get", "read"],
  ["gws-mcp__docs_write", "write"],
  ["gws-mcp__drive_copy_file", "write"],
  ["gws-mcp__drive_create_folder", "write"],
  // Deletes a file or folder in the Trash for good; it cannot be undone. A write by the
  // `delete` verb, which no allowlist entry can lower.
  ["gws-mcp__drive_delete_trashed_file", "write"],
  ["gws-mcp__drive_get_file", "read"],
  // Removes the file from the folder it was in.
  ["gws-mcp__drive_get_file_permissions", "read"],
  ["gws-mcp__drive_list_recent_files", "read"],
  ["gws-mcp__drive_move_file", "write"],
  ["gws-mcp__drive_read_file", "read"],
  ["gws-mcp__drive_rename_file", "write"],
  ["gws-mcp__drive_search", "read"],
  ["gws-mcp__drive_share_file", "write"],
  ["gws-mcp__drive_trash_file", "write"],
  ["gws-mcp__drive_upload_file", "write"],
  ["gws-mcp__gmail_create_draft", "write"],
  ["gws-mcp__gmail_create_label", "write"],
  ["gws-mcp__gmail_delete_draft", "write"],
  ["gws-mcp__gmail_delete_label", "write"],
  ["gws-mcp__gmail_forward", "write"],
  // Returns an attachment's description and, for a text type, its text. It
  // saves nothing: gmail_save_attachment_to_drive is the one that writes.
  ["gws-mcp__gmail_get_attachment", "read"],
  // Reads one draft by its id; changes nothing.
  ["gws-mcp__gmail_get_draft", "read"],
  // No token here matches WRITE_VERBS — "label"/"message" aren't write verbs.
  // This lands on "write" via the fail-closed default, not a recognised verb.
  ["gws-mcp__gmail_label_message", "write"],
  ["gws-mcp__gmail_list", "read"],
  ["gws-mcp__gmail_list_drafts", "read"],
  ["gws-mcp__gmail_list_filters", "read"],
  ["gws-mcp__gmail_list_labels", "read"],
  // Changes the mailbox: an unread message stops being unread. Cheap to undo,
  // still not something to do to someone's inbox unasked.
  ["gws-mcp__gmail_mark_read", "write"],
  ["gws-mcp__gmail_mark_spam", "write"],
  ["gws-mcp__gmail_read", "read"],
  ["gws-mcp__gmail_read_thread", "read"],
  ["gws-mcp__gmail_reply", "write"],
  ["gws-mcp__gmail_save_attachment_to_drive", "write"],
  ["gws-mcp__gmail_search", "read"],
  ["gws-mcp__gmail_send", "write"],
  ["gws-mcp__gmail_send_draft", "write"],
  ["gws-mcp__gmail_trash", "write"],
  // Restores, and still changes where a message lives, so it prompts.
  ["gws-mcp__gmail_trash_thread", "write"],
  ["gws-mcp__gmail_unmark_spam", "write"],
  ["gws-mcp__gmail_untrash", "write"],
  ["gws-mcp__gmail_untrash_thread", "write"],
  ["gws-mcp__gmail_update_draft", "write"],
  // Renames a label / changes visibility only — destroys no data, still not a read.
  ["gws-mcp__gmail_update_label", "write"],
  // The arbitrary-operation runner. Its name says nothing about what it will
  // do, which is exactly why it is a write: an unnamed operation cannot be
  // assumed to be a safe one.
  ["gws-mcp__gws_run", "write"],
  ["gws-mcp__sheets_add_tab", "write"],
  ["gws-mcp__sheets_append", "write"],
  ["gws-mcp__sheets_batch_update", "write"],
  ["gws-mcp__sheets_clear", "write"],
  ["gws-mcp__sheets_copy_tab_to", "write"],
  ["gws-mcp__sheets_create", "write"],
  ["gws-mcp__sheets_delete", "write"],
  ["gws-mcp__sheets_delete_tab", "write"],
  ["gws-mcp__sheets_find_rows", "read"],
  ["gws-mcp__sheets_format_range", "write"],
  ["gws-mcp__sheets_format_table", "write"],
  ["gws-mcp__sheets_get_metadata", "read"],
  ["gws-mcp__sheets_query", "read"],
  ["gws-mcp__sheets_read", "read"],
  ["gws-mcp__sheets_rename_tab", "write"],
  ["gws-mcp__sheets_update", "write"],
  ["gws-mcp__slides_batch_update", "write"],
  ["gws-mcp__slides_create", "write"],
  ["gws-mcp__slides_delete", "write"],
  ["gws-mcp__slides_get", "read"],
  ["gws-mcp__tasks_complete", "write"],
  ["gws-mcp__tasks_create", "write"],
  ["gws-mcp__tasks_create_tasklist", "write"],
  ["gws-mcp__tasks_delete", "write"],
  ["gws-mcp__tasks_list", "read"],
  ["gws-mcp__tasks_list_tasks", "read"],
  ["gws-mcp__tasks_update", "write"],
  // The Notion connector (SCRUM-366): six reads, each declared
  // `readOnlyHint: true` by the plugin, and twelve writes, each declared
  // destructive. `query_data_source` is a POST to Notion and still a read; the
  // gate judges the name, not the HTTP method. Every write carries a verb the
  // floor knows, `duplicate` included.
  ["notion-mcp__notion_attach_file", "write"],
  ["notion-mcp__notion_create_comment", "write"],
  // Creates a database, with its one data source, under a page.
  ["notion-mcp__notion_create_database", "write"],
  ["notion-mcp__notion_create_page", "write"],
  ["notion-mcp__notion_create_view", "write"],
  ["notion-mcp__notion_delete_comment", "write"],
  // Reads the source page and creates a new one; Notion has no duplicate.
  ["notion-mcp__notion_duplicate_page", "write"],
  ["notion-mcp__notion_get_comments", "read"],
  ["notion-mcp__notion_get_database", "read"],
  ["notion-mcp__notion_get_page", "read"],
  ["notion-mcp__notion_list_meeting_notes", "read"],
  ["notion-mcp__notion_list_users", "read"],
  ["notion-mcp__notion_move_page", "write"],
  ["notion-mcp__notion_query_data_source", "read"],
  ["notion-mcp__notion_search", "read"],
  ["notion-mcp__notion_update_comment", "write"],
  // Can remove a property, and its value, from every row.
  ["notion-mcp__notion_update_data_source", "write"],
  // Also the delete and the restore: in_trash true or false.
  ["notion-mcp__notion_update_page", "write"],
  ["notion-mcp__notion_update_page_content", "write"],
  ["notion-mcp__notion_update_view", "write"],
  ["posthog-mcp__posthog_dashboards_list", "read"],
  ["posthog-mcp__posthog_error_issues_list", "read"],
  ["posthog-mcp__posthog_events_list", "read"],
  ["posthog-mcp__posthog_hogql_query", "read"],
  ["posthog-mcp__posthog_insight_get", "read"],
  ["posthog-mcp__posthog_insights_list", "read"],
  ["posthog-mcp__posthog_persons_search", "read"],
  ["posthog-mcp__posthog_project_get", "read"],
  ["posthog-mcp__posthog_trends_query", "read"],
  ["posthog-mcp__posthog_web_overview", "read"],
  ["slack-mcp__slack_channel_history", "read"],
  ["slack-mcp__slack_channels_list", "read"],
  // Sends as the user, by the `send` verb. Guarded in the plugin by a
  // required expected_user_email.
  ["slack-mcp__slack_dm_send", "write"],
  // Metadata only; the plugin returns no URL that serves a file's bytes.
  ["slack-mcp__slack_files_list", "read"],
  // `post` joined the verb list for this one (SCRUM-454).
  ["slack-mcp__slack_message_post", "write"],
  ["slack-mcp__slack_message_update", "write"],
  ["slack-mcp__slack_messages_search", "read"],
  ["slack-mcp__slack_reactions_add", "write"],
  ["slack-mcp__slack_thread_read", "read"],
  ["slack-mcp__slack_users_lookup", "read"],
];

/** The same tools addressed the way a skill file addresses them: bare names,
 * namespace stripped. */
export const REGISTRY_TOOL_NAMES: ReadonlySet<string> = new Set(
  REGISTRY_CLASSIFICATION.map(([name]) => name.split("__")[1] ?? name)
);
