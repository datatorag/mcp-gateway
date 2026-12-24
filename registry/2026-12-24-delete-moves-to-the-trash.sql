-- Registry change for gws-mcp. PROPOSAL: NOT RUN.
-- Generated from the tool files CI kept for gateway 43083573eb4596a91c9c4e8d33f6d6442bd7fa98 (what is running) and 176ceedb0fffa83b3c619d8f3d01dcdd348db031.
-- 3 row(s) change, 0 added, 0 removed.
-- Rows for gws-mcp: 89 before, 89 after.
--   changes docs_delete: description, input_schema_json
--   changes sheets_delete: description, input_schema_json
--   changes slides_delete: description, input_schema_json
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
  -- docs_delete
  UPDATE tools t SET description = 'Moves a Google Doc to the Trash in Google Drive. Takes the document ID. The document stays in the Trash, where it can be restored for 30 days before Drive deletes it for good. People the document is shared with can still open it until it is deleted for good. The ID is not checked to be a document''s: any Drive file or folder it names is moved to the Trash the same way, a folder with what is inside it. Returns a line confirming the move.', input_schema_json = '{"type":"object","properties":{"document_id":{"type":"string","description":"The ID of the document to move to the Trash"}},"required":["document_id"]}'::jsonb, read_only_hint = false, destructive_hint = true, updated_at = now()
  FROM mcp_servers s
  WHERE s.id = t.mcp_server_id AND s.slug = 'gws-mcp' AND t.name = 'docs_delete'
    AND md5(t.description) = 'aaca0d8191c9b78db2e062233dfcdbc9'
    AND md5(t.input_schema_json::text) = '94d4fe3e3d3d8023f49d21653c609a90'
    AND t.read_only_hint IS NOT DISTINCT FROM false
    AND t.destructive_hint IS NOT DISTINCT FROM true
  ;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'forward docs_delete: expected 1 row, updated %', n; END IF;

  -- sheets_delete
  UPDATE tools t SET description = 'Moves a Google Sheets spreadsheet to the Trash in Google Drive. Takes the spreadsheet ID. The spreadsheet stays in the Trash, where it can be restored for 30 days before Drive deletes it for good. People the spreadsheet is shared with can still open it until it is deleted for good. The ID is not checked to be a spreadsheet''s: any Drive file or folder it names is moved to the Trash the same way, a folder with what is inside it. Returns a line confirming the move.', input_schema_json = '{"type":"object","properties":{"spreadsheet_id":{"type":"string","description":"The ID of the spreadsheet to move to the Trash"}},"required":["spreadsheet_id"]}'::jsonb, read_only_hint = false, destructive_hint = true, updated_at = now()
  FROM mcp_servers s
  WHERE s.id = t.mcp_server_id AND s.slug = 'gws-mcp' AND t.name = 'sheets_delete'
    AND md5(t.description) = '76e9b685a42f65768e4613d72ec20ef2'
    AND md5(t.input_schema_json::text) = 'cfe4a074491501b2b5a9121ea642a32d'
    AND t.read_only_hint IS NOT DISTINCT FROM false
    AND t.destructive_hint IS NOT DISTINCT FROM true
  ;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'forward sheets_delete: expected 1 row, updated %', n; END IF;

  -- slides_delete
  UPDATE tools t SET description = 'Moves a Google Slides presentation to the Trash in Google Drive. Takes the presentation ID. The presentation stays in the Trash, where it can be restored for 30 days before Drive deletes it for good. People the presentation is shared with can still open it until it is deleted for good. The ID is not checked to be a presentation''s: any Drive file or folder it names is moved to the Trash the same way, a folder with what is inside it. Returns a line confirming the move.', input_schema_json = '{"type":"object","properties":{"presentation_id":{"type":"string","description":"The ID of the presentation to move to the Trash"}},"required":["presentation_id"]}'::jsonb, read_only_hint = false, destructive_hint = true, updated_at = now()
  FROM mcp_servers s
  WHERE s.id = t.mcp_server_id AND s.slug = 'gws-mcp' AND t.name = 'slides_delete'
    AND md5(t.description) = '1c438d78246b8fa141bb3a6c7237c882'
    AND md5(t.input_schema_json::text) = 'f8f6a42e3005b9923f88e90ca054656a'
    AND t.read_only_hint IS NOT DISTINCT FROM false
    AND t.destructive_hint IS NOT DISTINCT FROM true
  ;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'forward slides_delete: expected 1 row, updated %', n; END IF;

  SELECT count(*) INTO n FROM tools t JOIN mcp_servers s ON s.id = t.mcp_server_id WHERE s.slug = 'gws-mcp';
  IF n <> 89 THEN RAISE EXCEPTION 'rows for gws-mcp: expected 89, found %', n; END IF;
END
$registry_change$;
SELECT t.name, md5(t.description) AS description_md5, md5(t.input_schema_json::text) AS schema_md5, t.read_only_hint, t.destructive_hint, t.updated_at
FROM mcp_servers s JOIN tools t ON s.id = t.mcp_server_id
WHERE s.slug = 'gws-mcp' AND t.name IN ('docs_delete', 'sheets_delete', 'slides_delete');
COMMIT;
