#!/usr/bin/env bash
# The pre-merge gate: what a pull request must pass, and what a person runs
# before a push. One script, so the two cannot drift apart.
#
#   scripts/gate.sh [<base>]      # default base: refs/remotes/origin/main
#   scripts/gate.sh --self-test   # prove the path table still classifies
#   scripts/gate.sh --surfaces <base>   # only print the surfaces the range
#                                       # selects; the image build reads this
#   scripts/gate.sh --phase <name> <command...>   # run one command under the
#                                       # limits below; the self-test uses it
#
# What it does:
#   1. Ancestry: <base> must be an ancestor of HEAD. A branch that has fallen
#      behind is tested against a tree that is not the one it would merge into.
#   2. Maps every changed path to a surface (the table in classify_path).
#   3. Checks that every repo path the skills, READMEs and CLAUDE.md files
#      name exists (scripts/doc-paths-check.mjs). Every run, whatever changed:
#      it reads the whole tree in well under a second, and a doc change selects
#      no surface. Likewise that the gateway reads no process.env outside
#      packages/config and a short exempt list (scripts/env-reads-check.mjs).
#   4. Runs typecheck and tests for the surfaces that changed, and nothing for
#      a change that touches no surface.
#   5. For the gateway, fails when a test did not run. The database-backed
#      suites start their own Postgres in Docker; the gate sets
#      GATE_REQUIRE_DB=1, so with no Docker daemon they fail and say so
#      instead of skipping. To get a database: start Docker, run the gate
#      again. Any other skipped test fails scripts/skipped-tests-check.mjs
#      unless its suite is named there, with the reason, in EXPECTED_SKIPS.
#
# Limits. A long command (the packages build, the typecheck, the gateway
# tests, a plugin's build and tests, the canary test) runs as a phase with two
# limits, because a command that hangs prints nothing and never ends, and a
# person waiting on the gate would otherwise get no result at all:
#   - a stall limit: the longest it may go without printing anything
#   - a budget: the longest it may run
# Past either one the gate stops the phase (its process group, and every
# process under it, TERM and then KILL), checks that nothing is left, prints
# one fixed line, and exits 124:
#   gate: FAILED: STALLED in "gateway: tests" (no output for 5 minutes)
#   gate: FAILED: TIMED OUT in "gateway: tests" (budget 20 minutes)
# Before it stops the phase it writes what the phase was doing into a file
# in the temporary directory (its processes and their states, what they had
# open, and on macOS a sample of the stacks of its node processes), and a
# second line gives the path. That file is the only record of what a hung
# phase was waiting on, and it stays on the machine: it is not printed.
# Writing it gets fifteen seconds; a tool in it that blocks is stopped, the
# record says it was cut short, and the phase is stopped all the same. The
# sample is written beside the record and folded into it, so nothing else
# is left in the temporary directory.
# A phase that fails by itself keeps its own exit status. Each limit is a
# whole number of seconds from 1 to 999999 with no leading zero; anything
# else is refused when the gate starts, with a line that names the variable
# (--surfaces runs no phase and does not read them):
#   GATE_STALL_SECONDS             300   silence allowed in a phase that
#                                        prints as it goes. The gateway tests
#                                        print after every file, and the
#                                        longest silence in a full run is
#                                        about half a minute
#   GATE_BUDGET_SECONDS            600   the packages build, a plugin's build,
#                                        a plugin's tests, the canary test,
#                                        and --phase. Each takes under a minute
#   GATE_TYPECHECK_BUDGET_SECONDS  600   the typecheck. It prints nothing until
#                                        it ends, so it has a budget and no
#                                        stall limit. It takes about a minute
#   GATE_TESTS_BUDGET_SECONDS      1200  the gateway tests. A full run takes
#                                        six to ten minutes
#   GATE_DOCKER_SECONDS            30    `docker info`, asked before the
#                                        gateway's phases. A daemon that is up
#                                        answers in a second or two, and one
#                                        that is down refuses at once; one
#                                        that is stuck does neither. Past the
#                                        limit the gate also prints
#                                        gate: FAILED: Docker did not answer `docker info` in 30 seconds.
# A phase reads its input from /dev/null and writes through a pipe, so the
# tools in it print as they do in CI, whether or not the gate has a terminal.
# The gate also stops the running phase when it is itself interrupted or
# terminated. A gate killed with KILL cannot: its phase goes on running.
# The runner is in scripts/lib/phase.sh, which this script reads from beside
# itself and cannot run without.
#
# What it does NOT do, so a pass is not read as more than it is:
#   - the security review and the leak scan. Those run on the whole range,
#     never filtered by path, and they are separate steps.
#   - the production build.
#   - the pattern check. It is advisory by decision and has its own hook.
#   - the suites named in EXPECTED_SKIPS (scripts/skipped-tests-check.mjs):
#     those gated on a live registry, a running server or a running plugin.
#     They report as skipped, and skipped is not passed.
#
# A path the table does not know selects EVERYTHING. A new top-level directory
# must not be able to slip through as "not a surface".
set -euo pipefail

# Names no real host and carries no credential: .invalid never resolves. It
# is deliberately not shaped like a database address, so the leak scan's rule
# for connection strings has nothing to object to. See run_gateway.
PLACEHOLDER_DATABASE_URL="unset://database.invalid/unset"

# Where this script really is: the name it was run by may be a link to it,
# and the directory it was run from may be anywhere.
GATE_FILE="${BASH_SOURCE[0]}"
while [ -L "$GATE_FILE" ]; do
  GATE_LINK="$(readlink "$GATE_FILE")"
  case "$GATE_LINK" in
    /*) GATE_FILE="$GATE_LINK" ;;
    *) GATE_FILE="$(dirname "$GATE_FILE")/$GATE_LINK" ;;
  esac
done
GATE_DIR="$(cd "$(dirname "$GATE_FILE")" && pwd)"
REPO_ROOT="$(cd "$GATE_DIR/.." && pwd)"

# The phase runner (run_phase, the limits, and what stops a phase when the
# gate is interrupted) is a file of its own, beside this one.
if [ ! -f "$GATE_DIR/lib/phase.sh" ]; then
  echo "gate: FAILED. $GATE_DIR/lib/phase.sh is missing. It is the gate's phase runner, and the gate cannot run without it." >&2
  exit 2
fi
# shellcheck source=scripts/lib/phase.sh
. "$GATE_DIR/lib/phase.sh"

# The plugins: every directory under plugins/ that carries a plugin
# manifest, read from the tree being tested, so a new plugin is a surface
# without an edit here. Sorted, so the order is the same everywhere.
plugin_slugs() {
  local manifest slug
  for manifest in "$REPO_ROOT"/plugins/*/datatorag.json; do
    [ -f "$manifest" ] || continue
    slug="${manifest%/datatorag.json}"
    echo "${slug##*/}"
  done | LC_ALL=C sort
}
PLUGINS="$(plugin_slugs | tr '\n' ' ' | sed 's/ $//')"

is_plugin() {
  case "$1" in ""|*[[:space:]]*) return 1 ;; esac # one name, never two
  case " $PLUGINS " in *" $1 "*) return 0 ;; esac
  return 1
}

# One line per changed path on stdin; one surface per line on stdout.
#   gateway  typecheck and tests of apps/gateway
#   scripts  the self-tests of the scripts in scripts/
#   canary   the test of the do-nothing container in docker/canary
#   <slug>   one per plugin in $PLUGINS: its build and tests. A plugin path
#            selects its own row AND the gateway: the plugins ship inside the
#            gateway's image, so a plugin change is a gateway change wherever
#            an image is decided. A path under plugins/ that names no plugin
#            directory is unknown, and selects everything
#   none     nothing this gate has tests for: documentation, agent guidance,
#            and tools/, which has no suite of its own
#   all      unknown, or a file every surface depends on
classify_path() {
  case "$1" in
    docker/canary/*) echo canary ;; # before docker/*, which is the gateway's
    plugins/*/*)
      local slug="${1#plugins/}"
      slug="${slug%%/*}"
      if is_plugin "$slug"; then echo "$slug"; else echo all; fi
      ;;
    apps/gateway/*|packages/*|docker/*) echo gateway ;;
    scripts/*) echo scripts ;;
    registry/*) echo scripts ;; # its files are checked by the scripts' tests
    .github/*) echo all ;;
    package.json|pnpm-lock.yaml|pnpm-workspace.yaml|turbo.json|tsconfig.base.json|.npmrc) echo all ;;
    .env.example) echo gateway ;; # a gateway test reads it
    docs/*|.claude/*|tools/*|README.md|CLAUDE.md|LICENSE|.gitignore) echo none ;;
    *) echo all ;;
  esac
}

surfaces_for() {
  local path surface want_gateway=0 want_scripts=0 want_canary=0 want_plugins=" " p
  while IFS= read -r path; do
    [ -n "$path" ] || continue
    surface=$(classify_path "$path")
    case "$surface" in
      gateway) want_gateway=1 ;;
      scripts) want_scripts=1 ;;
      canary) want_canary=1 ;;
      all) want_gateway=1; want_scripts=1; want_canary=1; want_plugins=" $PLUGINS " ;;
      none) ;;
      *) want_gateway=1; want_plugins="$want_plugins$surface " ;;
    esac
  done
  [ "$want_gateway" = 1 ] && echo gateway
  [ "$want_scripts" = 1 ] && echo scripts
  [ "$want_canary" = 1 ] && echo canary
  for p in $PLUGINS; do
    case "$want_plugins" in *" $p "*) echo "$p" ;; esac
  done
  return 0
}

self_test() {
  local failed=0
  expect() { # <description> <expected surfaces, space separated> <paths...>
    local what="$1" want="$2" got
    shift 2
    got=$(printf '%s\n' "$@" | surfaces_for | tr '\n' ' ' | sed 's/ $//')
    if [ "$got" != "$want" ]; then
      echo "gate self-test FAILED: $what: wanted '$want', got '$got'"
      failed=1
    fi
  }
  # The plugin list is read from the tree. An empty one (the glob ran
  # somewhere else) would quietly drop every plugin's tests.
  local all="gateway scripts canary $PLUGINS" slug
  if [ -z "$PLUGINS" ]; then
    echo "gate self-test FAILED: no plugin directory found under $REPO_ROOT/plugins"
    failed=1
  fi
  for slug in $PLUGINS; do
    expect "the $slug plugin selects its own tests and the gateway" "gateway $slug" "plugins/$slug/src/index.ts"
  done
  expect "a gateway source file" "gateway" "apps/gateway/src/gateway/health.ts"
  expect "gateway content is the gateway" "gateway" "apps/gateway/content/docs/gmail.md"
  expect "a shared package" "gateway" "packages/db/src/index.ts"
  expect "the compose file" "gateway" "docker/docker-compose.prod.yml"
  expect "a script" "scripts" "scripts/gate.sh"
  expect "the phase runner this script reads is a script too" "scripts" "scripts/lib/phase.sh"
  expect "a registry change file is checked by the scripts' tests" "scripts" "registry/2026-10-13-example.sql"
  expect "the canary is its own surface, not the gateway's" "canary" "docker/canary/server.mjs"
  expect "the canary beside the compose file selects both" "gateway canary" "docker/canary/Dockerfile" "docker/docker-compose.prod.yml"
  expect "documentation only" "" "docs/architecture/x.md" ".claude/skills/deploy/SKILL.md" "README.md"
  expect "the example env file is read by a gateway test" "gateway" ".env.example"
  expect "a file moved out of the gateway still names where it was" "gateway" "apps/gateway/src/guard.test.ts" "docs/guard.test.ts"
  expect "documentation beside code still selects the code" "gateway" "docs/x.md" "apps/gateway/server.ts"
  expect "the lockfile selects everything" "$all" "pnpm-lock.yaml"
  expect "a workflow selects everything" "$all" ".github/workflows/ci.yml"
  # The known-bad cases: a path nobody listed must never come out as nothing.
  expect "an unknown top-level directory selects everything" "$all" "services/new-thing/src/index.ts"
  expect "a plugin directory that does not exist selects everything" "$all" "plugins/new-thing/src/index.ts"
  expect "a file directly under plugins/ selects everything" "$all" "plugins/README.md"
  expect "a directory whose name holds two plugins' names selects everything" "$all" "plugins/gws-mcp notion-mcp/x.ts"
  expect "a plugin selects its own tests and the gateway" "gateway gws-mcp" "plugins/gws-mcp/src/tools/gmail.ts"
  expect "the other plugin does not run the first one's tests" "gateway atlassian-mcp" "plugins/atlassian-mcp/src/index.ts"
  expect "the Notion plugin selects its own tests and the gateway, no other plugin's" "gateway notion-mcp" "plugins/notion-mcp/src/notion-client.ts"
  expect "the Brevo plugin selects its own tests and the gateway, no other plugin's" "gateway brevo-mcp" "plugins/brevo-mcp/src/brevo-client.ts"
  expect "the Slack plugin selects its own tests and the gateway, no other plugin's" "gateway slack-mcp" "plugins/slack-mcp/src/slack-client.ts"
  expect "the PostHog plugin selects its own tests and the gateway, no other plugin's" "gateway posthog-mcp" "plugins/posthog-mcp/src/posthog-client.ts"
  expect "two plugins select both, and the gateway once" "gateway gws-mcp notion-mcp" "plugins/gws-mcp/src/index.ts" "plugins/notion-mcp/README.md"
  expect "a plugin's documentation is still the plugin" "gateway gws-mcp" "plugins/gws-mcp/README.md"
  expect "an unknown root file selects everything" "$all" "Makefile"
  expect "a path that only looks like docs selects everything" "$all" "docs-private/x.md"
  # The gateway run must ask for the database suites and must check what
  # skipped. Either one dropped from run_gateway and a skip passes again.
  local body
  body="$(declare -f run_gateway)$(declare -f gateway_tests)"
  case "$body" in
    *"--reporter=json"*"gateway_tests \$reporters"*"skipped-tests-check.mjs"*"GATE_REQUIRE_DB=1 "*"vitest run \"\$@\""*) ;;
    *)
      echo "gate self-test FAILED: run_gateway no longer sets GATE_REQUIRE_DB=1 on the test run and checks its report for skipped tests"
      failed=1
      ;;
  esac
  # Docker must be asked under its limit, and the gateway's phases must run
  # under theirs.
  case "$body$(declare -f check_docker)" in
    *"check_docker"*"run_phase \"gateway: build the packages it imports\""*"run_phase \"gateway: typecheck\""*"run_phase \"gateway: tests\""*"run_phase \"gateway: is Docker answering\""*) ;;
    *)
      echo "gate self-test FAILED: run_gateway no longer asks Docker and runs each of its phases under the limits"
      failed=1
      ;;
  esac

  say() { # <description> <expected> <actual>
    if [ "$3" != "$2" ]; then
      echo "gate self-test FAILED: $1: wanted '$2', got '$3'"
      failed=1
    fi
  }
  say "a whole number of minutes reads as minutes" "5 minutes" "$(say_duration 300)"
  say "one minute is singular" "1 minute" "$(say_duration 60)"
  say "anything else reads as seconds" "90 seconds" "$(say_duration 90)"
  say "one second is singular" "1 second" "$(say_duration 1)"

  # The limits, on fake phases with limits of a few seconds. Each fake
  # prints its own pid and the pid of a child it puts in another process
  # group, so "nothing survives" is checked on both.
  local gate="$REPO_ROOT/scripts/gate.sh" scratch out err status pid tries left
  scratch="$(mktemp -d "${TMPDIR:-/tmp}/gate-self-test.XXXXXX")"
  # Everything below, and every gate it starts, gets a temporary directory
  # of its own. What a phase leaves behind is then looked for there and
  # nowhere else, so another gate running on this machine at the same moment
  # cannot make this one fail, and nobody's file is touched.
  mkdir "$scratch/tmp"
  export TMPDIR="$scratch/tmp"
  : > "$scratch/began"
  phase() { # <stall> <budget> <name> <bash source>; sets out, err, status
    status=0
    GATE_STALL_SECONDS="$1" GATE_BUDGET_SECONDS="$2" bash "$gate" --phase "$3" bash -c "$4" \
      > "$scratch/out" 2> "$scratch/err" || status=$?
    out="$(cat "$scratch/out")"
    err="$(cat "$scratch/err")"
  }
  has_line() { # <description> <text> <line>
    if ! printf '%s\n' "$2" | grep -qxF -- "$3"; then
      echo "gate self-test FAILED: $1: no line '$3' in: $2"
      failed=1
    fi
  }
  none_left() { # <description> <text holding "pid <n>" lines>
    tries=0
    while :; do
      left=""
      for pid in $(printf '%s\n' "$2" | sed -n 's/^pid \([0-9][0-9]*\)$/\1/p'); do
        ! kill -0 "$pid" 2>/dev/null || left="$left $pid"
      done
      [ -n "$left" ] && [ "$tries" -lt 10 ] || break
      sleep 0.2
      tries=$((tries + 1))
    done
    if [ -n "$left" ]; then
      echo "gate self-test FAILED: $1: still running:$left"
      failed=1
      # shellcheck disable=SC2086
      kill -KILL $left 2>/dev/null || true
    fi
    case "$2" in
      *"pid "*"pid "*) ;;
      *)
        echo "gate self-test FAILED: $1: the fake phase did not print its two pids, so nothing was checked"
        failed=1
        ;;
    esac
  }
  local fake='set -m; sleep 300 & echo "pid $!"; set +m; echo "pid $$"; '
  # The file a stopped phase leaves: where the gate says it is, naming the
  # phase's own process. Removed here, so a self-test leaves nothing.
  local record
  left_a_record() { # <description> <phase name>
    record="$(printf '%s\n' "$out" | sed -n "s/^gate: what \"$2\" was doing when it was stopped is in //p")"
    pid="$(printf '%s\n' "$out" | sed -n 's/^pid \([0-9][0-9]*\)$/\1/p' | tail -1)"
    if [ -z "$record" ] || ! grep -q "^ *$pid " "$record"; then
      echo "gate self-test FAILED: $1: no record of the stopped phase that lists its process $pid: ${record:-no path printed}"
      failed=1
    fi
  }

  # This one also starts a node process, which is what gets sampled.
  phase 2 60 "fake: stalls" "node -e 'setInterval(() => {}, 1000)' & echo \"pid \$!\"; ${fake}sleep 300"
  say "a phase that prints and then goes quiet fails with 124" 124 "$status"
  has_line "a phase that prints and then goes quiet is named" "$out" 'gate: FAILED: STALLED in "fake: stalls" (no output for 2 seconds)'
  none_left "a stalled phase is stopped, its child in another group too" "$out"
  left_a_record "a stalled phase" "fake: stalls"
  if command -v sample > /dev/null 2>&1 && ! grep -q "Call graph" "${record:-/dev/null}"; then
    echo "gate self-test FAILED: a stalled phase: its record has no sample of the node process"
    failed=1
  fi
  [ -z "$record" ] || rm -f "$record"
  # Told where to write, the sample command keeps no report of its own in
  # /tmp, which is where it puts one whatever TMPDIR says. A report made
  # since this self-test began that names the fake's node process (the first
  # pid it printed) would be this run's; anybody else's is not looked at.
  pid="$(printf '%s\n' "$out" | sed -n 's/^pid \([0-9][0-9]*\)$/\1/p' | sed -n 1p)"
  if [ -n "$pid" ] && [ -n "$(find /tmp/ -maxdepth 1 -name 'node_*.sample.txt' -newer "$scratch/began" \
    -exec grep -l "node \[$pid\]" {} + 2>/dev/null || true)" ]; then
    echo "gate self-test FAILED: a stalled phase: the sample command left a report of its own in /tmp for process $pid"
    failed=1
  fi

  phase 60 2 "fake: runs long" "${fake}while :; do echo tick; sleep 0.2; done"
  say "a phase that keeps printing past its budget fails with 124" 124 "$status"
  has_line "a phase that keeps printing past its budget is named" "$out" 'gate: FAILED: TIMED OUT in "fake: runs long" (budget 2 seconds)'
  none_left "a phase past its budget is stopped, its child in another group too" "$out"
  left_a_record "a phase past its budget" "fake: runs long"
  [ -z "$record" ] || rm -f "$record"

  # Writing the record must not be able to hold the gate up. Here it never
  # returns, and is given one second. Run in this shell's own copy of the
  # functions, in the background and then waited for, never inside $( ) or
  # on the left of ||: bash turns "exit on error" off in both, and the
  # runner is to be run with it on, as the gate runs it.
  local began=$SECONDS
  status=0
  (
    CAPTURE_SECONDS=1
    capture_phase() {
      sleep 300 &
      echo "$!" > "$scratch/capture-pid"
      wait
    }
    run_phase "fake: its record hangs" 1 60 bash -c "${fake}sleep 300"
  ) > "$scratch/out" 2> "$scratch/err" &
  wait $! || status=$?
  out="$(cat "$scratch/out")"
  say "a phase whose record hangs still fails with 124" 124 "$status"
  has_line "a phase whose record hangs is still named" "$out" 'gate: FAILED: STALLED in "fake: its record hangs" (no output for 1 second)'
  has_line "a record that was given up says so" "$out" 'gate: that record was cut short: writing it took more than 1 second.'
  none_left "a phase whose record hangs is stopped all the same" "$out"
  none_left "what was writing the record is stopped too" "pid $(cat "$scratch/capture-pid" 2>/dev/null)
pid $(cat "$scratch/capture-pid" 2>/dev/null)"
  if [ $((SECONDS - began)) -ge 20 ]; then
    echo "gate self-test FAILED: a phase whose record hangs was stopped only after $((SECONDS - began)) seconds"
    failed=1
  fi
  record="$(printf '%s\n' "$out" | sed -n 's/^gate: what "fake: its record hangs" was doing when it was stopped is in //p')"
  if [ -z "$record" ] || ! grep -q "cut short" "$record"; then
    echo "gate self-test FAILED: a record that was given up does not say so inside: ${record:-no path printed}"
    failed=1
  fi
  [ -z "$record" ] || rm -f "$record"

  # A phase that reaches a limit and then ends by itself while its record is
  # being written is not signaled: its leader's pid is no longer the phase.
  # It keeps its own exit status, and no record of it is kept.
  status=0
  (
    capture_phase() { sleep 2; }
    run_phase "fake: ends by itself at the limit" 1 60 bash -c 'echo started; sleep 2.5; exit 5'
  ) > "$scratch/out" 2> "$scratch/err" &
  wait $! || status=$?
  out="$(cat "$scratch/out")"
  say "a phase that ends by itself while its record is written keeps its own exit status" 5 "$status"
  case "$out" in
    *"gate: FAILED"*|*"was doing when it was stopped"*)
      echo "gate self-test FAILED: a phase that ended by itself was reported as stopped: $out"
      failed=1
      ;;
  esac

  # A pid counts as still running only with the start time it was listed
  # with: the same pid with another start time is another process.
  say "a listed process is still running" "$$" "$(still_running "" "$(tree_born "$$" | grep "^$$ ")")"
  say "the same pid with another start time is not the listed process" "" "$(still_running "" "$$ Thu Jan 1 00:00:00 1970")"

  # Docker is asked under a limit of its own. A `docker` that never answers
  # is stopped, and the gate says how long it waited; one that refuses is
  # reported at once, as before. The fakes are first on PATH for these two
  # only.
  mkdir "$scratch/stuck" "$scratch/down"
  printf '#!/bin/sh\necho "$$" > "%s"\nexec sleep 300\n' "$scratch/docker-pid" > "$scratch/stuck/docker"
  printf '#!/bin/sh\nexit 1\n' > "$scratch/down/docker"
  chmod +x "$scratch/stuck/docker" "$scratch/down/docker"
  began=$SECONDS
  status=0
  (
    PATH="$scratch/stuck:$PATH"
    GATE_DOCKER_SECONDS=1
    check_docker
  ) > "$scratch/out" 2>&1 &
  wait $! || status=$?
  out="$(cat "$scratch/out")"
  say "a Docker that never answers fails the gate with 124" 124 "$status"
  case "$out" in
    *'
gate: FAILED: Docker did not answer `docker info` in 1 second. '*) ;;
    *)
      echo "gate self-test FAILED: a Docker that never answers is not reported by its fixed line: $out"
      failed=1
      ;;
  esac
  none_left "the docker command that never answered is stopped" "pid $(cat "$scratch/docker-pid" 2>/dev/null)
pid $(cat "$scratch/docker-pid" 2>/dev/null)"
  if [ $((SECONDS - began)) -ge 20 ]; then
    echo "gate self-test FAILED: a Docker that never answers held the gate for $((SECONDS - began)) seconds"
    failed=1
  fi
  record="$(printf '%s\n' "$out" | sed -n 's/^gate: what "gateway: is Docker answering" was doing when it was stopped is in //p')"
  [ -z "$record" ] || rm -f "$record"
  status=0
  (
    PATH="$scratch/down:$PATH"
    check_docker
  ) > "$scratch/out" 2>&1 &
  wait $! || status=$?
  out="$(cat "$scratch/out")"
  say "a Docker that refuses fails the gate with 1" 1 "$status"
  case "$out" in
    *'
gate: FAILED. No Docker daemon answered `docker info`. '*) ;;
    *)
      echo "gate self-test FAILED: a Docker that refuses is not reported as down: $out"
      failed=1
      ;;
  esac

  # What removes a phase's scratch directory removes that and nothing else:
  # not with PHASE_DIR empty, not a directory that is somewhere else, not one
  # with another name, and not a link.
  mkdir "$scratch/elsewhere" "$TMPDIR/gate-phase.abc" "$scratch/target"
  : > "$scratch/elsewhere/kept"
  ln -s "$scratch/target" "$TMPDIR/gate-phase.linked"
  status=0
  (
    cd "$scratch/elsewhere"
    PHASE_DIR="" && remove_phase_dir
    PHASE_DIR="$scratch/elsewhere" && remove_phase_dir
    PHASE_DIR="$TMPDIR/gate-phase.abc" && remove_phase_dir
    PHASE_DIR="$TMPDIR/gate-phase.linked" && remove_phase_dir
    PHASE_DIR="$TMPDIR/gate-phase.abcdef/../../elsewhere" && remove_phase_dir
    PHASE_DIR="$(mktemp -d "$TMPDIR/gate-phase.XXXXXX")" && echo "$PHASE_DIR" > "$scratch/real-phase-dir" && remove_phase_dir
  ) > "$scratch/out" 2>&1 &
  wait $! || status=$?
  say "removing a phase directory that is not one fails nothing" "0:" "$status:$(cat "$scratch/out")"
  say "what is not a phase's own scratch directory is left alone" "kept abc linked target" \
    "$(ls "$scratch/elsewhere") $(ls "$TMPDIR" | sed -n 's/^gate-phase\.\(abc\)$/\1/p') $(ls "$TMPDIR" | sed -n 's/^gate-phase\.\(linked\)$/\1/p') $(ls "$scratch" | sed -n 's/^\(target\)$/\1/p')"
  if [ ! -s "$scratch/real-phase-dir" ] || [ -e "$(cat "$scratch/real-phase-dir")" ]; then
    echo "gate self-test FAILED: a phase's own scratch directory was not removed"
    failed=1
  fi
  rmdir "$TMPDIR/gate-phase.abc"
  rm -f "$TMPDIR/gate-phase.linked"

  phase 2 60 "fake: passes" 'echo to-stdout; echo to-stderr >&2'
  say "a fast phase passes" 0 "$status"
  say "a fast phase's stdout is the header and what it printed" "##### fake: passes
to-stdout" "$out"
  say "a fast phase's stderr stays on stderr" "to-stderr" "$err"
  out="$(bash "$gate" --phase "fake: one destination" bash -c 'echo first; echo second >&2; echo third' 2>&1)"
  say "into one destination the two streams keep their order" "##### fake: one destination
first
second
third" "$out"

  phase 2 60 "fake: fails" 'echo no; exit 7'
  say "a failing phase keeps its own exit status" 7 "$status"
  case "$out" in
    *"gate: FAILED"*)
      echo "gate self-test FAILED: a phase that failed by itself was reported as stalled or timed out: $out"
      failed=1
      ;;
  esac

  # The gate terminated while a phase runs: the phase must not outlive it.
  GATE_STALL_SECONDS=60 GATE_BUDGET_SECONDS=60 bash "$gate" --phase "fake: gate is terminated" bash -c "${fake}sleep 300" \
    > "$scratch/out" 2> "$scratch/err" &
  pid=$!
  tries=0
  while [ "$(grep -c '^pid ' "$scratch/out" 2>/dev/null || true)" != 2 ] && [ "$tries" -lt 50 ]; do
    sleep 0.1
    tries=$((tries + 1))
  done
  kill -TERM "$pid" 2>/dev/null || true
  status=0
  wait "$pid" 2>/dev/null || status=$?
  out="$(cat "$scratch/out")"
  say "a terminated gate exits as terminated" 143 "$status"
  none_left "a terminated gate stops its phase, the child in another group too" "$out"

  # A limit is a whole number of seconds from 1 to 999999 with no leading
  # zero. 00 would time out at once, 08 is not a number to the arithmetic,
  # and twenty digits make the comparison an error, so no limit at all.
  local bad
  for bad in soon 0 00 08 -5 1234567 12345678901234567890; do
    status=0
    out="$(GATE_BUDGET_SECONDS="$bad" bash "$gate" --phase "fake: bad limit" echo ran 2>&1)" || status=$?
    say "the limit '$bad' is refused when the gate starts" 2 "$status"
    say "the refusal of '$bad' is one line that names the variable, and nothing ran" \
      "gate: GATE_BUDGET_SECONDS must be a whole number of seconds from 1 to 999999, written without a leading zero, and is '$bad'." "$out"
  done
  status=0
  out="$(GATE_STALL_SECONDS=999999 GATE_BUDGET_SECONDS=1 bash "$gate" --phase "fake: widest limit" echo ran 2>&1)" || status=$?
  say "the widest and the narrowest limit are taken" "0:##### fake: widest limit
ran" "$status:$out"
  status=0
  out="$(GATE_DOCKER_SECONDS=08 bash "$gate" --phase "fake: bad Docker limit" echo ran 2>&1)" || status=$?
  say "the limit on Docker is checked like the others" "2:gate: GATE_DOCKER_SECONDS must be a whole number of seconds from 1 to 999999, written without a leading zero, and is '08'." "$status:$out"
  # --surfaces runs no phase, and the image build calls it: a limit that is
  # wrong must not stop it. It gets as far as its own complaint, about the
  # base it was not given.
  status=0
  out="$(GATE_BUDGET_SECONDS=08 GATE_STALL_SECONDS=soon bash "$gate" --surfaces 2>&1)" || status=$?
  say "a wrong limit does not stop --surfaces, which uses none" "2:gate: --surfaces needs a base commit." "$status:$out"

  # The gate finds its phase runner from where it really is: run from
  # another directory, and by a link to it.
  ln -s "$gate" "$scratch/a-link-to-the-gate"
  status=0
  out="$(cd / && bash "$scratch/a-link-to-the-gate" --phase "fake: by a link, from elsewhere" echo ran 2>&1)" || status=$?
  say "the gate runs by a link to it and from another directory" "0:##### fake: by a link, from elsewhere
ran" "$status:$out"
  # And says so in one line when the runner is not there: a copy of this
  # script alone, with no lib/ beside it.
  local alone
  mkdir "$scratch/alone"
  cp "$gate" "$scratch/alone/gate.sh"
  alone="$(cd "$scratch/alone" && pwd)"
  status=0
  out="$(bash "$scratch/alone/gate.sh" --phase "fake: no runner" echo ran 2>&1)" || status=$?
  say "without its phase runner the gate stops with one line" "2:gate: FAILED. $alone/lib/phase.sh is missing. It is the gate's phase runner, and the gate cannot run without it." "$status:$out"

  # Nothing is left where the phases above kept their files: no record, no
  # phase directory, no sample.
  say "the self-test leaves nothing behind in its own temporary directory" "" "$(ls -A "$TMPDIR")"
  rm -rf "$scratch"

  if [ "$failed" = 1 ]; then
    exit 2
  fi
  echo "gate self-test ok: the path table classifies every case, unknown paths included, the gateway run cannot pass on skipped tests, and a stalled or over-budget phase is stopped, with everything it started, and named."
}

# The gateway's test run, as the command of a phase: <vitest arguments...>.
gateway_tests() {
  cd apps/gateway && GATE_REQUIRE_DB=1 DATABASE_URL="${DATABASE_URL:-$PLACEHOLDER_DATABASE_URL}" \
    pnpm exec vitest run "$@"
}

# `docker info`, as the command of a phase. It prints a page nobody reads
# here; only whether it answers matters.
docker_info() {
  docker info > /dev/null 2>&1
}

# Asked first, so a machine with Docker down hears it in a second and not
# after the whole run. The suites make the same demand themselves (see
# GATE_REQUIRE_DB below); this is only the short way to the same answer.
# Asked under a limit, because a daemon that is stuck neither answers nor
# refuses, and a gate waiting on it would say nothing for as long as it
# stays stuck.
check_docker() {
  local status=0
  run_phase "gateway: is Docker answering" "$GATE_DOCKER_SECONDS" "$GATE_DOCKER_SECONDS" docker_info || status=$?
  [ "$status" -ne 0 ] || return 0
  if [ "$status" -eq 124 ]; then
    echo "gate: FAILED: Docker did not answer \`docker info\` in $(say_duration "$GATE_DOCKER_SECONDS"). It is there and stuck, or very slow. The gateway's database-backed suites start their own Postgres in Docker, and without it they would not run. Restart Docker and run the gate again."
    exit 124
  fi
  echo "gate: FAILED. No Docker daemon answered \`docker info\`. The gateway's database-backed suites start their own Postgres in Docker, and without it they would not run. Start Docker and run the gate again."
  exit 1
}

run_gateway() {
  check_docker
  run_phase "gateway: build the packages it imports" "$GATE_STALL_SECONDS" "$GATE_BUDGET_SECONDS" \
    pnpm exec turbo run build --filter='@datatorag-mcp/gateway^...'
  # The typecheck prints nothing until it ends, so its stall limit is its
  # budget.
  run_phase "gateway: typecheck" "$GATE_TYPECHECK_BUDGET_SECONDS" "$GATE_TYPECHECK_BUDGET_SECONDS" \
    pnpm --filter @datatorag-mcp/gateway run typecheck
  # The config schema requires DATABASE_URL and exits the process without it,
  # which takes down suites that never open a connection. Where none is set
  # (CI, a fresh checkout) give it a placeholder that is a valid URL and names
  # a host that does not exist. No suite connects to it: the database-backed
  # suites start their own Postgres in Docker, and GATE_REQUIRE_DB=1 makes
  # them fail, not skip, when no Docker daemon answers.
  #
  # The run also writes a machine-readable report, and the check after it
  # fails on any test that did not run and is not named in its list. Naming a
  # reporter turns off the one vitest adds by itself on GitHub, so that one is
  # named too.
  local report reporters="--reporter=default --reporter=json"
  [ "${GITHUB_ACTIONS:-}" = "true" ] && reporters="$reporters --reporter=github-actions"
  report="$(mktemp "${TMPDIR:-/tmp}/gate-vitest.XXXXXX")"
  # The report is removed whether the run passed or not, and the first
  # failure is what the gate exits with.
  local status=0
  # shellcheck disable=SC2086 # the reporter flags are separate words on purpose
  run_phase "gateway: tests" "$GATE_STALL_SECONDS" "$GATE_TESTS_BUDGET_SECONDS" \
    gateway_tests $reporters --outputFile.json="$report" || status=$?
  if [ "$status" -eq 0 ]; then
    echo "##### gateway: every test ran, or is a named skip"
    node scripts/skipped-tests-check.mjs "$report" || status=$?
  fi
  rm -f "$report"
  [ "$status" -eq 0 ] || exit "$status"
}

# A plugin's own build and tests. Neither downloads anything.
run_plugin() {
  run_phase "$1: build" "$GATE_STALL_SECONDS" "$GATE_BUDGET_SECONDS" \
    pnpm --filter "@datatorag-mcp/$1" run build
  run_phase "$1: tests" "$GATE_STALL_SECONDS" "$GATE_BUDGET_SECONDS" \
    pnpm --filter "@datatorag-mcp/$1" run test
}

run_scripts() {
  echo "##### scripts: self-tests"
  bash scripts/gate.sh --self-test
  bash scripts/build-image.sh --self-test
  bash scripts/host-deploy.sh --self-test
  bash scripts/release-request.test.sh
  bash scripts/published-digest.sh --self-test
  python3 -m unittest scripts/test_leak_scan.py
  node scripts/registry-diff.mjs --self-test
  node --test scripts/registry-diff.test.mjs
  node --test scripts/doc-paths-check.test.mjs
  node --test scripts/env-reads-check.test.mjs
  node --test scripts/skipped-tests-check.test.mjs
  node --test scripts/registry-file-check.test.mjs
  node --test scripts/registry-apply.test.mjs
  node --test scripts/hooks/review-gate.test.mjs
  local t
  for t in scripts/hooks/test_*.py; do
    python3 -m unittest "$t"
  done
}

run_canary() {
  run_phase "canary: test" "$GATE_STALL_SECONDS" "$GATE_BUDGET_SECONDS" \
    node --test docker/canary/server.test.mjs
}

main() {
  # Before the limits are looked at: this mode runs no phase, and the image
  # build depends on it.
  if [ "${1:-}" = "--surfaces" ]; then
    [ -n "${2:-}" ] || { echo "gate: --surfaces needs a base commit." >&2; exit 2; }
    cd "$(git rev-parse --show-toplevel)"
    git rev-parse --verify --quiet "$2^{commit}" >/dev/null \
      || { echo "gate: base '$2' is not a commit here. Fetch it first." >&2; exit 2; }
    git diff --name-only --no-renames "$2...HEAD" | surfaces_for
    return
  fi
  check_limits
  if [ "${1:-}" = "--self-test" ]; then
    self_test
    return
  fi
  if [ "${1:-}" = "--phase" ]; then
    [ -n "${3:-}" ] || { echo "gate: --phase needs a name and a command." >&2; exit 2; }
    local phase_name="$2"
    shift 2
    run_phase "$phase_name" "$GATE_STALL_SECONDS" "$GATE_BUDGET_SECONDS" "$@"
    return
  fi
  # In full: a tag or a branch named origin/main would be found first under
  # the short name.
  local base="${1:-refs/remotes/origin/main}"
  cd "$(git rev-parse --show-toplevel)"

  echo "##### ancestry: $base must be an ancestor of HEAD"
  git rev-parse --verify --quiet "$base^{commit}" >/dev/null \
    || { echo "gate: base '$base' is not a commit here. Fetch it first."; exit 2; }
  git merge-base --is-ancestor "$base" HEAD \
    || { echo "gate: FAILED. $base is not an ancestor of HEAD: bring the branch up to date."; exit 1; }

  echo "##### docs: every repo path a living doc names exists"
  node scripts/doc-paths-check.mjs
  echo "##### env: the gateway reads its environment through packages/config"
  node scripts/env-reads-check.mjs

  local changed surfaces
  # --no-renames: with rename detection a moved file shows only where it went,
  # so a test moved out of the gateway into docs/ would select nothing.
  changed=$(git diff --name-only --no-renames "$base...HEAD")
  if [ -z "$changed" ]; then
    echo "gate: no file differs from $base. Nothing to test, and nothing was tested."
    return
  fi
  surfaces=$(printf '%s\n' "$changed" | surfaces_for)
  echo "##### $(printf '%s\n' "$changed" | wc -l | tr -d ' ') changed path(s); surfaces: $(echo ${surfaces:-none})"

  if [ -z "$surfaces" ]; then
    echo "gate: ok. No path this gate has tests for changed, so no test ran."
    return
  fi
  local s
  for s in $surfaces; do
    case "$s" in
      gateway) run_gateway ;;
      scripts) run_scripts ;;
      canary) run_canary ;;
      *) is_plugin "$s" && run_plugin "$s" ;;
    esac
  done
  echo "gate: ok for: $(echo $surfaces). Not covered: the security review, the leak scan, the production build, and the suites named in EXPECTED_SKIPS (scripts/skipped-tests-check.mjs)."
}

main "$@"
