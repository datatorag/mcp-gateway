-- ROLLBACK of the registry change for gws-mcp. PROPOSAL: NOT RUN.
-- Returns the rows to what gateway 6623104193a7c3f50bdc133c790e15c639560164 served, from what 7520ef7ad016d88fa3f9848ac979fe26dba33822 served.
-- 7 row(s) change, 1 added, 0 removed.
-- Rows for gws-mcp: 88 before, 89 after.
--   restores calendar_delete_event: description, input_schema_json
--   restores calendar_list_events: description, input_schema_json
--   restores gmail_create_label: description, input_schema_json
--   restores gmail_list_drafts: description, input_schema_json
--   restores gmail_mark_spam: description, input_schema_json
--   restores gmail_unmark_spam: description, input_schema_json
--   restores gmail_update_label: description, input_schema_json
--   deletes gmail_get_draft
-- A re-inserted row is a NEW row: its id, enabled flag and counters are the table's defaults,
-- not what the deleted row had.
-- Each statement is guarded by the md5 of the row's description and of input_schema_json::text
-- as the other commit's plugin served them. If the live row differs, the statement touches
-- nothing, the block raises and the transaction rolls back.
-- One transaction. Run by a person, on a confirmation that names the database. See the
-- SCRUM-390 spec for the order against the deploy.

BEGIN;
SET LOCAL standard_conforming_strings = on;
DO $registry_change$
DECLARE n int;
BEGIN
  -- calendar_delete_event
  UPDATE tools t SET description = 'Delete a calendar event by its event ID.', input_schema_json = '{"type":"object","properties":{"event_id":{"type":"string","description":"The calendar event ID to delete"},"calendar_id":{"type":"string","description":"Calendar ID (default: \"primary\")"},"send_updates":{"type":"string","enum":["all","externalOnly","none"],"description":"Who to send cancellation notifications to (default: \"all\")"}},"required":["event_id"]}'::jsonb, read_only_hint = false, destructive_hint = true, updated_at = now()
  FROM mcp_servers s
  WHERE s.id = t.mcp_server_id AND s.slug = 'gws-mcp' AND t.name = 'calendar_delete_event'
    AND md5(t.description) = 'de7776c922d39b726e6c82cb6a7ce606'
    AND md5(t.input_schema_json::text) = 'a845dff3b1ee806faab430bde6cfea7c'
    AND t.read_only_hint IS NOT DISTINCT FROM false
    AND t.destructive_hint IS NOT DISTINCT FROM true
  ;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'rollback calendar_delete_event: expected 1 row, updated %', n; END IF;

  -- calendar_list_events
  UPDATE tools t SET description = 'List upcoming events from a Google Calendar. By default returns a compact view per event: id, title, start/end, location, plain-text description (HTML stripped, truncated), organizer email, attendee count plus your own response status, the full attendee roster when the meeting has 10 or fewer people, a recurring flag with the series ID (recurring_event_id) on each occurrence of a repeating event, attachments, and the video join link (Meet or conference-data providers like Zoom). Only large-meeting rosters, reminders, and raw HTML are dropped; full returns the raw Calendar API payload, or calendar_get_event for one event''s complete detail.', input_schema_json = '{"type":"object","properties":{"calendar_id":{"type":"string","description":"Calendar ID (default: \"primary\" for the user''s main calendar)"},"time_min":{"type":"string","description":"Start of time range (ISO 8601, e.g., \"2024-06-01T00:00:00Z\"). Defaults to now."},"time_max":{"type":"string","description":"End of time range (ISO 8601, e.g., \"2024-06-30T23:59:59Z\"). Defaults to 7 days from now."},"max_results":{"type":"number","description":"Maximum number of events to return (default: 20)"},"query":{"type":"string","description":"Free text matched against titles, descriptions, locations, and guests. A text match, not a search by meaning."},"page_token":{"type":"string","description":"The nextPageToken from an earlier call with the same calendar, time range and query, to read the page of events after it."},"updated_min":{"type":"string","description":"Only events changed at or after this time (RFC 3339, e.g. \"2024-06-01T00:00:00Z\"), for reading what changed since an earlier call. The time range still applies. Google refuses a time too far in the past (410 updatedMinTooLongAgo), and then a full read is the way back. Optional."},"show_deleted":{"type":"boolean","description":"When true, cancelled and deleted events are included, each with status \"cancelled\". Defaults to false."},"order_by":{"type":"string","enum":["startTime","updated"],"description":"\"startTime\" (default) orders events by when they start; \"updated\" orders them by when they were last changed."},"full":{"type":"boolean","description":"Return the raw Calendar API response instead of the compact view: full attendee rosters, reminders, conferenceData, htmlLink, and original (often HTML) descriptions. On busy calendars this can be very large, and the default compact view is smaller."},"time_zone":{"type":"string","description":"The IANA time zone answers are written in, such as \"Asia/Tokyo\": each time carries that zone''s offset, and all-day events keep their dates. Sent as Google''s timeZone. The answer''s timeZone stays the calendar''s own. Default: the calendar''s time zone."},"max_description_chars":{"type":"number","description":"In the compact view, truncate each event''s plain-text description to this many characters (default: 500; adds a truncation marker). Set to 0 to omit descriptions entirely. Ignored when full is true."}},"required":[]}'::jsonb, read_only_hint = true, destructive_hint = false, updated_at = now()
  FROM mcp_servers s
  WHERE s.id = t.mcp_server_id AND s.slug = 'gws-mcp' AND t.name = 'calendar_list_events'
    AND md5(t.description) = '8b1e20acb425d437242da1a5951feb9e'
    AND md5(t.input_schema_json::text) = '12956d880dac734e78b757efcd849f29'
    AND t.read_only_hint IS NOT DISTINCT FROM true
    AND t.destructive_hint IS NOT DISTINCT FROM false
  ;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'rollback calendar_list_events: expected 1 row, updated %', n; END IF;

  -- gmail_create_label
  UPDATE tools t SET description = 'Create a Gmail label, or find it if it already exists. Nested labels use ''/'' in the name (e.g. ''Alerts/Invoices''). Returns the label including its ID, which can be used with gmail_label_message; when a label with that name already exists the existing label is returned as found (existed: true), so it is safe to call once per run without listing labels first.', input_schema_json = '{"type":"object","properties":{"name":{"type":"string","description":"The label name to create"}},"required":["name"]}'::jsonb, read_only_hint = false, destructive_hint = false, updated_at = now()
  FROM mcp_servers s
  WHERE s.id = t.mcp_server_id AND s.slug = 'gws-mcp' AND t.name = 'gmail_create_label'
    AND md5(t.description) = '451f9c49ea0015b03d1096e08fd1db41'
    AND md5(t.input_schema_json::text) = '8182db953b0484cf28b50a1e5d81f1f0'
    AND t.read_only_hint IS NOT DISTINCT FROM false
    AND t.destructive_hint IS NOT DISTINCT FROM false
  ;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'rollback gmail_create_label: expected 1 row, updated %', n; END IF;

  -- gmail_list_drafts
  UPDATE tools t SET description = 'Lists the drafts in a Gmail mailbox. Returns one entry per draft with its draft ID, the ID of the message it holds and that message''s thread ID, plus a count and a page token when more drafts remain. The draft ID is what gmail_update_draft, gmail_send_draft and gmail_delete_draft take; the message ID is what gmail_read takes to show the draft''s content. A mailbox with no drafts answers with a count of 0 and an empty list.', input_schema_json = '{"type":"object","properties":{"max_results":{"type":"number","description":"The most drafts to return in one page (default: 20, at most 500)."},"query":{"type":"string","description":"Narrows the list to drafts matching a Gmail search query, in the same syntax as gmail_search (for example \"subject:invoice\" or \"to:someone@example.com\")."},"page_token":{"type":"string","description":"The nextPageToken from an earlier call, to read the page after it."}},"required":[]}'::jsonb, read_only_hint = true, destructive_hint = false, updated_at = now()
  FROM mcp_servers s
  WHERE s.id = t.mcp_server_id AND s.slug = 'gws-mcp' AND t.name = 'gmail_list_drafts'
    AND md5(t.description) = '0c53958055f011120eee04e61e65e665'
    AND md5(t.input_schema_json::text) = '266dfd83e9df00b37a80fa71c33324a5'
    AND t.read_only_hint IS NOT DISTINCT FROM true
    AND t.destructive_hint IS NOT DISTINCT FROM false
  ;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'rollback gmail_list_drafts: expected 1 row, updated %', n; END IF;

  -- gmail_mark_spam
  UPDATE tools t SET description = 'Reports one Gmail message as spam. Takes the message ID. The message gets Gmail''s SPAM label and leaves the inbox, as the Report spam button does, and Gmail deletes spam for good after 30 days; gmail_unmark_spam moves it back before then. Returns the message ID, whether it is now in spam, and the labels it carries afterwards. Acts on the one message named, not on the rest of its thread.', input_schema_json = '{"type":"object","properties":{"message_id":{"type":"string","description":"The ID of the message to report as spam."}},"required":["message_id"]}'::jsonb, read_only_hint = false, destructive_hint = true, updated_at = now()
  FROM mcp_servers s
  WHERE s.id = t.mcp_server_id AND s.slug = 'gws-mcp' AND t.name = 'gmail_mark_spam'
    AND md5(t.description) = '75d64a208f27fb2a60c95904fd9ec326'
    AND md5(t.input_schema_json::text) = '3ef328163af678ed20c95e98cbf9f0af'
    AND t.read_only_hint IS NOT DISTINCT FROM false
    AND t.destructive_hint IS NOT DISTINCT FROM true
  ;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'rollback gmail_mark_spam: expected 1 row, updated %', n; END IF;

  -- gmail_unmark_spam
  UPDATE tools t SET description = 'Moves one Gmail message out of spam and back to the inbox, as the Not spam button does. Takes the message ID. Returns the message ID, whether it is still in spam, and the labels it carries afterwards.', input_schema_json = '{"type":"object","properties":{"message_id":{"type":"string","description":"The ID of the message to move out of spam."}},"required":["message_id"]}'::jsonb, read_only_hint = false, destructive_hint = false, updated_at = now()
  FROM mcp_servers s
  WHERE s.id = t.mcp_server_id AND s.slug = 'gws-mcp' AND t.name = 'gmail_unmark_spam'
    AND md5(t.description) = 'a8a4185602bca8c986abd809c92222e1'
    AND md5(t.input_schema_json::text) = 'd99e6bee30fbb18be7474b17464923c7'
    AND t.read_only_hint IS NOT DISTINCT FROM false
    AND t.destructive_hint IS NOT DISTINCT FROM false
  ;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'rollback gmail_unmark_spam: expected 1 row, updated %', n; END IF;

  -- gmail_update_label
  UPDATE tools t SET description = 'Rename an existing Gmail label, or change its visibility. Takes the label ID (from gmail_list_labels), not the label name. Renaming a label keeps it on every message already labelled with it.', input_schema_json = '{"type":"object","properties":{"label_id":{"type":"string","description":"The label ID to update (from gmail_list_labels)"},"name":{"type":"string","description":"New label name. Nested labels use ''/'' (e.g. ''Alerts/Invoices'')"},"label_list_visibility":{"type":"string","description":"Whether the label shows in the label list: labelShow, labelShowIfUnread, or labelHide"},"message_list_visibility":{"type":"string","description":"Whether the label shows on messages in the message list: show or hide"}},"required":["label_id"]}'::jsonb, read_only_hint = false, destructive_hint = false, updated_at = now()
  FROM mcp_servers s
  WHERE s.id = t.mcp_server_id AND s.slug = 'gws-mcp' AND t.name = 'gmail_update_label'
    AND md5(t.description) = 'ea896b54369e7fd65c27625deb102cce'
    AND md5(t.input_schema_json::text) = '13d8fba752744011ea7a4ef311c243b2'
    AND t.read_only_hint IS NOT DISTINCT FROM false
    AND t.destructive_hint IS NOT DISTINCT FROM false
  ;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'rollback gmail_update_label: expected 1 row, updated %', n; END IF;

  -- gmail_get_draft: the row goes
  DELETE FROM tools t USING mcp_servers s
  WHERE s.id = t.mcp_server_id AND s.slug = 'gws-mcp' AND t.name = 'gmail_get_draft'
    AND md5(t.description) = 'fb5e156af3711ce689fbba6391f6e026'
    AND md5(t.input_schema_json::text) = 'fbd0a30de0f8cb374b04417d0f1f6af2';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'rollback gmail_get_draft: expected 1 row, deleted %', n; END IF;

  SELECT count(*) INTO n FROM tools t JOIN mcp_servers s ON s.id = t.mcp_server_id WHERE s.slug = 'gws-mcp';
  IF n <> 88 THEN RAISE EXCEPTION 'rows for gws-mcp: expected 88, found %', n; END IF;
END
$registry_change$;
SELECT t.name, md5(t.description) AS description_md5, md5(t.input_schema_json::text) AS schema_md5, t.read_only_hint, t.destructive_hint, t.updated_at
FROM mcp_servers s JOIN tools t ON s.id = t.mcp_server_id
WHERE s.slug = 'gws-mcp' AND t.name IN ('calendar_delete_event', 'calendar_list_events', 'gmail_create_label', 'gmail_get_draft', 'gmail_list_drafts', 'gmail_mark_spam', 'gmail_unmark_spam', 'gmail_update_label');
COMMIT;
