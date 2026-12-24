-- ROLLBACK of the registry change for gws-mcp. PROPOSAL: NOT RUN.
-- Returns the rows to what gateway ec90bf66d09c7704cd971f70698f78e66e755325 served, from what 932dc718f8d4bf77516721ac5926c0dcaa198f44 served.
-- 5 row(s) change, 0 added, 0 removed.
-- Rows for gws-mcp: 89 before, 89 after.
--   restores contacts_list: description, input_schema_json
--   restores contacts_search: input_schema_json
--   restores contacts_update: description
--   restores tasks_list: description, input_schema_json
--   restores tasks_list_tasks: description, input_schema_json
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
  -- contacts_list
  UPDATE tools t SET description = 'List contacts from the user''s Google Contacts. Returns names, emails, phone numbers, and organizations.', input_schema_json = '{"type":"object","properties":{"max_results":{"type":"number","description":"Maximum number of contacts to return (default: 20)"}},"required":[]}'::jsonb, read_only_hint = true, destructive_hint = false, updated_at = now()
  FROM mcp_servers s
  WHERE s.id = t.mcp_server_id AND s.slug = 'gws-mcp' AND t.name = 'contacts_list'
    AND md5(t.description) = '31e1f16b2534999bb4fca0eacbbbd4c1'
    AND md5(t.input_schema_json::text) = 'c008565b7f7359dd557b6a3f34e42b9f'
    AND t.read_only_hint IS NOT DISTINCT FROM true
    AND t.destructive_hint IS NOT DISTINCT FROM false
  ;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'rollback contacts_list: expected 1 row, updated %', n; END IF;

  -- contacts_search
  UPDATE tools t SET description = 'Search Google Contacts by name, email, or phone number. Returns matching contacts with their details.', input_schema_json = '{"type":"object","properties":{"query":{"type":"string","description":"Search query (name, email, phone number, or company name)"},"max_results":{"type":"number","description":"Maximum number of contacts to return (default: 10)"}},"required":["query"]}'::jsonb, read_only_hint = true, destructive_hint = false, updated_at = now()
  FROM mcp_servers s
  WHERE s.id = t.mcp_server_id AND s.slug = 'gws-mcp' AND t.name = 'contacts_search'
    AND md5(t.description) = 'b0db1d133d69c64fc20d62ce3f6b6769'
    AND md5(t.input_schema_json::text) = '5c8814d8f093472f9b1d6471850ddd6d'
    AND t.read_only_hint IS NOT DISTINCT FROM true
    AND t.destructive_hint IS NOT DISTINCT FROM false
  ;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'rollback contacts_search: expected 1 row, updated %', n; END IF;

  -- contacts_update
  UPDATE tools t SET description = 'Update an existing contact. Only provided fields are changed.', input_schema_json = '{"type":"object","properties":{"resource_name":{"type":"string","description":"Contact resource name (e.g., \"people/c1234567890\")"},"name":{"type":"string","description":"Updated full name"},"email":{"type":"string","description":"Updated email address"},"phone":{"type":"string","description":"Updated phone number"},"company":{"type":"string","description":"Updated company name"},"title":{"type":"string","description":"Updated job title"},"notes":{"type":"string","description":"Updated notes"}},"required":["resource_name"]}'::jsonb, read_only_hint = false, destructive_hint = true, updated_at = now()
  FROM mcp_servers s
  WHERE s.id = t.mcp_server_id AND s.slug = 'gws-mcp' AND t.name = 'contacts_update'
    AND md5(t.description) = '08d2496bbff6c3647e12d7f9d4a88883'
    AND md5(t.input_schema_json::text) = '02708b2479cbd01191401e1989f30314'
    AND t.read_only_hint IS NOT DISTINCT FROM false
    AND t.destructive_hint IS NOT DISTINCT FROM true
  ;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'rollback contacts_update: expected 1 row, updated %', n; END IF;

  -- tasks_list
  UPDATE tools t SET description = 'List all task lists for the authenticated user.', input_schema_json = '{"type":"object","properties":{}}'::jsonb, read_only_hint = true, destructive_hint = false, updated_at = now()
  FROM mcp_servers s
  WHERE s.id = t.mcp_server_id AND s.slug = 'gws-mcp' AND t.name = 'tasks_list'
    AND md5(t.description) = '33d04303ce5a94c626172142be6d3681'
    AND md5(t.input_schema_json::text) = 'fbf64536206a96712f651a4d408b30d3'
    AND t.read_only_hint IS NOT DISTINCT FROM true
    AND t.destructive_hint IS NOT DISTINCT FROM false
  ;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'rollback tasks_list: expected 1 row, updated %', n; END IF;

  -- tasks_list_tasks
  UPDATE tools t SET description = 'List tasks in a specific task list. Returns task titles, statuses, due dates, and notes.', input_schema_json = '{"type":"object","properties":{"tasklist_id":{"type":"string","description":"The task list ID (use tasks_list to find IDs, or ''@default'' for the default list)"},"show_completed":{"type":"boolean","description":"Include completed tasks (default: true)"},"show_hidden":{"type":"boolean","description":"Include hidden/deleted tasks (default: false)"}},"required":["tasklist_id"]}'::jsonb, read_only_hint = true, destructive_hint = false, updated_at = now()
  FROM mcp_servers s
  WHERE s.id = t.mcp_server_id AND s.slug = 'gws-mcp' AND t.name = 'tasks_list_tasks'
    AND md5(t.description) = '1d4233b09fa81b2e0721d754057e6b63'
    AND md5(t.input_schema_json::text) = '62b58d68d08f2f911c9bc409639a76ad'
    AND t.read_only_hint IS NOT DISTINCT FROM true
    AND t.destructive_hint IS NOT DISTINCT FROM false
  ;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'rollback tasks_list_tasks: expected 1 row, updated %', n; END IF;

  SELECT count(*) INTO n FROM tools t JOIN mcp_servers s ON s.id = t.mcp_server_id WHERE s.slug = 'gws-mcp';
  IF n <> 89 THEN RAISE EXCEPTION 'rows for gws-mcp: expected 89, found %', n; END IF;
END
$registry_change$;
SELECT t.name, md5(t.description) AS description_md5, md5(t.input_schema_json::text) AS schema_md5, t.read_only_hint, t.destructive_hint, t.updated_at
FROM mcp_servers s JOIN tools t ON s.id = t.mcp_server_id
WHERE s.slug = 'gws-mcp' AND t.name IN ('contacts_list', 'contacts_search', 'contacts_update', 'tasks_list', 'tasks_list_tasks');
COMMIT;
