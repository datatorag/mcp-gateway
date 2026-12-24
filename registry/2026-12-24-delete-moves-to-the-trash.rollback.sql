-- ROLLBACK of the registry change for gws-mcp. PROPOSAL: NOT RUN.
-- Returns the rows to what gateway 43083573eb4596a91c9c4e8d33f6d6442bd7fa98 served, from what 176ceedb0fffa83b3c619d8f3d01dcdd348db031 served.
-- 3 row(s) change, 0 added, 0 removed.
-- Rows for gws-mcp: 89 before, 89 after.
--   restores docs_delete: description, input_schema_json
--   restores sheets_delete: description, input_schema_json
--   restores slides_delete: description, input_schema_json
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
  -- docs_delete
  UPDATE tools t SET description = 'Delete a Google Doc. This permanently removes the document from Drive.', input_schema_json = '{"type":"object","properties":{"document_id":{"type":"string","description":"The document ID to delete"}},"required":["document_id"]}'::jsonb, read_only_hint = false, destructive_hint = true, updated_at = now()
  FROM mcp_servers s
  WHERE s.id = t.mcp_server_id AND s.slug = 'gws-mcp' AND t.name = 'docs_delete'
    AND md5(t.description) = '44f5c839e223b357eed7665a6e5e873c'
    AND md5(t.input_schema_json::text) = '86f9a29ff42b19e40b6f8d22731ba2f8'
    AND t.read_only_hint IS NOT DISTINCT FROM false
    AND t.destructive_hint IS NOT DISTINCT FROM true
  ;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'rollback docs_delete: expected 1 row, updated %', n; END IF;

  -- sheets_delete
  UPDATE tools t SET description = 'Delete a Google Sheets spreadsheet. This permanently removes the file from Drive.', input_schema_json = '{"type":"object","properties":{"spreadsheet_id":{"type":"string","description":"The spreadsheet ID to delete"}},"required":["spreadsheet_id"]}'::jsonb, read_only_hint = false, destructive_hint = true, updated_at = now()
  FROM mcp_servers s
  WHERE s.id = t.mcp_server_id AND s.slug = 'gws-mcp' AND t.name = 'sheets_delete'
    AND md5(t.description) = '5c2fa9eaa880684ce473297cb0680e2e'
    AND md5(t.input_schema_json::text) = 'a53b84f2e1d44c50279b4ba8469e62b4'
    AND t.read_only_hint IS NOT DISTINCT FROM false
    AND t.destructive_hint IS NOT DISTINCT FROM true
  ;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'rollback sheets_delete: expected 1 row, updated %', n; END IF;

  -- slides_delete
  UPDATE tools t SET description = 'Delete a Google Slides presentation. This permanently removes the file from Drive.', input_schema_json = '{"type":"object","properties":{"presentation_id":{"type":"string","description":"The presentation ID to delete"}},"required":["presentation_id"]}'::jsonb, read_only_hint = false, destructive_hint = true, updated_at = now()
  FROM mcp_servers s
  WHERE s.id = t.mcp_server_id AND s.slug = 'gws-mcp' AND t.name = 'slides_delete'
    AND md5(t.description) = '5fbb2b39bb6685c8e6b36a7b4ce2f990'
    AND md5(t.input_schema_json::text) = '2fbd97f2b174e18f276149f033e52304'
    AND t.read_only_hint IS NOT DISTINCT FROM false
    AND t.destructive_hint IS NOT DISTINCT FROM true
  ;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'rollback slides_delete: expected 1 row, updated %', n; END IF;

  SELECT count(*) INTO n FROM tools t JOIN mcp_servers s ON s.id = t.mcp_server_id WHERE s.slug = 'gws-mcp';
  IF n <> 89 THEN RAISE EXCEPTION 'rows for gws-mcp: expected 89, found %', n; END IF;
END
$registry_change$;
SELECT t.name, md5(t.description) AS description_md5, md5(t.input_schema_json::text) AS schema_md5, t.read_only_hint, t.destructive_hint, t.updated_at
FROM mcp_servers s JOIN tools t ON s.id = t.mcp_server_id
WHERE s.slug = 'gws-mcp' AND t.name IN ('docs_delete', 'sheets_delete', 'slides_delete');
COMMIT;
