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
# else is refused when the gate starts, with a line that names the variable:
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
# A phase reads its input from /dev/null and writes through a pipe, so the
# tools in it print as they do in CI, whether or not the gate has a terminal.
# The gate also stops the running phase when it is itself interrupted or
# terminated. A gate killed with KILL cannot, which is what the next part is
# for.
#
# Pre-flight, before the gateway's phases. An earlier gateway test run that
# was killed can leave two things behind, and the gate looks for both:
#   - Processes. Matched: a process whose command is node, whose command line
#     says vitest, and whose working directory is exactly this checkout's
#     apps/gateway (read with lsof, or from /proc). Another checkout, a
#     checkout nested in this one and another project have another working
#     directory and are never matched. A matched run whose launcher is gone
#     (its top process belongs to process 1) is stopped. One that still has a
#     launcher is somebody's live run: the gate names it and refuses.
#   - Test database containers. Matched: a container labeled
#     org.testcontainers=true and org.testcontainers.lang=node, created from
#     the image postgres:16-alpine, with POSTGRES_DB=datatoragmcp_test and
#     POSTGRES_USER=datatoragmcp in its environment, which is how
#     apps/gateway/src/test-utils/db.ts creates it (the self-test fails when
#     that file stops saying so). Nothing in a container names the checkout
#     that started it, and every checkout on a machine shares one reaper and
#     one session label. So the gate removes a matched container (and its
#     data volume) only when a run it has just stopped had made a connection
#     over this machine's loopback address to that container's published
#     port. A matched container whose reaper is running is left alone: it is
#     another checkout's live database, or the reaper removes it when its last
#     client is gone. A matched container with no running reaper will never be
#     removed and cannot be told apart, so the gate prints it and refuses.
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

# The plugins: every directory under plugins/ that carries a plugin
# manifest, read from the tree being tested, so a new plugin is a surface
# without an edit here. Sorted, so the order is the same everywhere.
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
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

# The limits, in seconds. See "Limits" at the top.
GATE_STALL_SECONDS="${GATE_STALL_SECONDS:-300}"
GATE_BUDGET_SECONDS="${GATE_BUDGET_SECONDS:-600}"
GATE_TYPECHECK_BUDGET_SECONDS="${GATE_TYPECHECK_BUDGET_SECONDS:-600}"
GATE_TESTS_BUDGET_SECONDS="${GATE_TESTS_BUDGET_SECONDS:-1200}"
check_limits() {
  local name value
  for name in GATE_STALL_SECONDS GATE_BUDGET_SECONDS GATE_TYPECHECK_BUDGET_SECONDS GATE_TESTS_BUDGET_SECONDS; do
    eval "value=\$$name"
    # Digits only, no leading zero, six at most. A leading zero is read as
    # octal by the arithmetic below, and a number too long for it makes the
    # comparison an error, so the limit would never be reached.
    case "$value" in
      ""|0*|*[!0-9]*|???????*)
        echo "gate: $name must be a whole number of seconds from 1 to 999999, written without a leading zero, and is '$value'." >&2
        exit 2
        ;;
    esac
  done
}

# 300 reads "5 minutes", 90 reads "90 seconds".
say_duration() {
  local unit="second" count="$1"
  if [ $(($1 % 60)) -eq 0 ]; then
    unit="minute"
    count=$(($1 / 60))
  fi
  [ "$count" -eq 1 ] || unit="${unit}s"
  echo "$count $unit"
}

# Every process under <pid>, itself included, from one reading of the
# process table, each as "<pid> <when it started>". A pid alone can come to
# name another process once its own has gone; a pid together with its start
# time cannot.
tree_born() {
  ps -A -o pid=,ppid=,lstart= | awk -v root="$1" '
    {
      parent[$1] = $2
      started[$1] = ""
      for (i = 3; i <= NF; i++) started[$1] = started[$1] " " $i
    }
    END {
      for (p in parent) {
        q = p
        hops = 0
        while (q != root && (q in parent) && parent[q] != q && hops < 200) { q = parent[q]; hops++ }
        if (q == root) print p started[p]
      }
    }'
}

# The same, the pids alone.
tree_pids() {
  tree_born "$1" | awk '{ print $1 }'
}

# What is still running: of the processes tree_born listed, those that are
# still the same process (same pid and same start time), and every member
# of process group <group> when one is given. A process that has exited and
# not been collected yet is not running.
still_running() { # <group, or ""> <what tree_born printed>
  ps -A -o pid=,pgid=,stat=,lstart= | BORN="$2" awk -v group="$1" '
    BEGIN {
      count = split(ENVIRON["BORN"], line, "\n")
      for (i = 1; i <= count; i++) listed[line[i]] = 1
    }
    $3 !~ /^Z/ {
      identity = $1
      for (i = 4; i <= NF; i++) identity = identity " " $i
      if ((identity in listed) || (group != "" && $2 == group)) print $1
    }'
}

# Stops every process under <pid>, itself included, and process group <group>
# when one is given: TERM, five seconds to end, then KILL. The processes
# under <pid> are listed before the first signal, so one that left the group
# is still reached after its parent is gone. KILL goes only to what is still
# running then, read from the process table at that moment and matched by
# start time: a pid from the first list that has exited may name somebody
# else's process by now. Prints what is left, which should be nothing.
stop_tree() { # <pid> [<group>]
  local root="$1" group="${2:-}" listed pid round tries
  listed="$(tree_born "$root")"
  [ -z "$group" ] || kill -TERM -- "-$group" 2>/dev/null || true
  for pid in $(printf '%s\n' "$listed" | awk '{ print $1 }'); do
    kill -TERM "$pid" 2>/dev/null || true
  done
  for round in TERM KILL; do
    tries=0
    while [ "$tries" -lt 25 ] && [ -n "$(still_running "$group" "$listed")" ]; do
      sleep 0.2
      tries=$((tries + 1))
    done
    [ "$round" = TERM ] || break
    for pid in $(still_running "$group" "$listed"); do
      kill -KILL "$pid" 2>/dev/null || true
    done
  done
  still_running "$group" "$listed"
}

# The phase that is running, for the signal handler below.
PHASE_PID=""
PHASE_NAME=""
PHASE_DIR=""
PHASE_WATCHER=""

# How long writing the record of a phase may take before it is given up.
CAPTURE_SECONDS=15

# Writes down what a phase was doing, before it is stopped: its processes,
# what they have open, and where there is a `sample` command (macOS) two
# seconds of the stacks of up to two node processes. A phase that hangs is
# stopped without anybody having looked at it, so this file is the only
# record of what it was waiting on. Nothing here may fail the gate, and
# nothing here may hold it up: the caller ignores its status and gives it
# CAPTURE_SECONDS.
capture_phase() { # <leader pid> <file>
  local pids pid sampled=0 stacks="$2.sample"
  pids="$(tree_pids "$1" | tr '\n' ',' | sed 's/,$//')"
  [ -n "$pids" ] || return 0
  {
    echo "The processes of the phase when it was stopped (pid, parent, group, state, elapsed, cpu, command):"
    ps -o pid=,ppid=,pgid=,stat=,etime=,%cpu=,args= -p "$pids"
    if command -v lsof > /dev/null 2>&1; then
      echo
      echo "What they had open, files and directories on disk left out:"
      lsof -nP -p "$pids" 2> /dev/null | awk '$5 != "REG" && $5 != "DIR"'
    fi
    if command -v sample > /dev/null 2>&1; then
      for pid in $(ps -o pid=,comm= -p "$pids" | awk '$2 ~ /(^|\/)node$/ { print $1 }'); do
        [ "$sampled" -lt 2 ] || break
        sampled=$((sampled + 1))
        echo
        # Told where to write: left to itself, sample also keeps a report
        # of its own in /tmp that nobody would ever remove. The file is
        # beside the record, where the caller removes it if this is cut
        # short.
        sample "$pid" 2 -file "$stacks" > /dev/null 2>&1
        cat "$stacks"
        rm -f "$stacks"
      done
    fi
  } > "$2" 2>&1
  return 0
}

# Runs beside a phase. Once the phase has printed nothing for <stall>
# seconds, or has run for <budget> seconds, writes which one into
# <dir>/verdict, writes what the phase was doing into a file that outlives
# the gate (its path in <dir>/capture), stops the phase, and writes what it
# could not stop into <dir>/survivors.
#
# <dir>/ended is the gate saying the phase ended by itself. From then on the
# leader's pid is no longer the phase and may come to name another process,
# so nothing here signals it once that file is there. <dir>/stopped is this
# watcher saying it has begun to stop the phase, which is what makes the
# gate report the limit and not the phase's own exit status.
watch_phase() { # <leader pid> <dir> <stall seconds> <budget seconds>
  local leader="$1" dir="$2" stall="$3" budget="$4"
  local started=$SECONDS changed=$SECONDS size=0 size_now
  while :; do
    sleep 1
    [ -e "$dir/seen" ] || return 0
    size_now=$(wc -c < "$dir/seen" | tr -d ' ')
    if [ "$size_now" != "$size" ]; then
      size="$size_now"
      changed=$SECONDS
    fi
    if [ $((SECONDS - started)) -ge "$budget" ]; then
      echo "TIMED OUT" > "$dir/verdict"
      break
    fi
    if [ $((SECONDS - changed)) -ge "$stall" ]; then
      echo "STALLED" > "$dir/verdict"
      break
    fi
  done
  [ ! -e "$dir/ended" ] || return 0
  # The record is written in the background and given CAPTURE_SECONDS: a
  # tool in it that blocks must not leave the phase running with no limit.
  local capture capturing pid tries=0
  if capture="$(mktemp "${TMPDIR:-/tmp}/gate-stopped-phase.XXXXXX")"; then
    echo "$capture" > "$dir/capture"
    (
      capture_phase "$leader" "$capture" || true
      : > "$dir/captured"
    ) &
    capturing=$!
    while [ ! -e "$dir/captured" ] && [ "$tries" -lt $((CAPTURE_SECONDS * 5)) ]; do
      sleep 0.2
      tries=$((tries + 1))
    done
    if [ ! -e "$dir/captured" ]; then
      # Listed and signaled at once, so each pid is still the process listed.
      for pid in $(tree_pids "$capturing"); do
        kill -KILL "$pid" 2>/dev/null || true
      done
      rm -f "$capture.sample"
      echo "This record was cut short: writing it took more than $(say_duration "$CAPTURE_SECONDS")." >> "$capture"
      : > "$dir/capture-cut-short"
    fi
    wait "$capturing" 2>/dev/null || true
  fi
  [ ! -e "$dir/ended" ] || return 0
  : > "$dir/stopped"
  stop_tree "$leader" "$leader" > "$dir/survivors"
}

# Runs <command> as a phase: prints the "##### <name>" line, then the
# command's output as it comes, and returns the command's own exit status.
# Past either limit it stops the command and everything it started, prints
# the fixed line, and returns 124.
#
# The command is started with job control on, which gives it a process group
# of its own, so the whole group can be signaled without touching the gate.
# Its stdout and stderr go through a named pipe to a tee that copies them to
# the gate's own and appends to one file; that file growing is what "printed
# something" means. stderr gets a pipe of its own only when the gate's
# stdout and stderr lead to different places.
run_phase() { # <name> <stall seconds> <budget seconds> <command...>
  local name="$1" stall="$2" budget="$3" status=0 leader copies err_pipe closer tries verdict survivors record
  shift 3
  echo "##### $name"
  PHASE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/gate-phase.XXXXXX")"
  mkfifo "$PHASE_DIR/out"
  : > "$PHASE_DIR/seen"
  tee -a "$PHASE_DIR/seen" < "$PHASE_DIR/out" &
  copies=$!
  if [ /dev/fd/1 -ef /dev/fd/2 ]; then
    # One destination (a terminal, one log file, CI): one pipe for both, so
    # the two streams keep the order they were written in.
    err_pipe="$PHASE_DIR/out"
  else
    err_pipe="$PHASE_DIR/err"
    mkfifo "$err_pipe"
    tee -a "$PHASE_DIR/seen" < "$err_pipe" >&2 &
    copies="$copies $!"
  fi
  set -m
  "$@" < /dev/null > "$PHASE_DIR/out" 2> "$err_pipe" &
  leader=$!
  set +m
  PHASE_PID="$leader"
  PHASE_NAME="$name"
  watch_phase "$leader" "$PHASE_DIR" "$stall" "$budget" > /dev/null 2>&1 &
  PHASE_WATCHER=$!
  wait "$leader" 2>/dev/null || status=$?
  # The phase has ended, by itself or stopped, and its leader has been
  # collected: that pid is free from here on. The watcher is told before
  # anything else, and nothing below signals by that pid.
  : > "$PHASE_DIR/ended"
  PHASE_PID=""
  if [ -s "$PHASE_DIR/verdict" ]; then
    # Past its decision: finishing the stop, or writing the record, after
    # which it sees the mark above and stops nothing. It ends by itself.
    wait "$PHASE_WATCHER" 2>/dev/null || true
  else
    kill "$PHASE_WATCHER" 2>/dev/null || true
    wait "$PHASE_WATCHER" 2>/dev/null || true
  fi
  PHASE_WATCHER=""
  # The copies end when the last writer has closed its pipe. Something the
  # phase left running could hold one open, so they get five seconds.
  (
    tries=0
    while [ "$tries" -lt 25 ]; do
      sleep 0.2
      tries=$((tries + 1))
    done
    # shellcheck disable=SC2086 # one or two pids, separate words on purpose
    kill $copies
  ) > /dev/null 2>&1 &
  closer=$!
  # shellcheck disable=SC2086
  wait $copies 2>/dev/null || true
  kill "$closer" 2>/dev/null || true
  wait "$closer" 2>/dev/null || true
  record="$(cat "$PHASE_DIR/capture" 2>/dev/null || true)"
  if [ -e "$PHASE_DIR/stopped" ]; then
    verdict="$(cat "$PHASE_DIR/verdict")"
    survivors="$(cat "$PHASE_DIR/survivors" 2>/dev/null | tr '\n' ' ' | sed 's/ $//' || true)"
    status=124
    if [ "$verdict" = "STALLED" ]; then
      echo "gate: FAILED: STALLED in \"$name\" (no output for $(say_duration "$stall"))"
    else
      echo "gate: FAILED: TIMED OUT in \"$name\" (budget $(say_duration "$budget"))"
    fi
    [ -z "$survivors" ] || echo "gate: could not stop these processes of \"$name\": $survivors"
    if [ -n "$record" ] && [ -s "$record" ]; then
      echo "gate: what \"$name\" was doing when it was stopped is in $record"
      [ ! -e "$PHASE_DIR/capture-cut-short" ] \
        || echo "gate: that record was cut short: writing it took more than $(say_duration "$CAPTURE_SECONDS")."
    else
      [ -z "$record" ] || rm -f "$record"
    fi
  elif [ -n "$record" ]; then
    # A limit was reached in the moment the phase ended by itself. Nothing
    # was stopped, so it is reported by its own exit status, and the record
    # of a phase that was not stopped is not kept.
    rm -f "$record"
  fi
  rm -rf "$PHASE_DIR"
  PHASE_DIR=""
  return "$status"
}

# The gate interrupted or terminated: the phase is in a process group of its
# own and would outlive the gate, so it is stopped here.
on_signal() { # <signal name> <exit status>
  trap - INT TERM HUP
  local pid record
  if [ -n "$PHASE_WATCHER" ]; then
    # With whatever it started to write the record, listed and signaled at
    # once.
    for pid in $(tree_pids "$PHASE_WATCHER"); do
      kill -KILL "$pid" 2>/dev/null || true
    done
  fi
  if [ -n "$PHASE_PID" ]; then
    stop_tree "$PHASE_PID" "$PHASE_PID" > /dev/null || true
    echo "gate: stopped by SIG$1 in \"$PHASE_NAME\", and stopped that phase with it."
  fi
  if [ -n "$PHASE_DIR" ]; then
    # A record the watcher was in the middle of writing is nobody's to read.
    record="$(cat "$PHASE_DIR/capture" 2>/dev/null || true)"
    [ -z "$record" ] || rm -f "$record" "$record.sample"
    rm -rf "$PHASE_DIR"
  fi
  exit "$2"
}
trap 'on_signal INT 130' INT
trap 'on_signal TERM 143' TERM
trap 'on_signal HUP 129' HUP

# The working directory of a process, or nothing where it cannot be read.
process_cwd() {
  if [ -d /proc/self ]; then
    readlink "/proc/$1/cwd" 2>/dev/null || true
  elif command -v lsof >/dev/null 2>&1; then
    # lsof fails for a process that has just gone: that is "cannot be read".
    lsof -a -p "$1" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' || true
  fi
}

# Whether a process is a vitest run of this checkout's gateway: node, a
# command line that says vitest, and a working directory that is exactly
# this checkout's apps/gateway. See "Pre-flight" at the top.
REPO_ROOT_REAL="$(cd "$REPO_ROOT" && pwd -P)"
gateway_vitest_here() { # <command line> <working directory>
  case "${1%% *}" in node|*/node) ;; *) return 1 ;; esac
  case "$1" in *vitest*) ;; *) return 1 ;; esac
  [ -n "$2" ] && [ "$2" = "$REPO_ROOT_REAL/apps/gateway" ]
}

# From lsof's "n<local>-><remote>" lines for established TCP connections on
# stdin: the remote ports that can be a container's published port. The
# remote end must be this machine's loopback address, which is where the
# tests reach their container. A connection whose local port is one of
# <listening ports> was accepted, not made, and a remote port that is one of
# them is the processes' own listener; both are left out.
loopback_ports() { # <listening ports, space separated>
  awk -v listening=" $1 " '
    /^n.*->/ {
      split(substr($0, 2), end, "->")
      host = end[2]; sub(/:[0-9]+$/, "", host)
      remote = end[2]; sub(/^.*:/, "", remote)
      mine = end[1]; sub(/^.*:/, "", mine)
      if (host != "127.0.0.1" && host != "[::1]" && host != "localhost") next
      if (index(listening, " " mine " ") || index(listening, " " remote " ")) next
      print remote
    }' | LC_ALL=C sort -u
}

# The ports on this machine that <pid...> made an established TCP connection
# to. Nothing where lsof is missing, and then no container is ever tied to a
# process.
connected_ports() {
  command -v lsof >/dev/null 2>&1 || return 0
  local pids listening
  pids="$(echo "$*" | tr ' ' ',')"
  # lsof fails when it has nothing to list, which is the usual answer here.
  listening="$(lsof -nP -a -p "$pids" -iTCP -sTCP:LISTEN -Fn 2>/dev/null \
    | sed -n 's/^n.*:\([0-9][0-9]*\)$/\1/p' | tr '\n' ' ' || true)"
  lsof -nP -a -p "$pids" -iTCP -sTCP:ESTABLISHED -Fn 2>/dev/null | loopback_ports "$listening" || true
}

# What the test database container looks like. apps/gateway/src/test-utils/db.ts
# is where it is created, and the self-test compares the two.
TEST_DB_IMAGE="postgres:16-alpine"
TEST_DB_NAME="datatoragmcp_test"
TEST_DB_USER="datatoragmcp"

# The ids of the containers that are this repo's test database, running or
# not. See "Pre-flight" at the top for the match.
test_db_containers() {
  local id
  for id in $(docker ps -a -q --no-trunc --filter label=org.testcontainers=true \
    --filter label=org.testcontainers.lang=node --filter "ancestor=$TEST_DB_IMAGE" 2>/dev/null); do
    docker inspect --format '{{.Config.Image}}{{"\n"}}{{range .Config.Env}}{{println .}}{{end}}' "$id" 2>/dev/null \
      | awk -v image="$TEST_DB_IMAGE" -v db="POSTGRES_DB=$TEST_DB_NAME" -v user="POSTGRES_USER=$TEST_DB_USER" '
          NR == 1 && $0 == image { is_image = 1 }
          $0 == db { is_db = 1 }
          $0 == user { is_user = 1 }
          END { exit !(is_image && is_db && is_user) }' \
      && echo "$id"
  done
  return 0
}

# Before the gateway's phases: what an earlier killed run left behind. See
# "Pre-flight" at the top.
preflight_gateway() {
  preflight_processes
  preflight_containers
}

# The ports the runs stopped by preflight_processes were connected to.
PREFLIGHT_PORTS=""

preflight_processes() {
  local table pid ppid args mine=" " own=" " roots="" root launcher stale="" left
  table="$(ps -A -o pid=,ppid=,args=)"
  # Reads the whole table: an awk that stopped at the first match would
  # close the pipe on printf, and under pipefail that ends the gate.
  parent_of() { printf '%s\n' "$table" | awk -v pid="$1" '$1 == pid { print $2 }'; }
  # The gate's own line of parents is never a leftover.
  pid=$$
  while [ -n "$pid" ] && [ "$pid" -gt 1 ]; do
    own="$own$pid "
    pid="$(parent_of "$pid")"
  done
  while read -r pid ppid args; do
    case "$args" in *vitest*) ;; *) continue ;; esac
    case "$own" in *" $pid "*) continue ;; esac
    gateway_vitest_here "$args" "$(process_cwd "$pid")" || continue
    mine="$mine$pid "
  done <<EOF
$table
EOF
  # A run is its top process: the matched one whose parent is not matched.
  for pid in $mine; do
    case "$mine" in *" $(parent_of "$pid") "*) ;; *) roots="$roots $pid" ;; esac
  done
  for root in $roots; do
    launcher="$(parent_of "$root")"
    if [ "$launcher" != 1 ]; then
      echo "gate: FAILED: PRE-FLIGHT: a vitest run is already going in this checkout's apps/gateway (process $root, started by process $launcher). Wait for it or stop it, then run the gate again."
      exit 1
    fi
    stale="$stale $(tree_pids "$root" | tr '\n' ' ')"
  done
  if [ -n "$stale" ]; then
    # shellcheck disable=SC2086 # the pids are separate words on purpose
    PREFLIGHT_PORTS="$(connected_ports $stale | tr '\n' ' ')"
    for root in $roots; do
      left="$(stop_tree "$root" | tr '\n' ' ')"
      if [ -n "$left" ]; then
        echo "gate: FAILED: PRE-FLIGHT: a vitest run an earlier gate left in this checkout could not be stopped (processes: $left)."
        exit 1
      fi
    done
    echo "gate: pre-flight: stopped a vitest run an earlier gate left in this checkout (processes:$stale)."
  fi
}

preflight_containers() {
  local id session port published orphans=""
  for id in $(test_db_containers); do
    # Another checkout's run removes its own containers while this loop
    # reads them, so every docker call here may be about one that has gone.
    published="$(docker port "$id" 2>/dev/null | sed -n 's/.*:\([0-9][0-9]*\)$/\1/p' | tr '\n' ' ' || true)"
    for port in $PREFLIGHT_PORTS; do
      case " $published " in
        *" $port "*)
          # With its data volume, as the tests' own stop removes it.
          if ! docker rm -f -v "$id" > /dev/null 2>&1; then
            echo "gate: FAILED: PRE-FLIGHT: test database container ${id:0:12}, which the stopped run was connected to, could not be removed."
            exit 1
          fi
          echo "gate: pre-flight: removed test database container ${id:0:12}, which the stopped run was connected to."
          continue 2
          ;;
      esac
    done
    session="$(docker inspect --format '{{index .Config.Labels "org.testcontainers.session-id"}}' "$id" 2>/dev/null || true)"
    if [ -n "$session" ] && [ -n "$(docker ps -q --filter label=org.testcontainers.ryuk=true \
      --filter "label=org.testcontainers.session-id=$session" 2>/dev/null || true)" ]; then
      continue # its reaper is running: a live database, or about to be removed
    fi
    # Still there, now that no reaper was found? One that went meanwhile was
    # removed by its own run, and is nobody's leftover.
    [ -n "$(docker ps -a -q --filter "id=$id" 2>/dev/null || true)" ] || continue
    orphans="$orphans ${id:0:12}"
  done
  if [ -n "$orphans" ]; then
    echo "gate: FAILED: PRE-FLIGHT: test database container(s) of this repo's tests have no running reaper, so nothing will remove them, and nothing shows which checkout started them:$orphans. Only once no gateway test run is going in any checkout: remove these containers, then run the gate again. A checkout that runs its tests with the reaper turned off has a container like these, and removing it takes that run's live database away."
    exit 1
  fi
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
  # The gateway's phases must run under the limits, after the pre-flight.
  case "$body" in
    *"preflight_gateway"*"run_phase \"gateway: build the packages it imports\""*"run_phase \"gateway: typecheck\""*"run_phase \"gateway: tests\""*) ;;
    *)
      echo "gate self-test FAILED: run_gateway no longer runs the pre-flight and then each of its phases under the limits"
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

  # Which processes the pre-flight takes for this checkout's gateway tests.
  matches() { # <description> <yes|no> <command line> <working directory>
    local got=no
    gateway_vitest_here "$3" "$4" && got=yes
    say "$1" "$2" "$got"
  }
  local here="$REPO_ROOT_REAL"
  matches "the test runner, started with a relative path" yes "node ./node_modules/.bin/../vitest/vitest.mjs run --reporter=default" "$here/apps/gateway"
  matches "the package manager that started it" yes "node /opt/tools/pnpm.cjs exec vitest run" "$here/apps/gateway"
  matches "a worker, node by its full path" yes "/opt/node/bin/node --require $here/node_modules/.pnpm/vitest@4/x.js" "$here/apps/gateway"
  matches "another checkout is never matched" no "node ./node_modules/.bin/../vitest/vitest.mjs run" "/somewhere/else/apps/gateway"
  matches "a checkout nested in this one is never matched" no "node ./node_modules/.bin/../vitest/vitest.mjs run" "$here/.worktrees/other/apps/gateway"
  matches "a worker of a nested checkout, whose path starts with this one's" no "/opt/node/bin/node --require $here/.worktrees/other/node_modules/.pnpm/vitest@4/x.js" "$here/.worktrees/other/apps/gateway"
  matches "a plugin's tests in this checkout are not the gateway's" no "node ./node_modules/.bin/../vitest/vitest.mjs run" "$here/plugins/gws-mcp"
  matches "a process whose working directory cannot be read" no "node ./node_modules/.bin/../vitest/vitest.mjs run" ""
  matches "an editor on the vitest config is not a test run" no "vim vitest.config.ts" "$here/apps/gateway"
  matches "a node process that is not vitest" no "node server.js" "$here/apps/gateway"

  # The container the pre-flight matches is the one the test helper creates.
  local helper="$REPO_ROOT/apps/gateway/src/test-utils/db.ts"
  if ! grep -q "PostgreSqlContainer(\"$TEST_DB_IMAGE\")" "$helper" \
    || ! grep -q "withDatabase(\"$TEST_DB_NAME\")" "$helper" \
    || ! grep -q "withUsername(\"$TEST_DB_USER\")" "$helper"; then
    echo "gate self-test FAILED: $helper no longer creates its container from $TEST_DB_IMAGE with database $TEST_DB_NAME and user $TEST_DB_USER, which is what the pre-flight matches"
    failed=1
  fi

  # The limits, on fake phases with limits of a few seconds. Each fake
  # prints its own pid and the pid of a child it puts in another process
  # group, so "nothing survives" is checked on both.
  local gate="$REPO_ROOT/scripts/gate.sh" scratch out err status pid tries left
  scratch="$(mktemp -d "${TMPDIR:-/tmp}/gate-self-test.XXXXXX")"
  # What a stopped phase could leave behind: its record, and the report the
  # sample command keeps in /tmp when it is not told where to write. Listed
  # now and again at the end; nobody's existing file is touched.
  leavings() {
    ls "${TMPDIR:-/tmp}"/gate-stopped-phase.* "${TMPDIR:-/tmp}"/gate-phase.* /tmp/node_*.sample.txt 2>/dev/null | LC_ALL=C sort || true
  }
  local leavings_before
  leavings_before="$(leavings)"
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

  phase 60 2 "fake: runs long" "${fake}while :; do echo tick; sleep 0.2; done"
  say "a phase that keeps printing past its budget fails with 124" 124 "$status"
  has_line "a phase that keeps printing past its budget is named" "$out" 'gate: FAILED: TIMED OUT in "fake: runs long" (budget 2 seconds)'
  none_left "a phase past its budget is stopped, its child in another group too" "$out"
  left_a_record "a phase past its budget" "fake: runs long"
  [ -z "$record" ] || rm -f "$record"

  # Writing the record must not be able to hold the gate up. Here it never
  # returns, and is given one second. Run in this shell's own copy of the
  # functions, in the background (see preflight_there below for why).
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

  # Which connections tie a stopped run to a container: made, to loopback,
  # and not to or from a port the run itself listens on (3000 here).
  say "only connections made to this machine's loopback address count" "5432 55001" "$(printf '%s\n' \
    'n127.0.0.1:61000->127.0.0.1:55001' \
    'n[::1]:61001->[::1]:5432' \
    'n10.0.0.5:61002->203.0.113.7:443' \
    'n192.168.1.5:61003->192.168.1.9:55002' \
    'n127.0.0.1:3000->127.0.0.1:61004' \
    'n127.0.0.1:61005->127.0.0.1:3000' \
    'n*:3000' | loopback_ports "3000" | tr '\n' ' ' | sed 's/ $//')"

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

  # The pre-flight's process half, run for real under this script's own
  # shell options, on a made-up checkout: it can only ever match the two
  # processes made here. Each is node, says vitest, and sits in that
  # checkout's apps/gateway.
  local checkout fake launcher idle='setInterval(() => {}, 1000)'
  mkdir -p "$scratch/checkout/apps/gateway"
  checkout="$(cd "$scratch/checkout" && pwd -P)"
  seen_by_ps() { # <pid>: wait until its command line is the fake's
    tries=0
    until ps -o args= -p "$1" 2>/dev/null | grep -q vitest || [ "$tries" -ge 20 ]; do
      sleep 0.1
      tries=$((tries + 1))
    done
  }
  # In the background and then waited for, never inside $( ) or on the left
  # of ||: bash turns "exit on error" off in both, and the point is to run
  # the pre-flight with it on, as the gate does.
  preflight_there() { # sets out and status
    status=0
    (
      REPO_ROOT_REAL="$checkout"
      preflight_processes
    ) > "$scratch/out" 2>&1 &
    wait $! || status=$?
    out="$(cat "$scratch/out")"
  }
  # Left behind: what started it ends at once.
  (cd "$checkout/apps/gateway" && {
    node -e "$idle" vitest-left-behind > /dev/null 2>&1 < /dev/null &
    echo $! > "$scratch/pid"
  })
  fake="$(cat "$scratch/pid")"
  seen_by_ps "$fake"
  if [ "$(ps -o ppid= -p "$fake" | tr -d ' ')" = 1 ]; then
    preflight_there
    say "a run with no launcher left: the pre-flight passes" 0 "$status"
    case "$out" in
      "gate: pre-flight: stopped a vitest run an earlier gate left in this checkout (processes: $fake "*) ;;
      *)
        echo "gate self-test FAILED: a run with no launcher left: the pre-flight did not say it stopped it: $out"
        failed=1
        ;;
    esac
    none_left "a run with no launcher left is stopped" "pid $fake
pid $fake"
  else
    # Here a process whose starter ended is handed to something other than
    # process 1, so the pre-flight sees a launcher and must refuse.
    preflight_there
    say "a run handed to a process other than 1 is refused, not stopped" 1 "$status"
    kill "$fake" 2>/dev/null || true
  fi
  # Still launched by somebody: refused, and left running.
  bash -c "cd '$checkout/apps/gateway' && node -e '$idle' vitest-live; :" > /dev/null 2>&1 &
  launcher=$!
  tries=0
  fake=""
  while [ -z "$fake" ] && [ "$tries" -lt 20 ]; do
    sleep 0.1
    tries=$((tries + 1))
    fake="$(ps -A -o pid=,ppid= | awk -v parent="$launcher" '$2 == parent { print $1 }')"
  done
  if [ -z "$fake" ]; then
    echo "gate self-test FAILED: the fake run with a launcher did not start, so nothing was checked"
    failed=1
  else
    seen_by_ps "$fake"
    preflight_there
    say "a run that still has its launcher: the pre-flight fails" 1 "$status"
    case "$out" in
      "gate: FAILED: PRE-FLIGHT: a vitest run is already going in this checkout's apps/gateway (process $fake, started by process $launcher)."*) ;;
      *)
        echo "gate self-test FAILED: a run that still has its launcher was not refused by name: $out"
        failed=1
        ;;
    esac
    if ! kill -0 "$fake" 2>/dev/null; then
      echo "gate self-test FAILED: a run that still has its launcher was stopped"
      failed=1
    fi
    kill "$fake" 2>/dev/null || true
  fi
  kill "$launcher" 2>/dev/null || true
  wait "$launcher" 2>/dev/null || true
  rm -rf "$scratch"
  say "the self-test leaves no record, no phase directory, and no sample report behind" "$leavings_before" "$(leavings)"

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

run_gateway() {
  # Asked first, so a machine with Docker down hears it in a second and not
  # after the whole run. The suites make the same demand themselves (see
  # GATE_REQUIRE_DB below); this is only the short way to the same answer.
  if ! docker info >/dev/null 2>&1; then
    echo "gate: FAILED. No Docker daemon answered \`docker info\`. The gateway's database-backed suites start their own Postgres in Docker, and without it they would not run. Start Docker and run the gate again."
    exit 1
  fi
  preflight_gateway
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
  # shellcheck disable=SC2086 # the reporter flags are separate words on purpose
  # The report is removed whether the run passed or not, and the first
  # failure is what the gate exits with.
  local status=0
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
  if [ "${1:-}" = "--surfaces" ]; then
    [ -n "${2:-}" ] || { echo "gate: --surfaces needs a base commit." >&2; exit 2; }
    cd "$(git rev-parse --show-toplevel)"
    git rev-parse --verify --quiet "$2^{commit}" >/dev/null \
      || { echo "gate: base '$2' is not a commit here. Fetch it first." >&2; exit 2; }
    git diff --name-only --no-renames "$2...HEAD" | surfaces_for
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
