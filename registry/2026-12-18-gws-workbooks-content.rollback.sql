-- ROLLBACK of the registry change for gws-mcp. PROPOSAL: NOT RUN.
-- Returns the rows to what gateway 7520ef7ad016d88fa3f9848ac979fe26dba33822 served, from what 8a1660982a28f0b9db6e3e6bd8339c130684fbeb served.
-- 2 row(s) change, 0 added, 0 removed.
-- Rows for gws-mcp: 89 before, 89 after.
--   restores drive_read_file: description, input_schema_json
--   restores sheets_get_metadata: description, input_schema_json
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
  -- drive_read_file
  UPDATE tools t SET description = 'Reads the text of one Google Drive file by its file ID. It reads Google Docs, Sheets, and Slides, the Office files it converts to them for the read (.docx, .xlsx, .pptx, .doc, .xls, .ppt), plain text, and CSV. A Doc or Word file returns the text docs_get returns in text mode, from the same reader: one tab, the top tab unless tab names another, with each table in place as rows written | a | b |, each link''s target beside its text as text (url), and its headers, footers, and footnotes after the body under lines such as === Header ===; a table of contents is not returned. tab "all" returns every tab as a list of title, id, and text in content, up to 100,000 characters. A read that stops at the size limit or at that budget ends at a paragraph or a whole table row, and coverage.next holds the tab and start_index of the call that continues it. A read from start_index runs to the end of the tab, so a ranged answer with no coverage.next reached the end. A Sheet or Excel file returns the cell values of the leftmost visible tab in A1:Z1000; other tabs, and columns and rows past that range, are not returned. A Slides or PowerPoint file returns the slides slides_get returns, from the same reader: each slide''s objectId, placeholder_map, and elements as before (elements holds no table or group), then n, its speaker notes, its number of pictures, and its tables and groups, each with its position among the slide''s page elements; start_slide and end_slide read a range of slides, and a deck past the size limit stops after a whole slide with coverage.next holding the start_slide of the call that continues it; a slide named in coverage.slides.outline_only came with objectId, placeholder_map, and elements and nothing else, and the calls that continue from coverage.next return it again in full; a slide whose full form alone passes the size limit comes with those three keys, named in coverage.full_form_too_large. The answer carries a coverage block that says what this read left out: the tabs not returned (hidden ones marked), the tab''s grid size against the range read, counts of what was skipped, whether the answer was cut at the size limit, and complete, which is true when nothing was left out. A PDF, markdown or other text type it does not read, a saved email, an image, or an Office file whose conversion failed is answered as an error that names the type; file_download_link with a drive_file reference gives a link that downloads such a file as stored.', input_schema_json = '{"type":"object","properties":{"file_id":{"type":"string","description":"The Google Drive file ID to read"},"tab":{"type":"string","description":"For a Google Doc or Word file: the tab to read, by its title or tab id; \"all\" reads every tab. Without it the top tab is read. Refused for any other type of file."},"start_index":{"type":"number","description":"For a Google Doc or Word file: the character position in the tab to read from, as docs_get mode \"index\" reports it and as coverage.next gives it. Refused for any other type of file."},"start_slide":{"type":"integer","description":"For a Google Slides or PowerPoint file: the number of the slide the read starts at, counting from 1, as coverage.next gives it. Refused for any other type of file."},"end_slide":{"type":"integer","description":"For a Google Slides or PowerPoint file: the number of the last slide to read, inclusive. Without it the read goes to the end of the deck. Refused for any other type of file."}},"required":["file_id"]}'::jsonb, read_only_hint = true, destructive_hint = false, updated_at = now()
  FROM mcp_servers s
  WHERE s.id = t.mcp_server_id AND s.slug = 'gws-mcp' AND t.name = 'drive_read_file'
    AND md5(t.description) = '5a4a9e439b25d11cf77f45aa66019d1f'
    AND md5(t.input_schema_json::text) = '296d98bd306e04ea853afd3a6e991e49'
    AND t.read_only_hint IS NOT DISTINCT FROM true
    AND t.destructive_hint IS NOT DISTINCT FROM false
  ;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'rollback drive_read_file: expected 1 row, updated %', n; END IF;

  -- sheets_get_metadata
  UPDATE tools t SET description = 'Describes the structure of a Google Sheets spreadsheet without reading any cell. Takes the spreadsheet ID. Returns the spreadsheet''s title, locale, time zone and link, and one entry per tab in tab order: its title, its numeric sheetId, its position, its type, whether it is hidden, its grid size in rows and columns, and how many rows and columns are frozen. The title is what range arguments name a tab by; the sheetId is what sheets_batch_update requests address a tab by. Cell values, formulas and formatting are not part of the response at any spreadsheet size.', input_schema_json = '{"type":"object","properties":{"spreadsheet_id":{"type":"string","description":"The spreadsheet ID (from the URL)"}},"required":["spreadsheet_id"]}'::jsonb, read_only_hint = true, destructive_hint = false, updated_at = now()
  FROM mcp_servers s
  WHERE s.id = t.mcp_server_id AND s.slug = 'gws-mcp' AND t.name = 'sheets_get_metadata'
    AND md5(t.description) = 'b0e8ba4c066ac336e7bf76f79ef2f347'
    AND md5(t.input_schema_json::text) = 'ef6ed43c278acde2fb7b51e14af7f7ae'
    AND t.read_only_hint IS NOT DISTINCT FROM true
    AND t.destructive_hint IS NOT DISTINCT FROM false
  ;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'rollback sheets_get_metadata: expected 1 row, updated %', n; END IF;

  SELECT count(*) INTO n FROM tools t JOIN mcp_servers s ON s.id = t.mcp_server_id WHERE s.slug = 'gws-mcp';
  IF n <> 89 THEN RAISE EXCEPTION 'rows for gws-mcp: expected 89, found %', n; END IF;
END
$registry_change$;
SELECT t.name, md5(t.description) AS description_md5, md5(t.input_schema_json::text) AS schema_md5, t.read_only_hint, t.destructive_hint, t.updated_at
FROM mcp_servers s JOIN tools t ON s.id = t.mcp_server_id
WHERE s.slug = 'gws-mcp' AND t.name IN ('drive_read_file', 'sheets_get_metadata');
COMMIT;
