#!/usr/bin/env python3
"""PreToolUse gate for database calls.

Reads a Claude Code hook payload on stdin, classifies the SQL, and lets reads
through while BLOCKING anything that can change or destroy data. A blocked call
is meant to be brought to a human, shown as exact SQL, and re-run only after
they say yes.

TWO DESIGN RULES, both learned the hard way.

1. FAIL CLOSED. An unrecognised statement is treated as destructive, never as a
   read. This codebase has previously shipped a write gate that classified an
   unknown verb as a read and let it run unapproved. A gate that guesses
   "probably a read" is worse than no gate, because it is trusted.

2. BLOCK WITH EXIT 2, NOT WITH A JSON DECISION. `permissionDecision: "ask"` is
   not reliable: in a bypass-permissions session it is silently overridden and
   the call proceeds. `systemMessage` and `permissionDecisionReason` do not
   reach the model either. Exit 2 is the only channel that both stops the call
   and explains why. This was found by installing the gate, verifying it fired,
   and then discovering a destructive statement had executed anyway -- proving a
   gate FIRES is not proving it STOPS.

Escape hatch, deliberately awkward: set `DB_GUARD_CONFIRMED=1` for a single call
after a human has seen the exact SQL and approved it. An env var rather than
anything in the SQL, so it cannot be set from inside a query and does not
persist. A session cannot set it; when it is needed, a human runs the SQL.

PROD ONLY (SCRUM-339 amendment). A write through `run_sql` or
`run_sql_transaction` whose `branch_id` is a dev branch a HUMAN listed in
~/.config/datatorag/db-dev-targets.json, outside the repo, is allowed, and the
reason says so. This is how dev databases are meddled with: no psql is
needed for any database, since the MCP runs the SQL on the named branch. The SQL is still classified and the reason logged. A write with no
`branch_id` runs on the default branch, which is production, and keeps
needing the confirmation above, as does any branch nobody listed. The list is
an allowlist of dev branches rather than a test for "not the default branch"
because this hook cannot ask Neon which branch is the default, and a branch
it does not recognise must be treated as prod. See db_targets.py.
"""

import json
import os
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))  # for db_targets, which main() imports

# The SQL runners a listed dev branch may write through. Every other tool in
# ALWAYS_BLOCK_TOOLS stays blocked on any branch: deleting or resetting a
# branch is not a write to be waved through because the branch is dev.
DEV_BRANCH_WRITABLE = {
    "mcp__plugin_neon_neon__run_sql",
    "mcp__plugin_neon_neon__run_sql_transaction",
}

# Statements that let one database reach another. Refused on a dev branch.
RELAY_SQL = re.compile(
    r"\b(create\s+extension|alter\s+extension|dblink\w*|postgres_fdw|create\s+server|alter\s+server"
    r"|user\s+mapping|import\s+foreign\s+schema|create\s+foreign\s+table|create\s+subscription"
    r"|create\s+publication|pg_read_file|pg_ls_dir|lo_import|lo_export|copy\b[^;]*\bprogram)\b"
)

# Tools that are destructive by identity, whatever arguments they carry.
ALWAYS_BLOCK_TOOLS = {
    "mcp__plugin_neon_neon__delete_project",
    "mcp__plugin_neon_neon__delete_branch",
    "mcp__plugin_neon_neon__reset_from_parent",
    "mcp__plugin_neon_neon__prepare_database_migration",
    "mcp__plugin_neon_neon__complete_database_migration",
    "mcp__plugin_neon_neon__run_sql_transaction",
}

# Tools that only describe the project and carry no SQL: listing projects,
# branches, databases, tables, compute endpoints and operations. They change
# nothing; the guard used to refuse them because no SQL classified as
# unreadable, so a session could not even find which project or branch to
# query. Nothing that creates, deletes, resets, restores or updates belongs
# here, and neither does get_connection_string or list_credentials, which
# hand out secrets. A call to one of these that carries SQL anyway gets no
# pass from the name: its SQL is judged like any other.
DESCRIBE_ONLY_TOOLS = {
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
}
SQL_KEYS = ("sql", "query", "sql_statements")

READ_VERBS = {"select", "explain", "show", "table", "values"}

WRITE_VERBS = {
    "insert", "update", "delete", "merge", "upsert",
    "drop", "truncate", "alter", "create", "rename", "comment",
    "grant", "revoke", "vacuum", "analyze", "reindex", "cluster",
    "begin", "commit", "rollback", "savepoint",
    "copy", "call", "do", "set", "reset", "lock", "refresh",
}


# Postgres takes every character past ASCII as a letter of a name, and so of a dollar tag.
_IDENT = re.compile(r"[A-Za-z0-9_$]|[^\x00-\x7f]")
_DOLLAR_TAG = re.compile(r"\$((?:[A-Za-z_]|[^\x00-\x7f])(?:[A-Za-z0-9_]|[^\x00-\x7f])*)?\$")
_LINE_END = re.compile(r"[\r\n]")
_UNICODE_NAME = re.compile(r'[uU]&"')


class Unreadable(ValueError):
    """The SQL's quoting cannot be read one way only; the caller fails closed."""


def mask_sql(sql: str) -> str:
    """The SQL with every literal and comment masked, read the way Postgres reads it.

    Not two regexes and a split on every semicolon: read that way, a ';' inside a string is
    a second statement, and a '--' or '/*' inside a string hides the write that follows it.

    Masked: '...' (with '' doubling), E'...' (backslash escapes), $tag$...$tag$, -- to the
    end of the line (a carriage return ends it too), and /* */ comments, which nest. Each
    literal becomes '' and each comment a space, so a verb or a semicolon inside one cannot be
    read as code. A "quoted identifier" keeps its letters, digits and underscores (so a
    function called by a quoted name is still seen) and loses the rest (so "a;b" holds no
    semicolon). Raises Unreadable on anything unterminated, and on a
    backslash before a quote in a plain string, which reads two ways depending on
    standard_conforming_strings: where the two readings differ, the guard refuses. Raises too
    on U&"...", a name written in escapes, wherever it stands, a body's text included: its
    letters are not the name Postgres runs.
    """
    if _UNICODE_NAME.search(sql):
        raise Unreadable('a U&"..." name is written in escapes, so what it names is not shown')
    out = []
    i, n = 0, len(sql)
    literal_end = 0  # where the last dollar-quoted body ended
    while i < n:
        c = sql[i]
        nxt = sql[i + 1] if i + 1 < n else ""
        if c == "-" and nxt == "-":
            end = _LINE_END.search(sql, i)
            i = end.start() if end else n
            out.append(" ")
        elif c == "/" and nxt == "*":
            depth, i = 1, i + 2
            while depth:
                if i >= n:
                    raise Unreadable("a /* comment is never closed")
                if sql.startswith("/*", i):
                    depth, i = depth + 1, i + 2
                elif sql.startswith("*/", i):
                    depth, i = depth - 1, i + 2
                else:
                    i += 1
            out.append(" ")
        elif c == "'":
            prev = sql[i - 1] if i else ""
            before = sql[i - 2] if i > 1 else ""
            escaped = prev in ("e", "E") and not _IDENT.match(before or " ")
            i += 1
            while True:
                if i >= n:
                    raise Unreadable("a quoted string is never closed")
                ch = sql[i]
                if escaped and ch == "\\":
                    i += 2
                elif ch == "\\" and i + 1 < n and sql[i + 1] == "'":
                    raise Unreadable("a backslash before a quote in a plain string reads two ways")
                elif ch == "'":
                    if i + 1 < n and sql[i + 1] == "'":
                        i += 2
                    else:
                        i += 1
                        break
                else:
                    i += 1
            out.append("''")
        elif c == '"':
            i += 1
            name = []
            while True:
                if i >= n:
                    raise Unreadable("a quoted identifier is never closed")
                if sql[i] == '"':
                    if i + 1 < n and sql[i + 1] == '"':
                        name.append("_")
                        i += 2
                        continue
                    i += 1
                    break
                name.append(sql[i] if re.match(r"[A-Za-z0-9_]", sql[i]) else "_")
                i += 1
            out.append('"' + "".join(name) + '"')
        elif c == "$" and i and _IDENT.match(sql[i - 1]):
            # Part of a name, unless what stands before it cannot be one: a number, a
            # parameter, or a closing tag. There Postgres may open a quote.
            start = i
            while start > literal_end and _IDENT.match(sql[start - 1]):
                start -= 1
            if start == i or re.match(r"\$?[0-9]", sql[start:i]):
                raise Unreadable("a $ right after a number or a dollar-quoted body reads two ways")
            out.append(c)
            i += 1
        elif c == "$":
            tag = _DOLLAR_TAG.match(sql, i)
            if not tag:  # $1, a parameter, or a lone $
                out.append(c)
                i += 1
                continue
            close = sql.find(tag.group(0), tag.end())
            if close < 0:
                raise Unreadable(f"a dollar-quoted body {tag.group(0)} is never closed")
            i = literal_end = close + len(tag.group(0))
            out.append("''")
        else:
            out.append(c)
            i += 1
    return "".join(out)


# Verbs a statement run by EXPLAIN ANALYZE may begin with: it is executed, so it must be a read.
PLAIN_READ_VERBS = {"select", "values", "table", "with"}
# A clause may follow a number with no space between them ("1into"); a name may not hold it.
_CLAUSE_START = r"(?:\b|(?<![\w$])[0-9][\w.]*?)"
_INTO = re.compile(_CLAUSE_START + r"into\b")
_LOCKING = re.compile(_CLAUSE_START + r"for\s+(?:no\s+key\s+update|key\s+share|update|share)\b")
_QUOTED_IDENT = re.compile(r'"[^"]*"')
_EXPLAIN_BARE = re.compile(r"\s*(analyze|analyse|verbose)\b")


def hidden_write(stmt: str, verb: str):
    """Why a statement that begins with a read verb is not a read, or None. `stmt` is masked and
    lowercased, so a word inside a literal, a quoted identifier or a comment is already gone.

    - SELECT ... INTO creates a table.
    - A locking clause (FOR UPDATE, FOR NO KEY UPDATE, FOR SHARE, FOR KEY SHARE) takes row locks
      on production and makes writers wait. Ruled a write: no read needs it.
    - EXPLAIN ANALYZE runs what it explains. With ANALYZE in either form (the bare word, or the
      option list, any order, any value: `ANALYZE false` is refused too, the simple rule) the
      explained statement must itself be a plain read. A quoted name in the option list is
      refused: Postgres reads "analyze" there as the option. EXPLAIN without ANALYZE plans and
      never runs, so it stays a read whatever it explains.

    Out of scope, as before: a function call that writes (SELECT some_function()). The guard
    reads statements, not function bodies.
    """
    if verb in PLAIN_READ_VERBS:
        stmt = _QUOTED_IDENT.sub('"q"', stmt)  # a column named "into" or "for update" is a name
        if _INTO.search(stmt):
            return "SELECT ... INTO creates a table"
        if _LOCKING.search(stmt):
            return "a locking clause (FOR UPDATE / FOR SHARE) takes row locks"
        return None
    if verb != "explain":
        return None
    head = re.match(r"[\(\s]*explain\b", stmt)
    if not head:
        return "EXPLAIN runs into the text after it"
    rest = stmt[head.end():]
    analyze = False
    if rest.lstrip().startswith("("):
        rest = rest.lstrip()
        close = rest.find(")")
        if close < 0:
            return "EXPLAIN with an option list that never closes"
        if '"' in rest[1:close]:
            return "EXPLAIN with a quoted name in its option list"
        analyze = bool(re.search(r"\banaly[sz]e\b", rest[1:close]))
        rest = rest[close + 1:]
    else:
        while True:
            word = _EXPLAIN_BARE.match(rest)
            if not word:
                break
            analyze = analyze or word.group(1) != "verbose"
            rest = rest[word.end():]
    inner = re.match(r"[\(\s]*([a-z_]+)", rest)
    if not inner:
        return "EXPLAIN with no statement that can be read after it"
    if not analyze:
        return None
    if inner.group(1) not in PLAIN_READ_VERBS:
        return f"EXPLAIN ANALYZE runs the statement it explains, and that one begins with {inner.group(1).upper()}"
    why = hidden_write(rest, inner.group(1))
    return f"EXPLAIN ANALYZE runs the statement it explains: {why}" if why else None


def strip_comments_anywhere(sql: str) -> str:
    """Comments removed without regard to quotes, so inside a DO body too. Only for the
    relay rule, beside the other two readings; never to decide what is a statement."""
    sql = re.sub(r"/\*.*?\*/", " ", sql, flags=re.S)
    return re.sub(r"--[^\r\n]*", " ", sql)


def classify(sql: str):
    """Return (decision, reason). decision is 'allow' or 'block'."""
    if not sql or not sql.strip():
        return "block", "empty or unreadable SQL: cannot classify, so treating as destructive"

    try:
        cleaned = mask_sql(sql)
    except Unreadable as exc:
        return "block", f"{exc}: cannot classify, so treating as destructive"
    lowered = cleaned.lower()

    # A CTE can carry a data-modifying statement:
    #   WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x
    # The leading verb is WITH, so verb-matching alone would call this a read.
    if re.search(r"\bwith\b", lowered) and re.search(
        r"\b(insert|update|delete|merge)\b", lowered
    ):
        return "block", "CTE contains a data-modifying statement (INSERT/UPDATE/DELETE/MERGE)"

    # Classify every statement, not just the first: a read can be followed by a write.
    statements = [s.strip() for s in cleaned.split(";") if s.strip()]
    if not statements:
        return "block", "no parseable statement, treating as destructive"

    for stmt in statements:
        match = re.match(r"[\(\s]*([a-zA-Z_]+)", stmt)
        if not match:
            return "block", f"could not read a leading verb from: {stmt[:60]!r}"
        verb = match.group(1).lower()

        if verb in WRITE_VERBS:
            return "block", f"statement begins with {verb.upper()}, and this can change or destroy data"
        if verb != "with" and verb not in READ_VERBS:
            return "block", f"unrecognised statement verb {verb.upper()!r}, failing closed"
        # A read verb is not yet a read (the data-modifying CTE is caught above).
        why = hidden_write(stmt.lower(), verb)
        if why:
            return "block", f"{why}, and this can change data or lock rows"

    return "allow", f"read-only ({len(statements)} statement(s))"


def allow(reason: str) -> None:
    print(
        json.dumps(
            {
                "hookSpecificOutput": {
                    "hookEventName": "PreToolUse",
                    "permissionDecision": "allow",
                    "permissionDecisionReason": f"db-guard: {reason}",
                }
            }
        )
    )


def block(reason: str) -> None:
    sys.stderr.write(
        "DB GUARD: BLOCKED. This statement can change or destroy data:\n"
        f"  {reason}\n"
        "Destructive database calls require explicit human confirmation. Show the exact "
        "SQL, get an approval, then re-run that single call with DB_GUARD_CONFIRMED=1.\n"
    )
    sys.exit(2)


def main() -> int:
    try:
        payload = json.load(sys.stdin)
    except Exception as exc:  # noqa: BLE001 - a malformed payload must not open the gate
        block(f"could not parse the hook payload ({exc}), failing closed")

    if os.environ.get("DB_GUARD_CONFIRMED") == "1":
        allow("explicitly confirmed for this call (DB_GUARD_CONFIRMED=1)")
        return 0

    # Anything but an object is unreadable. Without this a payload like `[]`
    # raised on .get, exited 1, and exit 1 is a NON-blocking error.
    if not isinstance(payload, dict):
        block("the hook payload is not an object, failing closed")
    tool = payload.get("tool_name", "")
    tool_input = payload.get("tool_input") or {}
    if not isinstance(tool_input, dict):
        block("the tool input is not an object, failing closed")

    # Here and not at the top of the file: an import that fails there exits 1, which lets
    # the call run. Here guarded_main() refuses it.
    import db_targets

    # The Neon MCP's own schema names it `branch_id` (additionalProperties:
    # false). A call carrying a second spelling is refused, so two keys can
    # never disagree about which branch the SQL runs on.
    if any(k in tool_input for k in ("branchId", "BranchId", "branch")):
        block("the call names its branch in a key the Neon MCP does not read, failing closed")
    branch = tool_input.get("branch_id")
    # EXACT match: the value checked is the value Neon receives.
    dev_branch = (
        isinstance(branch, str)
        and tool in DEV_BRANCH_WRITABLE
        and branch in db_targets.load()["neon_branch_ids"]
    )

    if tool in ALWAYS_BLOCK_TOOLS and not dev_branch:
        block(f"{tool} is destructive by identity, whatever it is passed")

    if tool in DESCRIBE_ONLY_TOOLS and not any(k in tool_input for k in SQL_KEYS):
        allow(f"{tool} only describes the project; it carries no SQL and changes nothing")
        return 0

    sql = next((tool_input[k] for k in SQL_KEYS if tool_input.get(k)), "")
    if isinstance(sql, list):  # run_sql_transaction passes a list
        sql = ";\n".join(str(s) for s in sql)

    # A BRIDGE TO ANOTHER DATABASE needs a human on EVERY branch. `SELECT
    # dblink_exec(...)` classifies as a read, so it was allowed on prod as
    # well as on a dev branch; and on a listed dev branch the extension and
    # the foreign server it needs would otherwise run unasked, which made the
    # "nothing relays to prod" claim in db_targets.py false (security review,
    # SCRUM-339). Checked before the read allowance for that reason. Read
    # three ways, and refused if any of them matches: raw, so a name behind a
    # quoted comment marker is seen; masked, so a comment between two words is
    # not a disguise; and with comments removed everywhere, for the same inside
    # a DO body, which the masked reading does not show. A name a body builds
    # from pieces at run time is still not seen. SQL that cannot be read is
    # refused on a dev branch too.
    text = str(sql)
    try:
        readings = [text, mask_sql(text), strip_comments_anywhere(text)]
    except Unreadable as exc:
        block(f"{exc}: cannot classify, so treating as destructive")
    if any(RELAY_SQL.search(reading.lower()) for reading in readings):
        block("extensions, foreign servers, dblink and server-side file access can reach beyond this database, so they need a human")

    decision, reason = classify(str(sql))
    if decision == "allow":
        allow(reason)
    elif dev_branch:
        if not str(sql).strip():
            block("empty or unreadable SQL on a dev branch, failing closed")
        allow(f"write on dev branch {branch}, listed in the dev-branch allowlist ({reason})")
    else:
        block(reason)
    return 0


def guarded_main() -> int:
    """main(), with an error of the guard's own refused: any exit code but 2 lets the call run."""
    try:
        return main()
    except Exception as exc:  # noqa: BLE001 - whatever it is, it must not open the gate
        block(f"the guard itself failed ({type(exc).__name__}), failing closed")


if __name__ == "__main__":
    sys.exit(guarded_main())
