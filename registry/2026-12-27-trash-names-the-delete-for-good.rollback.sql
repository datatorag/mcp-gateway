-- ROLLBACK of the registry change for gws-mcp. PROPOSAL: NOT RUN.
-- Returns the rows to what gateway 96983b3db2941368814266486f74dc5b3e5176fe served, from what 1184daddb17328bef2745d0be11fe9ccee9315a2 served.
-- 1 row(s) change, 0 added, 0 removed.
-- Rows for gws-mcp: 90 before, 90 after.
--   restores drive_trash_file: description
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
  -- drive_trash_file
  UPDATE tools t SET description = 'Moves a file or folder in Google Drive to the Trash. Takes the file ID. The file or folder stays in the Trash, where it can be restored for 30 days before Drive deletes it for good; trashing a folder trashes what is inside it. People the file or folder is shared with can still open it until it is deleted for good. Returns the item''s ID, name, and its trashed state as Drive reports it afterwards. Works on any Drive item the account is allowed to trash, including Docs, Sheets, and Slides.', input_schema_json = '{"type":"object","properties":{"file_id":{"type":"string","description":"The Google Drive file or folder ID to move to Trash"}},"required":["file_id"]}'::jsonb, read_only_hint = false, destructive_hint = true, updated_at = now()
  FROM mcp_servers s
  WHERE s.id = t.mcp_server_id AND s.slug = 'gws-mcp' AND t.name = 'drive_trash_file'
    AND md5(t.description) = '65017c279cfcf0e28226e2bd14eb258c'
    AND md5(t.input_schema_json::text) = '8ad2f9a41b86108d8a8b91796efa2306'
    AND t.read_only_hint IS NOT DISTINCT FROM false
    AND t.destructive_hint IS NOT DISTINCT FROM true
  ;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'rollback drive_trash_file: expected 1 row, updated %', n; END IF;

  SELECT count(*) INTO n FROM tools t JOIN mcp_servers s ON s.id = t.mcp_server_id WHERE s.slug = 'gws-mcp';
  IF n <> 90 THEN RAISE EXCEPTION 'rows for gws-mcp: expected 90, found %', n; END IF;
END
$registry_change$;
SELECT t.name, md5(t.description) AS description_md5, md5(t.input_schema_json::text) AS schema_md5, t.read_only_hint, t.destructive_hint, t.updated_at
FROM mcp_servers s JOIN tools t ON s.id = t.mcp_server_id
WHERE s.slug = 'gws-mcp' AND t.name IN ('drive_trash_file');
COMMIT;
