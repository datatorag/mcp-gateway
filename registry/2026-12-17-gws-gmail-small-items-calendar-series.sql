-- Registry change for gws-mcp. PROPOSAL: NOT RUN.
-- Generated from the tool files CI kept for gateway 6623104193a7c3f50bdc133c790e15c639560164 (what is running) and 7520ef7ad016d88fa3f9848ac979fe26dba33822.
-- 7 row(s) change, 1 added, 0 removed.
-- Rows for gws-mcp: 88 before, 89 after.
--   changes calendar_delete_event: description, input_schema_json
--   changes calendar_list_events: description, input_schema_json
--   changes gmail_create_label: description, input_schema_json
--   changes gmail_list_drafts: description, input_schema_json
--   changes gmail_mark_spam: description, input_schema_json
--   changes gmail_unmark_spam: description, input_schema_json
--   changes gmail_update_label: description, input_schema_json
--   adds gmail_get_draft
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
  UPDATE tools t SET description = 'Delete a calendar event by its event ID. For a repeating event, a series ID deletes every occurrence and one occurrence''s ID deletes that occurrence only. With this_and_following, one occurrence''s ID deletes that occurrence and every later one: the series'' repeat rule is ended one second before it, other rule parts kept, and earlier occurrences stay. Returns a confirmation, and with this_and_following the series ID, the original start of the earliest deleted occurrence, and the series'' repeat rule as Google stored it.', input_schema_json = '{"type":"object","properties":{"event_id":{"type":"string","description":"The calendar event ID to delete"},"this_and_following":{"type":"boolean","description":"true deletes this occurrence and every later one of its series (default: false). Takes one occurrence''s ID. Refused for a series ID, an event that does not repeat, an occurrence that is not confirmed, a series that already ends before the occurrence, an occurrence with no confirmed one before it, a series whose rule cannot be ended safely (several RRULE lines, or an RDATE on or after the occurrence), and a series changed since it was read; each refusal changes nothing."},"calendar_id":{"type":"string","description":"Calendar ID (default: \"primary\")"},"send_updates":{"type":"string","enum":["all","externalOnly","none"],"description":"Who to send cancellation notifications to (default: \"all\")"}},"required":["event_id"]}'::jsonb, read_only_hint = false, destructive_hint = true, updated_at = now()
  FROM mcp_servers s
  WHERE s.id = t.mcp_server_id AND s.slug = 'gws-mcp' AND t.name = 'calendar_delete_event'
    AND md5(t.description) = '4eccdf6e7344acea61700b1fc15d879c'
    AND md5(t.input_schema_json::text) = 'ad5d5cdefde4f8628c51c83c7c900d68'
    AND t.read_only_hint IS NOT DISTINCT FROM false
    AND t.destructive_hint IS NOT DISTINCT FROM true
  ;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'forward calendar_delete_event: expected 1 row, updated %', n; END IF;

  -- calendar_list_events
  UPDATE tools t SET description = 'List upcoming events from a Google Calendar. By default returns a compact view per event: id, title, start/end, location, plain-text description (HTML stripped, truncated), organizer email, attendee count plus the account''s own response status, the full attendee roster when the meeting has 10 or fewer people, a recurring flag with the series ID (recurring_event_id) on each occurrence of a repeating event, attachments, and the video join link (Meet or conference-data providers like Zoom). Only large-meeting rosters, reminders, and raw HTML are dropped; full returns the raw Calendar API payload, or calendar_get_event for one event''s complete detail.', input_schema_json = '{"type":"object","properties":{"calendar_id":{"type":"string","description":"Calendar ID (default: \"primary\" for the user''s main calendar)"},"time_min":{"type":"string","description":"Start of time range (ISO 8601, e.g., \"2024-06-01T00:00:00Z\"). Defaults to now."},"time_max":{"type":"string","description":"End of time range (ISO 8601, e.g., \"2024-06-30T23:59:59Z\"). Defaults to 7 days from now."},"max_results":{"type":"number","description":"Maximum number of events to return (default: 20)"},"query":{"type":"string","description":"Free text matched against titles, descriptions, locations, and guests. A text match, not a search by meaning."},"page_token":{"type":"string","description":"The nextPageToken from an earlier call with the same calendar, time range and query, to read the page of events after it."},"updated_min":{"type":"string","description":"Only events changed at or after this time (RFC 3339, e.g. \"2024-06-01T00:00:00Z\"), for reading what changed since an earlier call. The time range still applies. Google refuses a time too far in the past (410 updatedMinTooLongAgo), and then a full read is the way back. Optional."},"show_deleted":{"type":"boolean","description":"When true, cancelled and deleted events are included, each with status \"cancelled\". Defaults to false."},"order_by":{"type":"string","enum":["startTime","startTimeDesc","updated"],"description":"\"startTime\" (default) orders events by when they start, earliest to latest; \"startTimeDesc\" from latest to earliest; \"updated\" orders them by when they were last changed. startTimeDesc reads the whole time range, up to 2,500 events, so it takes no page_token and its answer has no nextPageToken; a range holding more is refused rather than answered in part."},"full":{"type":"boolean","description":"Returns the raw Calendar API response in place of the compact view: full attendee rosters, reminders, conferenceData, htmlLink, and original (often HTML) descriptions. On busy calendars this can be very large, and the default compact view is smaller."},"time_zone":{"type":"string","description":"The IANA time zone answers are written in, such as \"Asia/Tokyo\": each time carries that zone''s offset, and all-day events keep their dates. Sent as Google''s timeZone. The answer''s timeZone stays the calendar''s own. Default: the calendar''s time zone."},"max_description_chars":{"type":"number","description":"In the compact view, truncate each event''s plain-text description to this many characters (default: 500; adds a truncation marker). Set to 0 to omit descriptions entirely. Ignored when full is true."}},"required":[]}'::jsonb, read_only_hint = true, destructive_hint = false, updated_at = now()
  FROM mcp_servers s
  WHERE s.id = t.mcp_server_id AND s.slug = 'gws-mcp' AND t.name = 'calendar_list_events'
    AND md5(t.description) = '5fb84271a2292aafc7bd185b826e118c'
    AND md5(t.input_schema_json::text) = 'a440b5cf1cd2ee88d3c909fc7c822d2e'
    AND t.read_only_hint IS NOT DISTINCT FROM true
    AND t.destructive_hint IS NOT DISTINCT FROM false
  ;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'forward calendar_list_events: expected 1 row, updated %', n; END IF;

  -- gmail_create_label
  UPDATE tools t SET description = 'Creates a Gmail label, or finds it when a label with that name already exists. Nested labels use ''/'' in the name (as ''Alerts/Invoices''). Returns the label including its ID, which gmail_label_message takes. A label that already exists is returned as found, with existed: true, so a call made once per run needs no listing of labels beforehand. background_color and text_color set the label''s color, as a pair. Each is one of Gmail''s fixed palette of 113 hex colors, such as #4a86e8 or #ffffff, and Gmail takes no other value: one outside the palette, or one of the pair without the other, is refused before any request, with the palette listed. label_list_visibility and message_list_visibility set where it shows in Gmail. When any of the four is given, the answer carries settings_applied: true for a label this call created, and settings_applied: false for a label that already existed, which is returned unchanged with none of them applied.', input_schema_json = '{"type":"object","properties":{"name":{"type":"string","description":"The label name to create"},"background_color":{"type":"string","description":"The label''s background color, a hex value from Gmail''s label palette such as #4a86e8. Given with text_color."},"text_color":{"type":"string","description":"The color of the label''s text, a hex value from Gmail''s label palette such as #ffffff. Given with background_color."},"label_list_visibility":{"type":"string","enum":["labelShow","labelShowIfUnread","labelHide"],"description":"Whether the label shows in Gmail''s label list: labelShow, labelShowIfUnread, or labelHide. Gmail''s default is labelShow."},"message_list_visibility":{"type":"string","enum":["show","hide"],"description":"Whether the label shows on messages in Gmail''s message list: show or hide. Gmail''s default is show."}},"required":["name"]}'::jsonb, read_only_hint = false, destructive_hint = false, updated_at = now()
  FROM mcp_servers s
  WHERE s.id = t.mcp_server_id AND s.slug = 'gws-mcp' AND t.name = 'gmail_create_label'
    AND md5(t.description) = '28788825b57a4b536f3da446a3138b16'
    AND md5(t.input_schema_json::text) = '25b6e4e46f7cd7a8f7b04e1508e5bccd'
    AND t.read_only_hint IS NOT DISTINCT FROM false
    AND t.destructive_hint IS NOT DISTINCT FROM false
  ;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'forward gmail_create_label: expected 1 row, updated %', n; END IF;

  -- gmail_list_drafts
  UPDATE tools t SET description = 'Lists the drafts in a Gmail mailbox. Returns one entry per draft with its draft ID, the ID of the message it holds and that message''s thread ID, plus a count and a page token when more drafts remain. With view full, each entry also carries the draft''s to, its subject, and Gmail''s snippet of its body. The draft ID is what gmail_get_draft, gmail_update_draft, gmail_send_draft and gmail_delete_draft take; the message ID is what gmail_read takes to show the draft''s content. A mailbox with no drafts answers with a count of 0 and an empty list.', input_schema_json = '{"type":"object","properties":{"max_results":{"type":"number","description":"The most drafts to return in one page (default: 20, at most 500)."},"query":{"type":"string","description":"Narrows the list to drafts matching a Gmail search query, in the same syntax as gmail_search (for example \"subject:invoice\" or \"to:someone@example.com\")."},"page_token":{"type":"string","description":"The nextPageToken from an earlier call, to read the page after it."},"view":{"type":"string","enum":["ids","full"],"description":"ids (the default): each draft''s draft ID, message ID, and thread ID, from the list call alone. full: each draft also carries to, subject, and snippet (to and subject null when the draft has none), read with one Gmail call per draft, ten at a time; a draft that could not be read keeps its IDs alone and is named in not_read."}},"required":[]}'::jsonb, read_only_hint = true, destructive_hint = false, updated_at = now()
  FROM mcp_servers s
  WHERE s.id = t.mcp_server_id AND s.slug = 'gws-mcp' AND t.name = 'gmail_list_drafts'
    AND md5(t.description) = 'f88ae3dfe371ab2fe5c11114bdeb8269'
    AND md5(t.input_schema_json::text) = '743dcb50c658636da46fdd91a9c5bcf7'
    AND t.read_only_hint IS NOT DISTINCT FROM true
    AND t.destructive_hint IS NOT DISTINCT FROM false
  ;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'forward gmail_list_drafts: expected 1 row, updated %', n; END IF;

  -- gmail_mark_spam
  UPDATE tools t SET description = 'Reports one Gmail message, or a whole conversation, as spam. Takes the message ID, or the thread ID for every message in the thread, one of the two. The message gets Gmail''s SPAM label and leaves the inbox, as the Report spam button does, and Gmail deletes spam for good after 30 days; gmail_unmark_spam moves it back before then. With message_id, returns the message ID, whether it is now in spam, and the labels it carries afterwards, and acts on the one message named, not on the rest of its thread. With thread_id, returns the thread ID and, for each message in it, the message ID and whether it is now in spam.', input_schema_json = '{"type":"object","properties":{"message_id":{"type":"string","description":"The ID of the message to report as spam. Given in place of thread_id."},"thread_id":{"type":"string","description":"The ID of a thread to report as spam whole, every message in it, as gmail_search, gmail_list and gmail_read return it (threadId). Given in place of message_id."}},"required":[]}'::jsonb, read_only_hint = false, destructive_hint = true, updated_at = now()
  FROM mcp_servers s
  WHERE s.id = t.mcp_server_id AND s.slug = 'gws-mcp' AND t.name = 'gmail_mark_spam'
    AND md5(t.description) = '95ac4083b96b568b0dd1bb9e63d57d99'
    AND md5(t.input_schema_json::text) = '688dc10910428a819928a9a0f982da8d'
    AND t.read_only_hint IS NOT DISTINCT FROM false
    AND t.destructive_hint IS NOT DISTINCT FROM true
  ;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'forward gmail_mark_spam: expected 1 row, updated %', n; END IF;

  -- gmail_unmark_spam
  UPDATE tools t SET description = 'Moves one Gmail message, or a whole conversation, out of spam and back to the inbox, as the Not spam button does. Takes the message ID, or the thread ID for every message in the thread, one of the two. With message_id, returns the message ID, whether it is still in spam, and the labels it carries afterwards. With thread_id, returns the thread ID and, for each message in it, the message ID and whether it is still in spam.', input_schema_json = '{"type":"object","properties":{"message_id":{"type":"string","description":"The ID of the message to move out of spam. Given in place of thread_id."},"thread_id":{"type":"string","description":"The ID of a thread to move out of spam whole, every message in it. Given in place of message_id."}},"required":[]}'::jsonb, read_only_hint = false, destructive_hint = false, updated_at = now()
  FROM mcp_servers s
  WHERE s.id = t.mcp_server_id AND s.slug = 'gws-mcp' AND t.name = 'gmail_unmark_spam'
    AND md5(t.description) = '4d70d3a1d31d81944d548f856c17a754'
    AND md5(t.input_schema_json::text) = '8521957539965429dc79fcef4a2cb026'
    AND t.read_only_hint IS NOT DISTINCT FROM false
    AND t.destructive_hint IS NOT DISTINCT FROM false
  ;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'forward gmail_unmark_spam: expected 1 row, updated %', n; END IF;

  -- gmail_update_label
  UPDATE tools t SET description = 'Renames an existing Gmail label, or changes its visibility or its color. Takes the label ID (from gmail_list_labels), not the label name. Renaming a label keeps it on every message already labelled with it. background_color and text_color change the label''s color, as a pair. Each is one of Gmail''s fixed palette of 113 hex colors, such as #4a86e8 or #ffffff, and Gmail takes no other value: one outside the palette, or one of the pair without the other, is refused before any request, with the palette listed. Gmail colors user labels only, and refuses a color on a system label such as INBOX.', input_schema_json = '{"type":"object","properties":{"label_id":{"type":"string","description":"The label ID to update (from gmail_list_labels)"},"name":{"type":"string","description":"New label name. Nested labels use ''/'' (e.g. ''Alerts/Invoices'')"},"label_list_visibility":{"type":"string","description":"Whether the label shows in the label list: labelShow, labelShowIfUnread, or labelHide"},"message_list_visibility":{"type":"string","description":"Whether the label shows on messages in the message list: show or hide"},"background_color":{"type":"string","description":"The label''s background color, a hex value from Gmail''s label palette such as #4a86e8. Given with text_color."},"text_color":{"type":"string","description":"The color of the label''s text, a hex value from Gmail''s label palette such as #ffffff. Given with background_color."}},"required":["label_id"]}'::jsonb, read_only_hint = false, destructive_hint = false, updated_at = now()
  FROM mcp_servers s
  WHERE s.id = t.mcp_server_id AND s.slug = 'gws-mcp' AND t.name = 'gmail_update_label'
    AND md5(t.description) = '3d02f7635017bfd307dc9fc87a60273a'
    AND md5(t.input_schema_json::text) = '29344a85472426be8f496584ef89d337'
    AND t.read_only_hint IS NOT DISTINCT FROM false
    AND t.destructive_hint IS NOT DISTINCT FROM false
  ;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'forward gmail_update_label: expected 1 row, updated %', n; END IF;

  -- gmail_get_draft: a new row
  INSERT INTO tools (mcp_server_id, name, namespaced_name, description, input_schema_json, read_only_hint, destructive_hint)
  SELECT s.id, 'gmail_get_draft', 'gws-mcp__gmail_get_draft',
    'Reads one Gmail draft by its draft ID, the ID gmail_create_draft answers and gmail_list_drafts lists. Answers the draft ID, the ID of the message it holds and that message''s thread ID, the draft''s to, cc, bcc, and subject (null when the draft has none), its body, and each attached file with its part ID, filename, type, and size. format chooses the body''s view. text, the default, is the decoded text body: the text/plain part, or the text/html part turned into text. text_with_links is the HTML part turned into text keeping each web or mail link''s target after its text, as "text (url)"; a draft with no HTML part answers its plain text. html is the text body plus html_body, the decoded HTML part as written, and html_origin, a note saying so. metadata answers Gmail''s snippet in place of the body. The HTML part is cut at 512 KB, with a stated marker, before it is used. A draft that has been sent or deleted no longer exists and answers as not found. gmail_update_draft, gmail_send_draft, and gmail_delete_draft take the same draft ID.',
    '{"type":"object","properties":{"draft_id":{"type":"string","description":"The Gmail draft ID to read, as gmail_create_draft answers it (id) and gmail_list_drafts lists it (draft_id)."},"format":{"type":"string","enum":["text","text_with_links","html","metadata"],"description":"text (the default): the decoded text body. text_with_links: the HTML part turned into text keeping each link''s target as \"text (url)\". html: the text body plus html_body, the decoded HTML part, and html_origin. metadata: Gmail''s snippet in place of the body."}},"required":["draft_id"]}'::jsonb,
    true, false
  FROM mcp_servers s
  WHERE s.slug = 'gws-mcp'
    AND NOT EXISTS (SELECT 1 FROM tools t WHERE t.namespaced_name = 'gws-mcp__gmail_get_draft');
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'forward gmail_get_draft: expected 1 row, inserted %', n; END IF;

  SELECT count(*) INTO n FROM tools t JOIN mcp_servers s ON s.id = t.mcp_server_id WHERE s.slug = 'gws-mcp';
  IF n <> 89 THEN RAISE EXCEPTION 'rows for gws-mcp: expected 89, found %', n; END IF;
END
$registry_change$;
SELECT t.name, md5(t.description) AS description_md5, md5(t.input_schema_json::text) AS schema_md5, t.read_only_hint, t.destructive_hint, t.updated_at
FROM mcp_servers s JOIN tools t ON s.id = t.mcp_server_id
WHERE s.slug = 'gws-mcp' AND t.name IN ('calendar_delete_event', 'calendar_list_events', 'gmail_create_label', 'gmail_get_draft', 'gmail_list_drafts', 'gmail_mark_spam', 'gmail_unmark_spam', 'gmail_update_label');
COMMIT;
