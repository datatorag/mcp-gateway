-- Registry change for gws-mcp. PROPOSAL: NOT RUN.
-- Generated from the tool files CI kept for gateway ec90bf66d09c7704cd971f70698f78e66e755325 (what is running) and 932dc718f8d4bf77516721ac5926c0dcaa198f44.
-- 5 row(s) change, 0 added, 0 removed.
-- Rows for gws-mcp: 89 before, 89 after.
--   changes contacts_list: description, input_schema_json
--   changes contacts_search: input_schema_json
--   changes contacts_update: description
--   changes tasks_list: description, input_schema_json
--   changes tasks_list_tasks: description, input_schema_json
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
  UPDATE tools t SET description = 'List contacts from the user''s Google Contacts, by last name. Returns names, emails, phone numbers, and organizations, one page at a time: nextPageToken in the answer means there are more, and page_token reads them.', input_schema_json = '{"type":"object","properties":{"max_results":{"type":"number","description":"Maximum number of contacts to return in one page (default: 20, at most 1000)"},"page_token":{"type":"string","description":"The nextPageToken of an earlier answer. Returns the page after it; max_results is the same as in that call."}},"required":[]}'::jsonb, read_only_hint = true, destructive_hint = false, updated_at = now()
  FROM mcp_servers s
  WHERE s.id = t.mcp_server_id AND s.slug = 'gws-mcp' AND t.name = 'contacts_list'
    AND md5(t.description) = '7426fa17bfc61c8b21468593c22381a0'
    AND md5(t.input_schema_json::text) = '26d8ea924c795198258766232e10f0e8'
    AND t.read_only_hint IS NOT DISTINCT FROM true
    AND t.destructive_hint IS NOT DISTINCT FROM false
  ;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'forward contacts_list: expected 1 row, updated %', n; END IF;

  -- contacts_search
  UPDATE tools t SET description = 'Search Google Contacts by name, email, or phone number. Returns matching contacts with their details.', input_schema_json = '{"type":"object","properties":{"query":{"type":"string","description":"Search query (name, email, phone number, or company name)"},"max_results":{"type":"number","description":"Maximum number of contacts to return (default: 10, at most 30). Google''s contact search has no further pages."}},"required":["query"]}'::jsonb, read_only_hint = true, destructive_hint = false, updated_at = now()
  FROM mcp_servers s
  WHERE s.id = t.mcp_server_id AND s.slug = 'gws-mcp' AND t.name = 'contacts_search'
    AND md5(t.description) = 'b0db1d133d69c64fc20d62ce3f6b6769'
    AND md5(t.input_schema_json::text) = 'a60ae3846220de7a3b7edaaf55f69ee6'
    AND t.read_only_hint IS NOT DISTINCT FROM true
    AND t.destructive_hint IS NOT DISTINCT FROM false
  ;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'forward contacts_search: expected 1 row, updated %', n; END IF;

  -- contacts_update
  UPDATE tools t SET description = 'Update an existing contact. Only provided fields are changed. A name sets the first and last name; a stored prefix, middle name, or suffix it does not mention is kept. An email or phone replaces the first stored one and keeps its label and the others. A company or title changes the first stored organization and keeps the rest of it. A call with no field to change is refused.', input_schema_json = '{"type":"object","properties":{"resource_name":{"type":"string","description":"Contact resource name (e.g., \"people/c1234567890\")"},"name":{"type":"string","description":"Updated full name"},"email":{"type":"string","description":"Updated email address"},"phone":{"type":"string","description":"Updated phone number"},"company":{"type":"string","description":"Updated company name"},"title":{"type":"string","description":"Updated job title"},"notes":{"type":"string","description":"Updated notes"}},"required":["resource_name"]}'::jsonb, read_only_hint = false, destructive_hint = true, updated_at = now()
  FROM mcp_servers s
  WHERE s.id = t.mcp_server_id AND s.slug = 'gws-mcp' AND t.name = 'contacts_update'
    AND md5(t.description) = '71914b84eeae651ebd17f15e613203bd'
    AND md5(t.input_schema_json::text) = '02708b2479cbd01191401e1989f30314'
    AND t.read_only_hint IS NOT DISTINCT FROM false
    AND t.destructive_hint IS NOT DISTINCT FROM true
  ;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'forward contacts_update: expected 1 row, updated %', n; END IF;

  -- tasks_list
  UPDATE tools t SET description = 'List the task lists of the authenticated user. nextPageToken in the answer means there are more, and page_token reads them.', input_schema_json = '{"type":"object","properties":{"max_results":{"type":"number","description":"Maximum number of task lists to return in one page (default and most: 1000)"},"page_token":{"type":"string","description":"The nextPageToken of an earlier answer. Returns the page after it; the other arguments are the same as in that call."}}}'::jsonb, read_only_hint = true, destructive_hint = false, updated_at = now()
  FROM mcp_servers s
  WHERE s.id = t.mcp_server_id AND s.slug = 'gws-mcp' AND t.name = 'tasks_list'
    AND md5(t.description) = '4122b81f181a0c3e3c47cd1b629549d9'
    AND md5(t.input_schema_json::text) = '6cb44a56118e2966acccfb86f18d0570'
    AND t.read_only_hint IS NOT DISTINCT FROM true
    AND t.destructive_hint IS NOT DISTINCT FROM false
  ;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'forward tasks_list: expected 1 row, updated %', n; END IF;

  -- tasks_list_tasks
  UPDATE tools t SET description = 'List tasks in a specific task list. Returns task titles, statuses, due dates, and notes, one page at a time: nextPageToken in the answer means there are more, and page_token reads them.', input_schema_json = '{"type":"object","properties":{"tasklist_id":{"type":"string","description":"The task list ID (use tasks_list to find IDs, or ''@default'' for the default list)"},"show_completed":{"type":"boolean","description":"Include completed tasks (default: true)"},"show_hidden":{"type":"boolean","description":"Include hidden/deleted tasks (default: false)"},"max_results":{"type":"number","description":"Maximum number of tasks to return in one page (default: 20, at most 100)"},"page_token":{"type":"string","description":"The nextPageToken of an earlier answer. Returns the page after it; the other arguments are the same as in that call."}},"required":["tasklist_id"]}'::jsonb, read_only_hint = true, destructive_hint = false, updated_at = now()
  FROM mcp_servers s
  WHERE s.id = t.mcp_server_id AND s.slug = 'gws-mcp' AND t.name = 'tasks_list_tasks'
    AND md5(t.description) = '066cf86dbf33b0c2768bd3cc0d1f2cf5'
    AND md5(t.input_schema_json::text) = '829baa7338056278f1a04f110d918814'
    AND t.read_only_hint IS NOT DISTINCT FROM true
    AND t.destructive_hint IS NOT DISTINCT FROM false
  ;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'forward tasks_list_tasks: expected 1 row, updated %', n; END IF;

  SELECT count(*) INTO n FROM tools t JOIN mcp_servers s ON s.id = t.mcp_server_id WHERE s.slug = 'gws-mcp';
  IF n <> 89 THEN RAISE EXCEPTION 'rows for gws-mcp: expected 89, found %', n; END IF;
END
$registry_change$;
SELECT t.name, md5(t.description) AS description_md5, md5(t.input_schema_json::text) AS schema_md5, t.read_only_hint, t.destructive_hint, t.updated_at
FROM mcp_servers s JOIN tools t ON s.id = t.mcp_server_id
WHERE s.slug = 'gws-mcp' AND t.name IN ('contacts_list', 'contacts_search', 'contacts_update', 'tasks_list', 'tasks_list_tasks');
COMMIT;
