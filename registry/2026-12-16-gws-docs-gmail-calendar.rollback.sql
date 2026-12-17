-- ROLLBACK of the registry change for gws-mcp. PROPOSAL: NOT RUN.
-- Returns the rows to what gateway baf5e4e0eb59c3bc1c20749f18aee60f68ee91f8 served, from what 5255dcacb86ed0aad84bfaa15849031b3216344f served.
-- 10 row(s) change, 0 added, 0 removed.
-- Rows for gws-mcp: 88 before, 88 after.
--   restores calendar_create_event: description, input_schema_json
--   restores calendar_list_events: description, input_schema_json
--   restores calendar_suggest_time: description, input_schema_json
--   restores calendar_update_event: description, input_schema_json
--   restores docs_get: description, input_schema_json
--   restores drive_read_file: description, input_schema_json
--   restores gmail_list: description, input_schema_json
--   restores gmail_read: description, input_schema_json
--   restores gmail_read_thread: description, input_schema_json
--   restores gmail_search: description, input_schema_json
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
  -- calendar_create_event
  UPDATE tools t SET description = 'Create a new calendar event. Supports setting title, time, attendees, description, location, and Google Meet links.', input_schema_json = '{"type":"object","properties":{"summary":{"type":"string","description":"Event title"},"start":{"type":"string","description":"Start time in ISO 8601 format (e.g., \"2024-06-15T14:00:00-07:00\")"},"end":{"type":"string","description":"End time in ISO 8601 format (e.g., \"2024-06-15T15:00:00-07:00\")"},"attendees":{"type":"string","description":"Comma-separated email addresses of attendees"},"description":{"type":"string","description":"Event description or agenda"},"location":{"type":"string","description":"Event location (physical address or room name)"},"add_meet":{"type":"boolean","description":"Attach a Google Meet video conference link to the event (default: false)"},"calendar_id":{"type":"string","description":"Calendar ID (default: \"primary\")"},"send_updates":{"type":"string","enum":["all","externalOnly","none"],"description":"Who to send invite notifications to (default: \"all\")"}},"required":["summary","start","end"]}'::jsonb, read_only_hint = false, destructive_hint = false, updated_at = now()
  FROM mcp_servers s
  WHERE s.id = t.mcp_server_id AND s.slug = 'gws-mcp' AND t.name = 'calendar_create_event'
    AND md5(t.description) = '4cc30219b78960b902ccb4506aae744f'
    AND md5(t.input_schema_json::text) = '84b12ed8ee7e20541e5a63a7ca009272'
    AND t.read_only_hint IS NOT DISTINCT FROM false
    AND t.destructive_hint IS NOT DISTINCT FROM false
  ;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'rollback calendar_create_event: expected 1 row, updated %', n; END IF;

  -- calendar_list_events
  UPDATE tools t SET description = 'List upcoming events from a Google Calendar. By default returns a compact view per event: id, title, start/end, location, plain-text description (HTML stripped, truncated), organizer email, attendee count plus your own response status, the full attendee roster when the meeting has 10 or fewer people, a recurring flag, attachments, and the video join link (Meet or conference-data providers like Zoom). Only large-meeting rosters, reminders, and raw HTML are dropped — use full for the raw Calendar API payload, or calendar_get_event for one event''s complete detail.', input_schema_json = '{"type":"object","properties":{"calendar_id":{"type":"string","description":"Calendar ID (default: \"primary\" for the user''s main calendar)"},"time_min":{"type":"string","description":"Start of time range (ISO 8601, e.g., \"2024-06-01T00:00:00Z\"). Defaults to now."},"time_max":{"type":"string","description":"End of time range (ISO 8601, e.g., \"2024-06-30T23:59:59Z\"). Defaults to 7 days from now."},"max_results":{"type":"number","description":"Maximum number of events to return (default: 20)"},"query":{"type":"string","description":"Free-text search query to filter events"},"page_token":{"type":"string","description":"The nextPageToken from an earlier call with the same calendar, time range and query, to read the page of events after it."},"updated_min":{"type":"string","description":"Only events changed at or after this time (RFC 3339, e.g. \"2024-06-01T00:00:00Z\"), for reading what changed since an earlier call. The time range still applies. Google refuses a time too far in the past (410 updatedMinTooLongAgo), and then a full read is the way back. Optional."},"show_deleted":{"type":"boolean","description":"When true, cancelled and deleted events are included, each with status \"cancelled\". Defaults to false."},"order_by":{"type":"string","enum":["startTime","updated"],"description":"\"startTime\" (default) orders events by when they start; \"updated\" orders them by when they were last changed."},"full":{"type":"boolean","description":"Return the raw Calendar API response instead of the compact view: full attendee rosters, reminders, conferenceData, htmlLink, and original (often HTML) descriptions. On busy calendars this can be very large — prefer the default compact view for triage and agenda use."},"max_description_chars":{"type":"number","description":"In the compact view, truncate each event''s plain-text description to this many characters (default: 500; adds a truncation marker). Set to 0 to omit descriptions entirely. Ignored when full is true."}},"required":[]}'::jsonb, read_only_hint = true, destructive_hint = false, updated_at = now()
  FROM mcp_servers s
  WHERE s.id = t.mcp_server_id AND s.slug = 'gws-mcp' AND t.name = 'calendar_list_events'
    AND md5(t.description) = '5fb84271a2292aafc7bd185b826e118c'
    AND md5(t.input_schema_json::text) = 'a440b5cf1cd2ee88d3c909fc7c822d2e'
    AND t.read_only_hint IS NOT DISTINCT FROM true
    AND t.destructive_hint IS NOT DISTINCT FROM false
  ;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'rollback calendar_list_events: expected 1 row, updated %', n; END IF;

  -- calendar_suggest_time
  UPDATE tools t SET description = 'Suggests meeting times when everyone named is free. Takes the attendees'' addresses, a duration and a time range, and reads their free/busy along with the connected account''s own. Returns candidate start and end times inside working hours, in order of time, each as an ISO time and as a local time in the time zone used. Working hours default to 9 to 17 in the account''s primary calendar time zone, and weekends are skipped unless include_weekends is true. Starts fall on the quarter hour. An attendee whose free/busy cannot be read (another organization that does not share it, or a misspelled address) is listed under could_not_check, and the suggestions then leave that person out. The range can span at most 31 days. Nothing is booked; calendar_create_event books a chosen slot.', input_schema_json = '{"type":"object","properties":{"attendees":{"type":"string","description":"Comma-separated email addresses of the people to find a time for."},"duration_minutes":{"type":"number","description":"How long the meeting is, in minutes (5 to 480)."},"time_min":{"type":"string","description":"Start of the range to search (ISO 8601)."},"time_max":{"type":"string","description":"End of the range to search (ISO 8601), at most 31 days after time_min."},"time_zone":{"type":"string","description":"The IANA time zone working hours are read in, such as \"Europe/London\" (default: the primary calendar''s time zone)."},"working_hours_start":{"type":"number","description":"The hour the working day starts, 0 to 23 (default: 9)."},"working_hours_end":{"type":"number","description":"The hour the working day ends, 1 to 24 (default: 17)."},"include_weekends":{"type":"boolean","description":"Whether Saturdays and Sundays can be suggested (default: false)."},"include_self":{"type":"boolean","description":"Whether the connected account''s own calendar counts as busy time (default: true)."},"max_suggestions":{"type":"number","description":"The most slots to return (default: 5, at most 20)."}},"required":["attendees","duration_minutes","time_min","time_max"]}'::jsonb, read_only_hint = true, destructive_hint = false, updated_at = now()
  FROM mcp_servers s
  WHERE s.id = t.mcp_server_id AND s.slug = 'gws-mcp' AND t.name = 'calendar_suggest_time'
    AND md5(t.description) = '3d6286c6d951e91f01f1f707957169b2'
    AND md5(t.input_schema_json::text) = 'e376cf85f6597f86a514855a41b95ceb'
    AND t.read_only_hint IS NOT DISTINCT FROM true
    AND t.destructive_hint IS NOT DISTINCT FROM false
  ;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'rollback calendar_suggest_time: expected 1 row, updated %', n; END IF;

  -- calendar_update_event
  UPDATE tools t SET description = 'Update an existing calendar event. Only provided fields are changed.', input_schema_json = '{"type":"object","properties":{"event_id":{"type":"string","description":"The calendar event ID to update"},"summary":{"type":"string","description":"New event title"},"start":{"type":"string","description":"New start time (ISO 8601)"},"end":{"type":"string","description":"New end time (ISO 8601)"},"attendees":{"type":"string","description":"Comma-separated email addresses (replaces existing attendees)"},"description":{"type":"string","description":"New event description"},"location":{"type":"string","description":"New event location"},"calendar_id":{"type":"string","description":"Calendar ID (default: \"primary\")"},"send_updates":{"type":"string","enum":["all","externalOnly","none"],"description":"Who to send update notifications to (default: \"all\")"}},"required":["event_id"]}'::jsonb, read_only_hint = false, destructive_hint = true, updated_at = now()
  FROM mcp_servers s
  WHERE s.id = t.mcp_server_id AND s.slug = 'gws-mcp' AND t.name = 'calendar_update_event'
    AND md5(t.description) = '84670759048bfc448e8ee2e7b0aa310d'
    AND md5(t.input_schema_json::text) = '2c176803f46abb9d04751c430fb07bab'
    AND t.read_only_hint IS NOT DISTINCT FROM false
    AND t.destructive_hint IS NOT DISTINCT FROM true
  ;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'rollback calendar_update_event: expected 1 row, updated %', n; END IF;

  -- docs_get
  UPDATE tools t SET description = 'Reads a Google Doc in one of three modes. "text" (the default) returns the plain text of the top tab''s paragraphs. Its tables, tables of contents, link targets (the link text is returned), headers, footers, footnotes, and other tabs are not returned; a coverage block counts each of them, names the other tabs, says whether the answer was cut at the size limit, and has complete, which is true when nothing was left out. "index" returns the same paragraphs as runs with startIndex and endIndex, the positions docs_batch_update takes. "full" returns the API''s whole response for the top tab, styles included. Index and full modes carry no coverage block. start_index and end_index read part of a long document, in the character positions mode "index" reports; a ranged answer also reports totalEndIndex, clipped, and nextStartIndex when more content follows. Without a range the whole top tab is read.', input_schema_json = '{"type":"object","properties":{"document_id":{"type":"string","description":"The Google Docs document ID (from the URL)"},"mode":{"type":"string","enum":["text","index","full"],"description":"\"text\" (default): plain text. \"index\": text with character positions for edits. \"full\": raw API response."},"start_index":{"type":"number","description":"Returns content from this character position (inclusive), in the position space mode \"index\" reports and docs_batch_update takes; a document body starts at index 1. Without it the read starts at the beginning. Not valid with mode \"full\"."},"end_index":{"type":"number","description":"Return content up to this character index (exclusive), same index space as start_index. Omit to read to the end."}},"required":["document_id"]}'::jsonb, read_only_hint = true, destructive_hint = false, updated_at = now()
  FROM mcp_servers s
  WHERE s.id = t.mcp_server_id AND s.slug = 'gws-mcp' AND t.name = 'docs_get'
    AND md5(t.description) = '7594d063387f9d0c2b34b80f960a712f'
    AND md5(t.input_schema_json::text) = '39ff839b71d31c91cc6cf5daa581f58c'
    AND t.read_only_hint IS NOT DISTINCT FROM true
    AND t.destructive_hint IS NOT DISTINCT FROM false
  ;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'rollback docs_get: expected 1 row, updated %', n; END IF;

  -- drive_read_file
  UPDATE tools t SET description = 'Reads the text of one Google Drive file by its file ID. It reads Google Docs, Sheets, and Slides, the Office files it converts to them for the read (.docx, .xlsx, .pptx, .doc, .xls, .ppt), plain text, and CSV. A Doc or Word file returns the top tab''s paragraphs as text; its tables, link targets, headers, footers, footnotes, and other tabs are not returned. A Sheet or Excel file returns the cell values of the leftmost visible tab in A1:Z1000; other tabs, and columns and rows past that range, are not returned. A Slides or PowerPoint file returns each slide''s text; tables, groups, images, charts, and speaker notes are not returned. The answer carries a coverage block that says what this read left out: the tabs not returned (hidden ones marked), the tab''s grid size against the range read, counts of what was skipped, whether the answer was cut at the size limit, and complete, which is true when nothing was left out. A PDF, markdown or other text type it does not read, a saved email, an image, or an Office file whose conversion failed is answered as an error that names the type; file_download_link with a drive_file reference gives a link that downloads such a file as stored.', input_schema_json = '{"type":"object","properties":{"file_id":{"type":"string","description":"The Google Drive file ID to read"}},"required":["file_id"]}'::jsonb, read_only_hint = true, destructive_hint = false, updated_at = now()
  FROM mcp_servers s
  WHERE s.id = t.mcp_server_id AND s.slug = 'gws-mcp' AND t.name = 'drive_read_file'
    AND md5(t.description) = '71bdd8720217841dd39f3d6dc87c0c72'
    AND md5(t.input_schema_json::text) = '808b59d75c12d38c7b278a3e624b4e71'
    AND t.read_only_hint IS NOT DISTINCT FROM true
    AND t.destructive_hint IS NOT DISTINCT FROM false
  ;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'rollback drive_read_file: expected 1 row, updated %', n; END IF;

  -- gmail_list
  UPDATE tools t SET description = 'List recent emails from the inbox. Optionally filter by label. Returns message IDs with flattened from/to/subject/date fields plus snippet and labels. Each result''s threadId opens its whole conversation in gmail_read_thread.', input_schema_json = '{"type":"object","properties":{"label":{"type":"string","description":"Label to filter by (e.g., \"INBOX\", \"SENT\", \"STARRED\", \"IMPORTANT\", or custom label). Defaults to INBOX."},"max_results":{"type":"number","description":"Maximum number of messages to return (default: 10)"}},"required":[]}'::jsonb, read_only_hint = true, destructive_hint = false, updated_at = now()
  FROM mcp_servers s
  WHERE s.id = t.mcp_server_id AND s.slug = 'gws-mcp' AND t.name = 'gmail_list'
    AND md5(t.description) = 'c2077e4c3f744412b7705a63426eed68'
    AND md5(t.input_schema_json::text) = 'e7e45eb25ca189b4ffb5b6c330e4fd8d'
    AND t.read_only_hint IS NOT DISTINCT FROM true
    AND t.destructive_hint IS NOT DISTINCT FROM false
  ;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'rollback gmail_list: expected 1 row, updated %', n; END IF;

  -- gmail_read
  UPDATE tools t SET description = 'Read a specific email message by its ID. By default returns the full message including headers, body, and metadata. Use text_only for a compact view (flattened headers, decoded text body, attachment metadata) that avoids large MIME/base64 payloads. Each attachment is listed with its part ID; gmail_get_attachment takes the message ID and that part ID and returns the attachment''s text, or describes a file that is not text. The message''s threadId opens the whole conversation in gmail_read_thread.', input_schema_json = '{"type":"object","properties":{"message_id":{"type":"string","description":"The Gmail message ID to read"},"text_only":{"type":"boolean","description":"Return a compact view instead of the raw MIME payload: flattened from/to/cc/subject/date headers, the decoded text/plain body (falls back to tag-stripped text/html), and attachment metadata (partId, filename, mimeType, attachmentId). Recommended for triage: it avoids base64 attachment data overflowing the response."},"max_body_chars":{"type":"number","description":"Truncate the returned body text to this many characters (adds a truncation marker). Implies text_only."}},"required":["message_id"]}'::jsonb, read_only_hint = true, destructive_hint = false, updated_at = now()
  FROM mcp_servers s
  WHERE s.id = t.mcp_server_id AND s.slug = 'gws-mcp' AND t.name = 'gmail_read'
    AND md5(t.description) = '754522d4f376c7b957af3acc81c09e01'
    AND md5(t.input_schema_json::text) = '63f1a84a4ed2972b528df78aa558e6bb'
    AND t.read_only_hint IS NOT DISTINCT FROM true
    AND t.destructive_hint IS NOT DISTINCT FROM false
  ;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'rollback gmail_read: expected 1 row, updated %', n; END IF;

  -- gmail_read_thread
  UPDATE tools t SET description = 'Reads a whole Gmail conversation by its thread ID, the threadId that gmail_search, gmail_list and gmail_read return. Answers every message of the thread in one call, in the order they were sent, oldest to newest, drafts and messages in Trash included and marked as such. With depth full, the default, each message carries its from, to, cc, subject and date, the decoded text body, and its attachments with the part IDs gmail_get_attachment takes. With depth headers, each message carries the same headers and Gmail''s snippet but no body, which keeps a long conversation small. The bodies of one answer are held to 200,000 characters together: when a thread is longer, the bodies of its oldest messages are left out, and left_out lists those message IDs, each readable in full by gmail_read.', input_schema_json = '{"type":"object","properties":{"thread_id":{"type":"string","description":"The Gmail thread ID, as threadId in a gmail_search, gmail_list or gmail_read answer"},"depth":{"type":"string","enum":["full","headers"],"description":"full (the default): headers, decoded text body and attachments for each message. headers: headers and Gmail''s snippet only, no body or attachments."},"max_body_chars":{"type":"number","description":"Cuts each message''s body to this many characters, with a truncation marker, before the 200,000 character total is applied. Applies to depth full."}},"required":["thread_id"]}'::jsonb, read_only_hint = true, destructive_hint = false, updated_at = now()
  FROM mcp_servers s
  WHERE s.id = t.mcp_server_id AND s.slug = 'gws-mcp' AND t.name = 'gmail_read_thread'
    AND md5(t.description) = 'de99d198bd8320b215118a43cbab0d65'
    AND md5(t.input_schema_json::text) = '90e0cf583d6c9fc64d805d0bea966b1e'
    AND t.read_only_hint IS NOT DISTINCT FROM true
    AND t.destructive_hint IS NOT DISTINCT FROM false
  ;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'rollback gmail_read_thread: expected 1 row, updated %', n; END IF;

  -- gmail_search
  UPDATE tools t SET description = 'Search Gmail messages using Gmail search syntax. Returns matching messages with flattened from/to/subject/date fields plus snippet and labels. Supports queries like "from:client@acme.com", "subject:proposal", "after:2024/01/01", "has:attachment", "label:important". A message''s attachments are listed by gmail_read and read by gmail_get_attachment. Each result''s threadId opens its whole conversation in gmail_read_thread.', input_schema_json = '{"type":"object","properties":{"query":{"type":"string","description":"Gmail search query (e.g., \"from:john@example.com subject:Q4 proposal\", \"is:unread after:2024/06/01\")"},"max_results":{"type":"number","description":"Maximum number of messages to return (default: 10)"}},"required":["query"]}'::jsonb, read_only_hint = true, destructive_hint = false, updated_at = now()
  FROM mcp_servers s
  WHERE s.id = t.mcp_server_id AND s.slug = 'gws-mcp' AND t.name = 'gmail_search'
    AND md5(t.description) = '7c4aa498d4459547d48f90c81fd3678f'
    AND md5(t.input_schema_json::text) = '957edc844e54e02c0ff8ad5bfb7ec5a9'
    AND t.read_only_hint IS NOT DISTINCT FROM true
    AND t.destructive_hint IS NOT DISTINCT FROM false
  ;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'rollback gmail_search: expected 1 row, updated %', n; END IF;

  SELECT count(*) INTO n FROM tools t JOIN mcp_servers s ON s.id = t.mcp_server_id WHERE s.slug = 'gws-mcp';
  IF n <> 88 THEN RAISE EXCEPTION 'rows for gws-mcp: expected 88, found %', n; END IF;
END
$registry_change$;
SELECT t.name, md5(t.description) AS description_md5, md5(t.input_schema_json::text) AS schema_md5, t.read_only_hint, t.destructive_hint, t.updated_at
FROM mcp_servers s JOIN tools t ON s.id = t.mcp_server_id
WHERE s.slug = 'gws-mcp' AND t.name IN ('calendar_create_event', 'calendar_list_events', 'calendar_suggest_time', 'calendar_update_event', 'docs_get', 'drive_read_file', 'gmail_list', 'gmail_read', 'gmail_read_thread', 'gmail_search');
COMMIT;
