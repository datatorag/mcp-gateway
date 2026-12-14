-- ROLLBACK of the registry change for gws-mcp. PROPOSAL: NOT RUN.
-- Returns the rows to what gateway 4f515b804b4d4e976379181b5919a3fa127de9de served, from what b4d202cbdb63417eeea2927af7c70365d8502244 served.
-- 4 row(s) change, 0 added, 0 removed.
-- Rows for gws-mcp: 88 before, 88 after.
--   restores docs_get: description, input_schema_json
--   restores drive_read_file: description
--   restores drive_search: description
--   restores slides_get: description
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
  -- docs_get
  UPDATE tools t SET description = 'Get the content of a Google Doc. Three modes: "text" (default) returns plain text — use for reading/summarizing. "index" returns text with startIndex/endIndex — use before positional edits (insertText at index, deleteContentRange). "full" returns the raw API response — use only for debugging or style operations. To read part of a long document, pass start_index/end_index — the SAME character indices that mode "index" reports and docs_batch_update consumes. A ranged response also reports totalEndIndex, clipped, and nextStartIndex (when more content follows), so a caller can page instead of guessing whether it saw everything. Without a range, behaviour is unchanged and the whole document is returned.', input_schema_json = '{"type":"object","properties":{"document_id":{"type":"string","description":"The Google Docs document ID (from the URL)"},"mode":{"type":"string","enum":["text","index","full"],"description":"\"text\" (default): plain text. \"index\": text with character positions for edits. \"full\": raw API response."},"start_index":{"type":"number","description":"Return content from this character index (inclusive), in the same index space mode \"index\" reports and docs_batch_update consumes — a document body starts at index 1. Omit to read from the start. Not valid with mode \"full\"."},"end_index":{"type":"number","description":"Return content up to this character index (exclusive), same index space as start_index. Omit to read to the end."}},"required":["document_id"]}'::jsonb, read_only_hint = true, destructive_hint = false, updated_at = now()
  FROM mcp_servers s
  WHERE s.id = t.mcp_server_id AND s.slug = 'gws-mcp' AND t.name = 'docs_get'
    AND md5(t.description) = '08e95c12baaa21f32b034aa816109f4b'
    AND md5(t.input_schema_json::text) = 'f03ba36239d012aeb74d3d55f206420e'
    AND t.read_only_hint IS NOT DISTINCT FROM true
    AND t.destructive_hint IS NOT DISTINCT FROM false
  ;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'rollback docs_get: expected 1 row, updated %', n; END IF;

  -- drive_read_file
  UPDATE tools t SET description = 'Read the text content of any file in Google Drive by file ID. Supports Google Docs, Sheets, Slides, Office formats (.docx/.xlsx/.pptx — auto-converted), and plain text files. Returns extracted text directly — no local filesystem needed.', input_schema_json = '{"type":"object","properties":{"file_id":{"type":"string","description":"The Google Drive file ID to read"}},"required":["file_id"]}'::jsonb, read_only_hint = true, destructive_hint = false, updated_at = now()
  FROM mcp_servers s
  WHERE s.id = t.mcp_server_id AND s.slug = 'gws-mcp' AND t.name = 'drive_read_file'
    AND md5(t.description) = 'b3a2da1dc41b36d1408ff2ff77f6773c'
    AND md5(t.input_schema_json::text) = 'b7e45673ccda2dead20995acd57a6c1e'
    AND t.read_only_hint IS NOT DISTINCT FROM true
    AND t.destructive_hint IS NOT DISTINCT FROM false
  ;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'rollback drive_read_file: expected 1 row, updated %', n; END IF;

  -- drive_search
  UPDATE tools t SET description = 'Search for files in Google Drive. Returns file names, IDs, types, and modification dates.', input_schema_json = '{"type":"object","properties":{"query":{"type":"string","description":"Search query (Drive query syntax, e.g., \"name contains ''report''\" or \"mimeType=''application/vnd.google-apps.spreadsheet''\")"},"page_size":{"type":"number","description":"Maximum number of results to return (default: 20)"}},"required":["query"]}'::jsonb, read_only_hint = true, destructive_hint = false, updated_at = now()
  FROM mcp_servers s
  WHERE s.id = t.mcp_server_id AND s.slug = 'gws-mcp' AND t.name = 'drive_search'
    AND md5(t.description) = '1b521b56525d1948032083528fa9bb34'
    AND md5(t.input_schema_json::text) = '5df398f8fc46b8f3c35b406f05329f85'
    AND t.read_only_hint IS NOT DISTINCT FROM true
    AND t.destructive_hint IS NOT DISTINCT FROM false
  ;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'rollback drive_search: expected 1 row, updated %', n; END IF;

  -- slides_get
  UPDATE tools t SET description = 'Get the content of a Google Slides presentation. Returns slide objectIds, placeholder types (TITLE/BODY/SUBTITLE), and text content — stripped of layout/styling data to fit context windows. Use the returned objectIds with slides_batch_update for edits.', input_schema_json = '{"type":"object","properties":{"presentation_id":{"type":"string","description":"The Google Slides presentation ID (from the URL)"}},"required":["presentation_id"]}'::jsonb, read_only_hint = true, destructive_hint = false, updated_at = now()
  FROM mcp_servers s
  WHERE s.id = t.mcp_server_id AND s.slug = 'gws-mcp' AND t.name = 'slides_get'
    AND md5(t.description) = '79cb4febc29dffbf7927074d9ad51b88'
    AND md5(t.input_schema_json::text) = '1ffc40b4ddb8dc7a3d7699bb8e5a8c18'
    AND t.read_only_hint IS NOT DISTINCT FROM true
    AND t.destructive_hint IS NOT DISTINCT FROM false
  ;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'rollback slides_get: expected 1 row, updated %', n; END IF;

  SELECT count(*) INTO n FROM tools t JOIN mcp_servers s ON s.id = t.mcp_server_id WHERE s.slug = 'gws-mcp';
  IF n <> 88 THEN RAISE EXCEPTION 'rows for gws-mcp: expected 88, found %', n; END IF;
END
$registry_change$;
SELECT t.name, md5(t.description) AS description_md5, md5(t.input_schema_json::text) AS schema_md5, t.read_only_hint, t.destructive_hint, t.updated_at
FROM mcp_servers s JOIN tools t ON s.id = t.mcp_server_id
WHERE s.slug = 'gws-mcp' AND t.name IN ('docs_get', 'drive_read_file', 'drive_search', 'slides_get');
COMMIT;
