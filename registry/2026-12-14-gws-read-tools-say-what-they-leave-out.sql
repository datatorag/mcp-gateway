-- Registry change for gws-mcp. PROPOSAL: NOT RUN.
-- Generated from the tool files CI kept for gateway 4f515b804b4d4e976379181b5919a3fa127de9de (what is running) and b4d202cbdb63417eeea2927af7c70365d8502244.
-- 4 row(s) change, 0 added, 0 removed.
-- Rows for gws-mcp: 88 before, 88 after.
--   changes docs_get: description, input_schema_json
--   changes drive_read_file: description
--   changes drive_search: description
--   changes slides_get: description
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
  UPDATE tools t SET description = 'Reads a Google Doc in one of three modes. "text" (the default) returns the plain text of the top tab''s paragraphs. Its tables, tables of contents, link targets (the link text is returned), headers, footers, footnotes, and other tabs are not returned; a coverage block counts each of them, names the other tabs, says whether the answer was cut at the size limit, and has complete, which is true when nothing was left out. "index" returns the same paragraphs as runs with startIndex and endIndex, the positions docs_batch_update takes. "full" returns the API''s whole response for the top tab, styles included. Index and full modes carry no coverage block. start_index and end_index read part of a long document, in the character positions mode "index" reports; a ranged answer also reports totalEndIndex, clipped, and nextStartIndex when more content follows. Without a range the whole top tab is read.', input_schema_json = '{"type":"object","properties":{"document_id":{"type":"string","description":"The Google Docs document ID (from the URL)"},"mode":{"type":"string","enum":["text","index","full"],"description":"\"text\" (default): plain text. \"index\": text with character positions for edits. \"full\": raw API response."},"start_index":{"type":"number","description":"Returns content from this character position (inclusive), in the position space mode \"index\" reports and docs_batch_update takes; a document body starts at index 1. Without it the read starts at the beginning. Not valid with mode \"full\"."},"end_index":{"type":"number","description":"Return content up to this character index (exclusive), same index space as start_index. Omit to read to the end."}},"required":["document_id"]}'::jsonb, read_only_hint = true, destructive_hint = false, updated_at = now()
  FROM mcp_servers s
  WHERE s.id = t.mcp_server_id AND s.slug = 'gws-mcp' AND t.name = 'docs_get'
    AND md5(t.description) = '2f368d4e8ae6a0e22abf562d9124b18b'
    AND md5(t.input_schema_json::text) = '4493e89db75db083288604b5498f54fc'
    AND t.read_only_hint IS NOT DISTINCT FROM true
    AND t.destructive_hint IS NOT DISTINCT FROM false
  ;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'forward docs_get: expected 1 row, updated %', n; END IF;

  -- drive_read_file
  UPDATE tools t SET description = 'Reads the text of one Google Drive file by its file ID. It reads Google Docs, Sheets, and Slides, the Office files it converts to them for the read (.docx, .xlsx, .pptx, .doc, .xls, .ppt), plain text, and CSV. A Doc or Word file returns the top tab''s paragraphs as text; its tables, link targets, headers, footers, footnotes, and other tabs are not returned. A Sheet or Excel file returns the cell values of the leftmost visible tab in A1:Z1000; other tabs, and columns and rows past that range, are not returned. A Slides or PowerPoint file returns each slide''s text; tables, groups, images, charts, and speaker notes are not returned. The answer carries a coverage block that says what this read left out: the tabs not returned (hidden ones marked), the tab''s grid size against the range read, counts of what was skipped, whether the answer was cut at the size limit, and complete, which is true when nothing was left out. A PDF, markdown or other text type it does not read, a saved email, an image, or an Office file whose conversion failed is answered as an error that names the type; file_download_link with a drive_file reference gives a link that downloads such a file as stored.', input_schema_json = '{"type":"object","properties":{"file_id":{"type":"string","description":"The Google Drive file ID to read"}},"required":["file_id"]}'::jsonb, read_only_hint = true, destructive_hint = false, updated_at = now()
  FROM mcp_servers s
  WHERE s.id = t.mcp_server_id AND s.slug = 'gws-mcp' AND t.name = 'drive_read_file'
    AND md5(t.description) = 'bdbd7a8d20a26b4d5d75981f73e54642'
    AND md5(t.input_schema_json::text) = 'b7e45673ccda2dead20995acd57a6c1e'
    AND t.read_only_hint IS NOT DISTINCT FROM true
    AND t.destructive_hint IS NOT DISTINCT FROM false
  ;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'forward drive_read_file: expected 1 row, updated %', n; END IF;

  -- drive_search
  UPDATE tools t SET description = 'Searches the files in one account''s Google Drive, shared drives it can reach included, with a Drive query. Returns up to page_size files (default 20, at most 1000), each with its id, name, mimeType, modifiedTime, size (stored files only), and webViewLink. truncated says whether Drive had more matches than were returned; when it did, more_results and results_note say so. The account argument decides which connected Google account''s Drive is searched, and the answer''s account field names it. With no account given, the default account is searched; when other Google accounts are connected, the answer says so in account_defaulted and account_note.', input_schema_json = '{"type":"object","properties":{"query":{"type":"string","description":"Search query (Drive query syntax, e.g., \"name contains ''report''\" or \"mimeType=''application/vnd.google-apps.spreadsheet''\")"},"page_size":{"type":"number","description":"Maximum number of results to return (default: 20)"}},"required":["query"]}'::jsonb, read_only_hint = true, destructive_hint = false, updated_at = now()
  FROM mcp_servers s
  WHERE s.id = t.mcp_server_id AND s.slug = 'gws-mcp' AND t.name = 'drive_search'
    AND md5(t.description) = '73e6f10f5570bec63caa42a5b14b5c4e'
    AND md5(t.input_schema_json::text) = '5df398f8fc46b8f3c35b406f05329f85'
    AND t.read_only_hint IS NOT DISTINCT FROM true
    AND t.destructive_hint IS NOT DISTINCT FROM false
  ;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'forward drive_search: expected 1 row, updated %', n; END IF;

  -- slides_get
  UPDATE tools t SET description = 'Reads a Google Slides presentation. Returns its ID and title and, per slide, the slide''s objectId, a placeholder_map from placeholder type (TITLE, BODY, SUBTITLE) to objectId, and each placeholder or text shape with its objectId, placeholder type, and text, without layout or styling. These are the objectIds slides_batch_update takes. A slide''s tables, groups of elements, images, linked Sheets charts, and speaker notes are not returned; a coverage block counts each of them (notes as the number of slides whose notes hold text), says whether the answer was cut at the size limit, and has complete, which is true when nothing was left out.', input_schema_json = '{"type":"object","properties":{"presentation_id":{"type":"string","description":"The Google Slides presentation ID (from the URL)"}},"required":["presentation_id"]}'::jsonb, read_only_hint = true, destructive_hint = false, updated_at = now()
  FROM mcp_servers s
  WHERE s.id = t.mcp_server_id AND s.slug = 'gws-mcp' AND t.name = 'slides_get'
    AND md5(t.description) = '9a0783bf259222402d236e3c460be061'
    AND md5(t.input_schema_json::text) = '1ffc40b4ddb8dc7a3d7699bb8e5a8c18'
    AND t.read_only_hint IS NOT DISTINCT FROM true
    AND t.destructive_hint IS NOT DISTINCT FROM false
  ;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'forward slides_get: expected 1 row, updated %', n; END IF;

  SELECT count(*) INTO n FROM tools t JOIN mcp_servers s ON s.id = t.mcp_server_id WHERE s.slug = 'gws-mcp';
  IF n <> 88 THEN RAISE EXCEPTION 'rows for gws-mcp: expected 88, found %', n; END IF;
END
$registry_change$;
SELECT t.name, md5(t.description) AS description_md5, md5(t.input_schema_json::text) AS schema_md5, t.read_only_hint, t.destructive_hint, t.updated_at
FROM mcp_servers s JOIN tools t ON s.id = t.mcp_server_id
WHERE s.slug = 'gws-mcp' AND t.name IN ('docs_get', 'drive_read_file', 'drive_search', 'slides_get');
COMMIT;
