-- Registry change for gws-mcp. PROPOSAL: NOT RUN.
-- Generated from the tool files CI kept for gateway 690c4ef52cf741bac89717eb3779930e121d39de (what is running) and 0ee22d1994e38f6f5a6f30e0dc36a63cc98a03aa.
-- 1 row(s) change, 1 added, 0 removed.
-- Rows for gws-mcp: 89 before, 90 after.
--   changes drive_trash_file: description
--   adds drive_delete_trashed_file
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
    AND md5(t.description) = 'a9ca497623c0b6d9366b6e3339cd2b67'
    AND md5(t.input_schema_json::text) = '8ad2f9a41b86108d8a8b91796efa2306'
    AND t.read_only_hint IS NOT DISTINCT FROM false
    AND t.destructive_hint IS NOT DISTINCT FROM true
  ;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'forward drive_trash_file: expected 1 row, updated %', n; END IF;

  -- drive_delete_trashed_file: a new row
  INSERT INTO tools (mcp_server_id, name, namespaced_name, description, input_schema_json, read_only_hint, destructive_hint)
  SELECT s.id, 'drive_delete_trashed_file', 'gws-mcp__drive_delete_trashed_file',
    'Deletes one Google Drive file or folder for good, and only an item that was itself moved to the Trash; drive_trash_file is the tool that moves an item there. Takes the item''s ID and expected_name, the item''s current name, which is compared exactly, with no trimming and no change of case: when it is not the item''s name, nothing is deleted and the answer gives the name the item has. An item that is not in the Trash is refused with nothing deleted, and so is one that is in the Trash only because a folder it is in was trashed: the item named is the one that was trashed. Outside a shared drive, deleting a folder deletes with it every item in it that the account owns; an item in it that someone else owns is not deleted and stays with its owner. A folder''s contents are not listed or counted, before the delete or after it. The account cannot undo the delete: the item does not go back to the Trash. In a Google Workspace organization, an administrator may be able to recover deleted Drive items for up to 25 days. Deleting an item for good ends access for everyone it was shared with, where an item in the Trash can still be opened by them. In a shared drive only a manager of the drive can delete an item for good, and outside a shared drive only its owner can; for anyone else the delete is refused, by this tool when Drive reports the account may not delete the item and by Drive otherwise. Drive has no delete that is conditional on the Trash, so the tool checks the item and then deletes it, and a restore by someone else between the check and the delete is not seen. Returns the item''s ID and name with deleted: true and kind, which is file or folder; for a folder, folder_contents says what Drive deletes with a folder.',
    '{"type":"object","properties":{"file_id":{"type":"string","description":"The ID of the Google Drive file or folder to delete for good."},"expected_name":{"type":"string","description":"The item''s current name, as drive_get_file or drive_search reports it. Compared exactly with the name Drive holds, with no trimming and no change of case; when the two differ, nothing is deleted."}},"required":["file_id","expected_name"]}'::jsonb,
    false, true
  FROM mcp_servers s
  WHERE s.slug = 'gws-mcp'
    AND NOT EXISTS (SELECT 1 FROM tools t WHERE t.namespaced_name = 'gws-mcp__drive_delete_trashed_file');
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'forward drive_delete_trashed_file: expected 1 row, inserted %', n; END IF;

  SELECT count(*) INTO n FROM tools t JOIN mcp_servers s ON s.id = t.mcp_server_id WHERE s.slug = 'gws-mcp';
  IF n <> 90 THEN RAISE EXCEPTION 'rows for gws-mcp: expected 90, found %', n; END IF;
END
$registry_change$;
SELECT t.name, md5(t.description) AS description_md5, md5(t.input_schema_json::text) AS schema_md5, t.read_only_hint, t.destructive_hint, t.updated_at
FROM mcp_servers s JOIN tools t ON s.id = t.mcp_server_id
WHERE s.slug = 'gws-mcp' AND t.name IN ('drive_delete_trashed_file', 'drive_trash_file');
COMMIT;
