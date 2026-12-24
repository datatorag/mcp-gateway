# shellcheck shell=bash
# The gate's phase runner. scripts/gate.sh sources this file; it is not run
# by itself. A phase is one long command run under two limits, so a command
# that hangs is stopped and named instead of leaving the gate silent:
#
#   run_phase <name> <stall seconds> <budget seconds> <command...>
#
# What the limits are for, their defaults and the lines a person sees are in
# the header of scripts/gate.sh ("Limits"). The tests of everything here are
# in that script's self-test (scripts/gate.sh --self-test).
#
# Written for bash 3.2 (macOS) and later: no `wait -n`, no associative
# arrays, and no `timeout` command, which a Mac may not have.

# The limits, in seconds. See "Limits" at the top of scripts/gate.sh.
GATE_STALL_SECONDS="${GATE_STALL_SECONDS:-300}"
GATE_BUDGET_SECONDS="${GATE_BUDGET_SECONDS:-600}"
GATE_TYPECHECK_BUDGET_SECONDS="${GATE_TYPECHECK_BUDGET_SECONDS:-600}"
GATE_TESTS_BUDGET_SECONDS="${GATE_TESTS_BUDGET_SECONDS:-1200}"
GATE_DOCKER_SECONDS="${GATE_DOCKER_SECONDS:-30}"
check_limits() {
  local name value
  for name in GATE_STALL_SECONDS GATE_BUDGET_SECONDS GATE_TYPECHECK_BUDGET_SECONDS GATE_TESTS_BUDGET_SECONDS GATE_DOCKER_SECONDS; do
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

# Removes the running phase's scratch directory, and nothing else. The path
# goes to `rm -rf`, so it is checked first: it must be a directory, not a
# link, directly under the temporary directory, with the name mktemp gave it
# in run_phase. An empty or changed PHASE_DIR removes nothing.
remove_phase_dir() {
  local dir="$PHASE_DIR"
  PHASE_DIR=""
  case "$dir" in
    "${TMPDIR:-/tmp}"/gate-phase.??????) ;;
    *) return 0 ;;
  esac
  case "${dir##*/gate-phase.}" in */*) return 0 ;; esac
  [ -d "$dir" ] && [ ! -L "$dir" ] || return 0
  rm -rf "$dir"
}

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
  # shellcheck disable=SC2086 # one or two pids, separate words on purpose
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
  remove_phase_dir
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
    remove_phase_dir
  fi
  exit "$2"
}
trap 'on_signal INT 130' INT
trap 'on_signal TERM 143' TERM
trap 'on_signal HUP 129' HUP
