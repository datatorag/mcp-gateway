"""The Neon MCP SQL guard, db-guard.py (SCRUM-339 amendment).

Run: python3 -m unittest scripts/hooks/test_db_guard.py

The hook reads the human-kept dev-branch allowlist in the user's config
directory. These tests point db_targets at a temporary file of their own,
through the module attribute rather than an environment variable, so the
test seam is not a switch a session could flip.
"""

import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest import mock

HERE = Path(__file__).parent
sys.path.insert(0, str(HERE))
import db_targets  # noqa: E402

spec = importlib.util.spec_from_file_location("db_guard", HERE / "db-guard.py")
db_guard = importlib.util.module_from_spec(spec)
spec.loader.exec_module(db_guard)

RUN_SQL = "mcp__plugin_neon_neon__run_sql"
RUN_TX = "mcp__plugin_neon_neon__run_sql_transaction"
DELETE_BRANCH = "mcp__plugin_neon_neon__delete_branch"
DEV = "br-dev-test-123"
PROD = "br-some-other-456"


def run(payload, env=None):
    """(exit code, stdout, stderr) for one payload, as the harness sees it."""
    out, err = io.StringIO(), io.StringIO()
    stdin = io.StringIO(json.dumps(payload) if not isinstance(payload, str) else payload)
    with mock.patch.object(sys, "stdin", stdin), mock.patch.dict("os.environ", env or {}, clear=False), redirect_stdout(out), redirect_stderr(err):
        try:
            code = db_guard.guarded_main()
        except SystemExit as exc:
            code = exc.code
    return code, out.getvalue(), err.getvalue()


class DevBranchWrites(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.NamedTemporaryFile("w", suffix=".json", delete=False)
        json.dump({"neon_branch_ids": [DEV]}, self.tmp)
        self.tmp.close()
        self.patch = mock.patch.object(db_targets, "TARGETS_FILE", Path(self.tmp.name))
        self.patch.start()
        # DB_GUARD_CONFIRMED must not leak in from the environment running the tests.
        self.env = mock.patch.dict("os.environ", {}, clear=False)
        self.env.start()
        import os

        os.environ.pop("DB_GUARD_CONFIRMED", None)

    def tearDown(self):
        self.patch.stop()
        self.env.stop()
        Path(self.tmp.name).unlink(missing_ok=True)

    def test_a_write_on_a_listed_dev_branch_is_allowed_and_says_why(self):
        code, out, _ = run({"tool_name": RUN_SQL, "tool_input": {"sql": "UPDATE t SET x = 1", "branch_id": DEV}})
        self.assertEqual(code, 0)
        self.assertIn("dev branch", out)
        self.assertIn("UPDATE", out.upper())  # the classification still ran and is in the reason

    def test_a_transaction_on_a_listed_dev_branch_is_allowed(self):
        code, _, _ = run({"tool_name": RUN_TX, "tool_input": {"sql_statements": ["DELETE FROM t", "INSERT INTO t VALUES (1)"], "branch_id": DEV}})
        self.assertEqual(code, 0)

    def test_a_write_with_no_branch_is_prod_and_blocked(self):
        code, _, err = run({"tool_name": RUN_SQL, "tool_input": {"sql": "UPDATE t SET x = 1"}})
        self.assertEqual(code, 2)
        self.assertIn("DB_GUARD_CONFIRMED", err)

    def test_a_write_on_a_branch_nobody_listed_is_blocked(self):
        code, _, _ = run({"tool_name": RUN_SQL, "tool_input": {"sql": "UPDATE t SET x = 1", "branch_id": PROD}})
        self.assertEqual(code, 2)

    def test_a_transaction_with_no_branch_stays_blocked_by_identity(self):
        code, _, _ = run({"tool_name": RUN_TX, "tool_input": {"sql_statements": ["SELECT 1"]}})
        self.assertEqual(code, 2)

    def test_destructive_tools_stay_blocked_even_on_a_dev_branch(self):
        code, _, _ = run({"tool_name": DELETE_BRANCH, "tool_input": {"branch_id": DEV}})
        self.assertEqual(code, 2)

    def test_reads_are_allowed_on_any_branch(self):
        self.assertEqual(run({"tool_name": RUN_SQL, "tool_input": {"sql": "SELECT 1"}})[0], 0)
        self.assertEqual(run({"tool_name": RUN_SQL, "tool_input": {"sql": "SELECT 1", "branch_id": PROD}})[0], 0)

    def test_the_human_confirmation_still_works_for_prod(self):
        code, _, _ = run({"tool_name": RUN_SQL, "tool_input": {"sql": "UPDATE t SET x = 1"}}, env={"DB_GUARD_CONFIRMED": "1"})
        self.assertEqual(code, 0)

    def test_no_allowlist_file_means_no_dev_branch(self):
        with mock.patch.object(db_targets, "TARGETS_FILE", Path(self.tmp.name + ".missing")):
            code, _, _ = run({"tool_name": RUN_SQL, "tool_input": {"sql": "UPDATE t SET x = 1", "branch_id": DEV}})
        self.assertEqual(code, 2)

    def test_a_second_spelling_of_the_branch_is_refused(self):
        # The Neon MCP reads `branch_id` only. A dev `branch_id` beside a
        # `branchId` naming another branch must never be taken as dev.
        code, _, _ = run({"tool_name": RUN_SQL, "tool_input": {"sql": "UPDATE t SET x = 1", "branch_id": DEV, "branchId": PROD}})
        self.assertEqual(code, 2)
        code, _, _ = run({"tool_name": RUN_SQL, "tool_input": {"sql": "SELECT 1", "branchId": DEV}})
        self.assertEqual(code, 2)

    def test_a_dev_branch_cannot_be_made_a_bridge_to_another_database(self):
        for sql in [
            "CREATE EXTENSION dblink",
            "SELECT dblink_exec('host=x', 'delete from users')",
            "CREATE SERVER prod FOREIGN DATA WRAPPER postgres_fdw",
            "CREATE USER MAPPING FOR me SERVER prod",
            "IMPORT FOREIGN SCHEMA public FROM SERVER prod INTO x",
            "COPY t FROM PROGRAM 'curl x'",
            "CREATE/**/EXTENSION dblink",
            "CREATE -- a comment\n SERVER prod FOREIGN DATA WRAPPER x",
            "SELECT '--', dblink_exec('host=x', 'delete from users')",
            "SELECT 1 /* never closed",
            # Inside a body, where the masked reading sees nothing.
            "DO $$ BEGIN CREATE/**/SUBSCRIPTION s CONNECTION 'host=x' PUBLICATION p; END $$",
            "DO $$ BEGIN CREATE --c\n SERVER s FOREIGN DATA WRAPPER w; END $$",
            "DO $$ BEGIN COPY t FROM /*;*/ PROGRAM 'x'; END $$",
            "DO 'BEGIN CREATE/**/PUBLICATION p; END'",
            # A name in escapes, which no reading shows as the name it is.
            'SELECT U&"\\0064blink_exec"(\'host=x\', \'delete from users\')',
            'DO $$ BEGIN PERFORM u&"\\0064blink_exec"(\'host=x\', \'x\'); END $$',
        ]:
            with self.subTest(sql=sql):
                self.assertEqual(run({"tool_name": RUN_SQL, "tool_input": {"sql": sql, "branch_id": DEV}})[0], 2)

    def test_a_select_that_reaches_another_database_needs_a_human_on_prod_too(self):
        code, _, _ = run({"tool_name": RUN_SQL, "tool_input": {"sql": "SELECT dblink_exec('host=x', 'delete from users')"}})
        self.assertEqual(code, 2)
        code, _, _ = run({"tool_name": RUN_SQL, "tool_input": {"sql": "SELECT pg_read_file('/etc/passwd')"}})
        self.assertEqual(code, 2)
        code, _, _ = run({"tool_name": RUN_SQL, "tool_input": {"sql": 'SELECT U&"\\0070g_read_file"(\'/etc/passwd\')'}})
        self.assertEqual(code, 2)

    def test_the_branch_id_is_matched_exactly(self):
        # The value checked has to be the value Neon receives.
        for variant in [DEV.upper(), f" {DEV} ", f"{DEV}\n"]:
            with self.subTest(branch=variant):
                self.assertEqual(run({"tool_name": RUN_SQL, "tool_input": {"sql": "UPDATE t SET x = 1", "branch_id": variant}})[0], 2)

    def test_empty_sql_on_a_dev_branch_fails_closed(self):
        self.assertEqual(run({"tool_name": RUN_SQL, "tool_input": {"sql": "   ", "branch_id": DEV}})[0], 2)

    def test_malformed_payloads_fail_closed(self):
        for bad in ["not json", "[]", "null", '{"tool_name":"x","tool_input":"y"}']:
            with self.subTest(payload=bad):
                self.assertEqual(run(bad)[0], 2)

    def test_an_error_inside_the_guard_fails_closed(self):
        # Any exit code but 2 lets the call through.
        with mock.patch.object(db_guard, "classify", side_effect=RuntimeError("boom")):
            self.assertEqual(run({"tool_name": RUN_SQL, "tool_input": {"sql": "SELECT 1"}})[0], 2)

    def test_a_module_the_guard_cannot_load_fails_closed(self):
        # The hook as the harness runs it, a process of its own: an import that fails while
        # the file loads exits 1, and that lets the call through.
        payload = json.dumps({"tool_name": RUN_SQL, "tool_input": {"sql": "SELECT 1"}})
        env = {k: v for k, v in os.environ.items() if k != "DB_GUARD_CONFIRMED"}
        for targets, code in [((HERE / "db_targets.py").read_text(), 0), ("def broken(:", 2), (None, 2)]:
            with self.subTest(targets=targets and targets[:12]), tempfile.TemporaryDirectory() as tmp:
                (Path(tmp) / "db-guard.py").write_text((HERE / "db-guard.py").read_text())
                if targets is not None:
                    (Path(tmp) / "db_targets.py").write_text(targets)
                done = subprocess.run([sys.executable, str(Path(tmp) / "db-guard.py")], input=payload, text=True, capture_output=True, env=env, check=False)
                self.assertEqual(done.returncode, code, done.stderr)


DESCRIBE_ONLY = [
    "mcp__plugin_neon_neon__list_projects",
    "mcp__plugin_neon_neon__describe_project",
    "mcp__plugin_neon_neon__list_branches",
    "mcp__plugin_neon_neon__get_branch",
    "mcp__plugin_neon_neon__describe_branch",
    "mcp__plugin_neon_neon__get_default_branch",
    "mcp__plugin_neon_neon__get_database_tables",
    "mcp__plugin_neon_neon__describe_table_schema",
    "mcp__plugin_neon_neon__list_postgres_databases",
    "mcp__plugin_neon_neon__list_operations",
    "mcp__plugin_neon_neon__get_operation",
    "mcp__plugin_neon_neon__list_branch_computes",
]


class DescribeOnlyTools(unittest.TestCase):
    """A Neon tool that only describes the project carries no SQL and changes
    nothing. It used to be refused because no SQL classified as unreadable,
    so a session could not even list the projects. Allowing it must loosen
    nothing else: every case below that was refused before is refused now."""

    def test_each_describe_only_tool_passes_and_says_why(self):
        for tool in DESCRIBE_ONLY:
            with self.subTest(tool=tool):
                code, out, _ = run({"tool_name": tool, "tool_input": {"project_id": "proj-1", "search": "x"}})
                self.assertEqual(code, 0)
                self.assertIn("only describes the project", out)

    def test_a_describe_only_tool_carrying_sql_is_judged_as_sql(self):
        # The Neon MCP's schemas for these tools take no SQL; a call that
        # carries some anyway gets no pass from the tool's name.
        for key, value in (("sql", "DELETE FROM users"), ("query", "DROP TABLE t"), ("sql_statements", ["TRUNCATE t"])):
            with self.subTest(key=key):
                code, _, _ = run({"tool_name": DESCRIBE_ONLY[0], "tool_input": {key: value}})
                self.assertEqual(code, 2)

    def test_destructive_tools_are_still_refused(self):
        for tool in sorted(db_guard.ALWAYS_BLOCK_TOOLS):
            with self.subTest(tool=tool):
                self.assertEqual(run({"tool_name": tool, "tool_input": {"project_id": "proj-1"}})[0], 2)

    def test_tools_that_create_change_or_reveal_are_still_refused(self):
        for tool in (
            "mcp__plugin_neon_neon__create_project",
            "mcp__plugin_neon_neon__create_branch",
            "mcp__plugin_neon_neon__restore_snapshot",
            "mcp__plugin_neon_neon__update_project",
            "mcp__plugin_neon_neon__reset_postgres_role_password",
            "mcp__plugin_neon_neon__get_connection_string",
            "mcp__plugin_neon_neon__list_credentials",
        ):
            with self.subTest(tool=tool):
                self.assertEqual(run({"tool_name": tool, "tool_input": {"project_id": "proj-1"}})[0], 2)

    def test_sql_is_judged_exactly_as_before(self):
        self.assertEqual(run({"tool_name": RUN_SQL, "tool_input": {"sql": "UPDATE t SET x = 1"}})[0], 2)
        self.assertEqual(run({"tool_name": RUN_SQL, "tool_input": {"sql": ""}})[0], 2)
        self.assertEqual(run({"tool_name": RUN_SQL, "tool_input": {"sql": "SELECT 1"}})[0], 0)

    def test_the_list_holds_only_describing_tools(self):
        # A name that creates, deletes, resets, restores, updates or hands out
        # a credential never belongs on the list.
        self.assertEqual(sorted(db_guard.DESCRIBE_ONLY_TOOLS), sorted(DESCRIBE_ONLY))
        for tool in db_guard.DESCRIBE_ONLY_TOOLS:
            self.assertNotRegex(tool, r"create|delete|reset|restore|update|connection|credential|password|run_sql|migration")


class QuotedTextAndComments(unittest.TestCase):
    """Quoted text and comments are masked before the guard looks for a verb or a
    second statement. That lets through reads it used to refuse, so every write a
    quote-aware reader could be fooled by is tested as refused beside them."""

    def verdict(self, sql):
        return db_guard.classify(sql)[0]

    def prod(self, sql):
        return run({"tool_name": RUN_SQL, "tool_input": {"sql": sql}})[0]

    def setUp(self):
        self.env = mock.patch.dict("os.environ", {}, clear=False)
        self.env.start()
        import os

        os.environ.pop("DB_GUARD_CONFIRMED", None)

    def tearDown(self):
        self.env.stop()

    def test_the_reads_it_wrongly_blocked_now_pass(self):
        for sql in [
            "SELECT count(*) FROM users WHERE email LIKE '%;%'",
            "SELECT string_agg(split_part(email, '@', 2), '; ') FROM users",
            "SELECT string_agg(name, ';') FROM tools",
            "SELECT md5(('{\"note\": \"a; omit b\"}'::jsonb)::text)",
        ]:
            with self.subTest(sql=sql):
                self.assertEqual(self.verdict(sql), "allow")
                self.assertEqual(self.prod(sql), 0)

    def test_comment_lines_with_semicolons_still_pass(self):
        self.assertEqual(self.verdict("-- one; two, it's fine\nSELECT 1 -- three; four\n"), "allow")

    def test_quoted_semicolons_in_every_quoting_form_pass(self):
        for sql in [
            "SELECT $$;$$",
            "SELECT $q$ ; DELETE FROM users; $q$",
            "SELECT $a$ $b$; DROP TABLE t; $b$ $a$",
            "SELECT E'it\\'s; fine'",
            "SELECT 1 AS \"a;b\"",
            "SELECT 1 AS \"x\"\" ; DELETE FROM t; --\"",
            "SELECT 1 /* a /* nested; */ still; comment */",
            "SELECT 'a''; DELETE FROM t; --'",
        ]:
            with self.subTest(sql=sql):
                self.assertEqual(self.verdict(sql), "allow")

    # Every write and multi-statement case: still refused.
    def test_writes_and_second_statements_are_still_refused(self):
        for sql in [
            "DELETE FROM users",
            "SELECT 1; DELETE FROM users",
            "select 1;\nupdate users set plan = 'pro'",
            "WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x",
            "SELECT 'a'; DROP TABLE t",
            "SELECT \"a;b\"; TRUNCATE t",
            "SELECT 1 /* c */; INSERT INTO t VALUES (1)",
            "DO $$ BEGIN DELETE FROM t; END $$",
            "SELECT $1; DELETE FROM t",
            "SELECT dblink_exec('host=x', 'delete from users')",
        ]:
            with self.subTest(sql=sql):
                self.assertEqual(self.prod(sql), 2)

    def test_a_bridge_to_another_database_cannot_hide_behind_a_quoted_comment_marker(self):
        self.assertEqual(self.prod("SELECT '--', dblink_exec('host=x', 'delete from users')"), 2)

    # The bypasses a quote-aware scanner invites: each hides a write from a naive one.
    def test_a_write_after_a_comment_marker_inside_a_string_is_refused(self):
        for sql in [
            "SELECT '--'; DELETE FROM users",
            "SELECT '--', 1\n; DELETE FROM users",
            "SELECT '/*'; DELETE FROM t; SELECT '*/'",
            "SELECT \"--\"; DELETE FROM t",
        ]:
            with self.subTest(sql=sql):
                self.assertEqual(self.verdict(sql), "block")

    def test_dollar_quoted_bodies_cannot_hide_a_write(self):
        for sql in [
            "SELECT $a$ x $a$; DELETE FROM t",
            "SELECT $a$ x $b$; DELETE FROM t",  # unterminated: $b$ is not $a$
            "SELECT $$ x",
            "SELECT 1 AS x$y$; DELETE FROM t",  # $ inside an identifier is not a quote
            "SELECT 1 AS \u00e9$$; DELETE FROM t; SELECT 1 AS \u00e9$$",  # a letter past ASCII is part of a name
            "SELECT $\U0001f600$ ' $\U0001f600$; DELETE FROM t; SELECT 'x'",  # and may be part of a tag
            "SELECT 1$$'$$; DELETE FROM t; --'",  # after a number the $ may open a quote
            "SELECT $1$$'$$; DELETE FROM t; --'",
            "SELECT $a$x$a$$b$'$b$; DELETE FROM t; --'",  # and after a closing tag
        ]:
            with self.subTest(sql=sql):
                self.assertEqual(self.verdict(sql), "block")

    def test_a_line_comment_ends_at_a_carriage_return(self):
        self.assertEqual(self.verdict("SELECT 1 --\r; DELETE FROM t"), "block")

    def test_nested_comments_cannot_hide_a_write(self):
        for sql in [
            "SELECT 1 /* /* */ */; DELETE FROM t",
            "SELECT 1 /* a /* b */ DELETE FROM t",  # unterminated: depth 1 at the end
            "SELECT 1 /* x",
        ]:
            with self.subTest(sql=sql):
                self.assertEqual(self.verdict(sql), "block")

    def test_a_semicolon_in_an_identifier_does_not_hide_a_write(self):
        for sql in [
            "SELECT 1 AS \"a;\"; DELETE FROM t",
            "SELECT 1 AS \"a\"\"\"; DELETE FROM t",
            "SELECT 1 AS \"unterminated; DELETE FROM t",
        ]:
            with self.subTest(sql=sql):
                self.assertEqual(self.verdict(sql), "block")

    def test_backslash_quoting_cannot_hide_a_write(self):
        for sql in [
            "SELECT E'\\''; DELETE FROM t; --'",  # E-string: the string is one quote, then a write
            "SELECT E'\\\\'; DELETE FROM t",
            "SELECT '\\''; DELETE FROM t; --'",  # reads two ways under standard_conforming_strings
            "SELECT 'a\\'; SELECT 1",  # a backslash before a quote in a plain string: refused
            "SELECT 1 AS \u00e9E'\\'; DELETE FROM t; --'",  # the E ends a name, so the string is plain
        ]:
            with self.subTest(sql=sql):
                self.assertEqual(self.verdict(sql), "block")


class StatementsThatWriteBehindAReadVerb(unittest.TestCase):
    """EXPLAIN ANALYZE runs what it explains, SELECT ... INTO creates a table, and a locking
    clause takes row locks: each starts with a read verb."""

    def verdict(self, sql):
        return db_guard.classify(sql)[0]

    def test_explain_analyze_of_a_write_is_refused(self):
        for sql in [
            "EXPLAIN ANALYZE DELETE FROM users",
            "explain analyze update users set a = 1",
            "EXPLAIN ANALYZE VERBOSE INSERT INTO t VALUES (1)",
            "EXPLAIN VERBOSE ANALYZE DELETE FROM users",
            "EXPLAIN (ANALYZE) DELETE FROM users",
            "EXPLAIN (ANALYZE, BUFFERS) DELETE FROM users",
            "EXPLAIN (BUFFERS, ANALYZE) DELETE FROM users",
            "EXPLAIN (FORMAT JSON, ANALYZE true) DELETE FROM users",
            "EXPLAIN (ANALYZE on) DELETE FROM users",
            "EXPLAIN (ANALYZE 1) DELETE FROM users",
            "EXPLAIN (ANALYZE false) DELETE FROM users",  # does not run it; refused all the same
            "EXPLAIN (\"analyze\") DELETE FROM users",  # a quoted option name is the option
            "EXPLAIN (U&\"\\0061nalyze\") DELETE FROM users",
            "EXPLAIN\nANALYZE\nDELETE FROM users",
            "EXPLAIN /* c */ ANALYZE DELETE FROM users",
            "EXPLAIN ANALYZE CREATE TABLE t AS SELECT 1",
            "EXPLAIN ANALYZE EXECUTE some_plan",
            "EXPLAIN ANALYZE SELECT * INTO newt FROM users",
            "EXPLAIN ANALYZE SELECT * FROM users FOR UPDATE",
            "SELECT 1; EXPLAIN ANALYZE DELETE FROM users",
            "EXPLAIN (ANALYZE",  # an option list that never closes
            "EXPLAIN ANALYZE",  # nothing explained
            "EXPLAIN2; DELETE FROM t",
            "EXPLAIN\u00e9 x; DELETE FROM t",
        ]:
            with self.subTest(sql=sql):
                self.assertEqual(self.verdict(sql), "block")

    def test_explain_of_a_read_stays_a_read(self):
        for sql in [
            "EXPLAIN SELECT 1",
            "EXPLAIN ANALYZE SELECT count(*) FROM users",
            "EXPLAIN (ANALYZE, BUFFERS) SELECT count(*) FROM users",
            "EXPLAIN ANALYZE WITH a AS (SELECT 1) SELECT * FROM a",
            "EXPLAIN ANALYZE VALUES (1)",
            "EXPLAIN ANALYZE TABLE users",
            "EXPLAIN (FORMAT JSON) SELECT 1",
            "EXPLAIN DELETE FROM users",  # no ANALYZE: planned, never run
            "EXPLAIN SELECT 'analyze' FROM t",  # the word in a literal is not the option
        ]:
            with self.subTest(sql=sql):
                self.assertEqual(self.verdict(sql), "allow")

    def test_select_into_is_refused(self):
        for sql in [
            "SELECT * INTO newt FROM users",
            "select * into temp newt from users",
            "SELECT a, b INTO UNLOGGED newt FROM users",
            "WITH a AS (SELECT 1) SELECT * INTO newt FROM a",
            "(SELECT * INTO newt FROM users)",
            "SELECT 1; SELECT * INTO newt FROM users",
            "SELECT 'x' AS c INTO newt",
            "SELECT 1INTO newt",  # older Postgres ends the number there
        ]:
            with self.subTest(sql=sql):
                self.assertEqual(self.verdict(sql), "block")

    def test_the_word_into_in_a_literal_or_identifier_is_not_a_clause(self):
        for sql in [
            "SELECT 'insert into t' AS note",
            "SELECT 1 AS \"into\"",
            "SELECT $$ into $$",
            "SELECT 1 -- into newt",
            "SELECT intox FROM t",
            "SELECT step2into FROM t",
        ]:
            with self.subTest(sql=sql):
                self.assertEqual(self.verdict(sql), "allow")

    def test_a_locking_clause_is_refused(self):
        # Ruled a write: it takes row locks on production and makes writers wait; no read needs it.
        for sql in [
            "SELECT * FROM users FOR UPDATE",
            "SELECT * FROM users FOR NO KEY UPDATE",
            "SELECT * FROM users FOR SHARE",
            "SELECT * FROM users FOR KEY SHARE",
            "SELECT * FROM users WHERE id = 1 FOR UPDATE SKIP LOCKED",
            "WITH a AS (SELECT 1) SELECT * FROM users FOR\n  SHARE NOWAIT",
            "TABLE users FOR UPDATE",
            "SELECT * FROM t LIMIT 1FOR UPDATE",
        ]:
            with self.subTest(sql=sql):
                self.assertEqual(self.verdict(sql), "block")

    def test_plain_reads_stay_reads(self):
        for sql in [
            "TABLE users",
            "VALUES (1), (2)",
            "SHOW server_version",
            "SELECT 'for update' AS note",
            "SELECT count(*) FROM users WHERE note = 'x' -- for update",
            "SELECT format FROM t",
        ]:
            with self.subTest(sql=sql):
                self.assertEqual(self.verdict(sql), "allow")


if __name__ == "__main__":
    unittest.main()
