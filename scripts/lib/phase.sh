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
# Also here: what writes down the gate and its test run for a later gate in
# the same checkout, and the pre-flight that acts on it (claim_checkout,
# note_run, preflight; "Pre-flight" in the same header).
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

# One gate at a time in a checkout, and the run a killed gate leaves behind.
# A gate that runs the gateway's phases writes itself down in a file in the
# checkout (claim_checkout), adds its test run while that phase runs
# (note_run, forget_run), and removes the file when it exits
# (release_checkout). The file is one line, in one of two forms:
#
#   gate <pid> <when it started>
#   gate <pid> <when it started>, run <pid> <when it started>
#
# The gate is the gate's own shell. The run is the leader of the test
# phase's process group. A file that is there when a gate starts is either
# a gate that is still running, and then this one must not start, or what a
# killed gate left. judge_record tells the two apart and acts.

# This gate as the file names it: its pid, and its line once it holds the
# checkout.
GATE_PID="$$"
GATE_LINE=""

# The file this gate holds the checkout with, or empty when it holds none.
RUN_RECORD=""

# The file the next phase is added to as the gate's test run, or empty for
# a phase that is not written down. The caller sets it for one phase, and
# run_phase empties it.
PHASE_RUN_FILE=""

# "<process group> <state> <when it started>" of one process, or nothing
# when no process has that pid. The start time is `ps -o lstart=` asked in
# the C locale and in UTC, its words joined by single spaces, so that two
# readings of one process are the same text whatever the locale and the
# time zone of the shell that asks: "Thu Dec 24 04:23:53 2026".
process_identity() { # <pid>
  LC_ALL=C TZ=UTC ps -o pgid=,stat=,lstart= -p "$1" 2>/dev/null | awk '
    NR == 1 {
      line = $1 " " $2
      for (i = 3; i <= NF; i++) line = line " " $i
      print line
    }' || true
}

# The working directory of a process, or nothing where it cannot be read.
process_cwd() { # <pid>
  if [ -d /proc/self ]; then
    readlink "/proc/$1/cwd" 2>/dev/null || true
  elif command -v lsof > /dev/null 2>&1; then
    # lsof fails for a process that has just gone: that is "cannot be read".
    lsof -a -p "$1" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' || true
  fi
}

# Writes <line> into <file>, whole or not at all: through a file beside it
# and a rename. Nothing here may fail the gate.
write_record() { # <file> <line>
  { printf '%s\n' "$2" > "$1.$$" && mv -f "$1.$$" "$1"; } 2>/dev/null \
    || rm -f "$1.$$" 2>/dev/null || true
}

# Takes the checkout for this gate: writes its line into <run file>, unless
# a file is already there. The file is made whole and under another name,
# and given its name by a link, which fails when the name is taken: of two
# gates that start in the same moment only one gets it, and a record nobody
# could judge is never written over. Sets RUN_RECORD when this gate holds
# the checkout, and leaves it empty when it does not; with no record the
# gate runs the same, and the next gate has nothing to act on.
claim_checkout() { # <run file>
  local identity
  case "$1" in /?*) ;; *) return 0 ;; esac
  identity="$(process_identity "$GATE_PID")"
  [ -n "$identity" ] || return 0
  GATE_LINE="gate $GATE_PID ${identity#* * }"
  if { printf '%s\n' "$GATE_LINE" > "$1.$$" && ln "$1.$$" "$1"; } 2>/dev/null; then
    RUN_RECORD="$1"
  fi
  rm -f "$1.$$" 2>/dev/null || true
}

# Gives the checkout back: removes the file, if it is still this gate's.
# Run when the gate exits, however it exits.
release_checkout() {
  local file="$RUN_RECORD" line=""
  RUN_RECORD=""
  PHASE_RUN_FILE=""
  [ -n "$file" ] || return 0
  { IFS= read -r line; } 2>/dev/null < "$file" || true
  case "$line" in
    "$GATE_LINE"|"$GATE_LINE, run "*) rm -f "$file" 2>/dev/null || true ;;
  esac
  rm -f "$file.$$" 2>/dev/null || true
}

# Adds the phase whose leader is <pid> to PHASE_RUN_FILE as this gate's
# test run. Only a process that leads its own group is written down,
# because the group is what gets stopped later.
note_run() { # <leader pid>
  [ -n "$PHASE_RUN_FILE" ] || return 0
  local identity
  identity="$(process_identity "$1")"
  [ -n "$identity" ] && [ "${identity%% *}" = "$1" ] || return 0
  write_record "$PHASE_RUN_FILE" "$GATE_LINE, run $1 ${identity#* * }"
}

# Takes the test run out of the file again: the phase has ended, and the
# gate still holds the checkout.
forget_run() {
  local file="$PHASE_RUN_FILE"
  PHASE_RUN_FILE=""
  [ -z "$file" ] || write_record "$file" "$GATE_LINE"
}

# Says in one line that <run file> names nothing to stop, and removes it.
stale_run() { # <run file> <why>
  local end="and the record was removed"
  rm -f "$1" 2>/dev/null || true
  [ ! -e "$1" ] && [ ! -L "$1" ] || end="and the record could not be removed"
  echo "gate: pre-flight: the record an earlier gate left in this checkout was stale ($2). Nothing was stopped, $end."
}

# "<pid> <when it started>" as given, when it is a pid that may be acted on
# followed by a start time, and nothing otherwise. The pid is digits only,
# with no leading zero, seven at most, and never 1: the group of process 1
# is every process there is.
checked_pair() { # <text>
  case "$1" in *" "?*) ;; *) return 0 ;; esac
  case "${1%% *}" in ""|0*|1|*[!0-9]*|????????*) return 0 ;; esac
  echo "$1"
}

# What judge_record exits with when a gate is running in the checkout.
GATE_IS_RUNNING=3

# Acts on what <run file> says.
#
# The gate in it is still running (a process with that pid, started at
# exactly that time), or may be (a process with that pid that `ps` gave no
# reading of): nothing is signaled, the file is left as it is, one line
# says so, and the status is GATE_IS_RUNNING, on which the caller fails the
# gate.
#
# The gate in it is gone: no process has that pid, or the one that has it
# started at another time. Its test run is stopped only when all of this
# holds: a process with the run's pid is running; it started at exactly the
# time written down, so it is that process and not a later one given the
# same pid; it leads its process group; and its working directory is inside
# <checkout root>. Then the group and every process under the leader get
# TERM, five seconds to end, and KILL (stop_tree, which is also what stops
# a phase at its limit).
#
# In every other case, a file in another form included, nothing is
# signaled and the file is removed. No process is looked for by name or by
# parent: one that is not in the file is never stopped, whatever it looks
# like.
judge_record() { # <run file> <checkout root, as a physical path>
  local file="$1" root="$2" line="" more="" gate="" run="" running="" pid born identity state cwd left
  [ -e "$file" ] || [ -L "$file" ] || return 0
  { IFS= read -r line; read -r more; } 2>/dev/null < "$file" || true
  case "$line" in
    "gate "*", run "*)
      gate="${line%%, run *}"
      gate="$(checked_pair "${gate#gate }")"
      run="$(checked_pair "${line#*, run }")"
      [ -n "$run" ] || gate=""
      ;;
    "gate "*) gate="$(checked_pair "${line#gate }")" ;;
  esac
  if [ -z "$gate" ] || [ -n "$more" ]; then
    stale_run "$file" "it is not a gate and its start time, with or without a test run and its start time"
    return 0
  fi
  pid="${gate%% *}"
  identity="$(process_identity "$pid")"
  state="${identity#* }"
  if [ -z "$identity" ]; then
    # `ps` gave nothing. That is its answer for a process that is gone, and
    # it is also all there is when `ps` itself could not run. So the shell
    # is asked too, which takes no new process: when it finds one with that
    # pid, nothing here can tell whether the gate is running, and a gate
    # that may be running is never taken to be gone.
    ! kill -0 "$pid" 2>/dev/null || running=1
  else
    # One that has exited and not been collected yet is not running, and one
    # that started at another time is another process.
    case "${state%% *}" in
      Z*) ;;
      *) [ "${identity#* * }" != "${gate#* }" ] || running=1 ;;
    esac
  fi
  if [ -n "$running" ]; then
    echo "gate: FAILED. Another gate is running in this checkout (process $pid). Wait for it, or stop it, and run the gate again."
    return "$GATE_IS_RUNNING"
  fi
  if [ -z "$run" ]; then
    stale_run "$file" "the gate that wrote it is gone, and it names no test run"
    return 0
  fi
  pid="${run%% *}"
  born="${run#* }"
  identity="$(process_identity "$pid")"
  state="${identity#* }"
  case "${state%% *}" in
    ""|Z*)
      stale_run "$file" "process $pid is not running"
      return 0
      ;;
  esac
  if [ "${identity#* * }" != "$born" ]; then
    stale_run "$file" "process $pid started at another time, so it is another process"
    return 0
  fi
  if [ "${identity%% *}" != "$pid" ]; then
    stale_run "$file" "process $pid does not lead a process group"
    return 0
  fi
  cwd="$(process_cwd "$pid")"
  case "$cwd" in
    "")
      stale_run "$file" "the working directory of process $pid could not be read"
      return 0
      ;;
    "$root"|"$root"/*) ;;
    *)
      stale_run "$file" "process $pid is working outside this checkout"
      return 0
      ;;
  esac
  left="$(stop_tree "$pid" "$pid" | tr '\n' ' ' | sed 's/ $//')" || true
  rm -f "$file" 2>/dev/null || true
  if [ -n "$left" ]; then
    echo "gate: pre-flight: could not stop these processes of the gateway test run an earlier gate left running in this checkout: $left"
  else
    echo "gate: pre-flight: stopped the gateway test run an earlier gate left running in this checkout (process group $pid)."
  fi
}

# How long the pre-flight gets, all of it: reading the file, asking `ps`
# and `lsof`, and the stop. It runs in a process group of its own, so past
# this the gate ends every command it started with one signal and goes on.
PREFLIGHT_SECONDS=30

# The pre-flight that is running, and the file it writes its one line into,
# for the signal handler below.
PREFLIGHT_PID=""
PREFLIGHT_SAID=""

# Whether <pid> is a background job of this shell that has not ended. Asked
# of the shell's own list of jobs and never of the process table: the pid
# of a job that has ended may name somebody else's process by now.
job_running() { # <pid>
  local running
  running="$(jobs -pr)"
  case "
$running
" in
    *"
$1
"*) return 0 ;;
  esac
  return 1
}

# Ends the pre-flight, with every command it started if it is still
# running, and prints what it had said.
end_preflight() {
  local pid="$PREFLIGHT_PID" said="$PREFLIGHT_SAID"
  PREFLIGHT_PID=""
  PREFLIGHT_SAID=""
  [ -n "$pid" ] || return 0
  ! job_running "$pid" || kill -KILL -- "-$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
  [ -n "$said" ] || return 0
  cat "$said" 2>/dev/null || true
  rm -f "$said"
}

# Before the gateway's phases: acts on the file an earlier gate left in
# this checkout (judge_record). With no file, which is the usual case, it
# starts nothing. A gate that is still running in the checkout fails this
# one: the fixed line, and exit 1. Nothing else here fails the gate, and
# nothing holds it up: past PREFLIGHT_SECONDS the pre-flight is ended where
# it stands and the gate goes on, with the file left as it is.
#
# It runs with job control on, like a phase, so that one signal to its
# process group ends whatever command it is waiting on. A process group
# that is not the terminal's own may be stopped for writing to the
# terminal, so it writes its line into a file, and the gate prints that.
preflight() { # <run file> <checkout root, as a physical path>
  local file="$1" root="$2" tries=0 status=0
  # Both absolute, and the checkout never the root directory: every
  # directory is inside that one.
  case "$file" in /?*) ;; *) return 0 ;; esac
  case "$root" in /?*) ;; *) return 0 ;; esac
  [ -e "$file" ] || [ -L "$file" ] || return 0
  PREFLIGHT_SAID="$(mktemp "${TMPDIR:-/tmp}/gate-preflight.XXXXXX")" || {
    PREFLIGHT_SAID=""
    return 0
  }
  set -m
  judge_record "$file" "$root" < /dev/null > "$PREFLIGHT_SAID" 2>&1 &
  PREFLIGHT_PID=$!
  set +m
  while job_running "$PREFLIGHT_PID" && [ "$tries" -lt $((PREFLIGHT_SECONDS * 5)) ]; do
    sleep 0.2
    tries=$((tries + 1))
  done
  if job_running "$PREFLIGHT_PID"; then
    end_preflight
    echo "gate: pre-flight: not finished in $(say_duration "$PREFLIGHT_SECONDS"), so it was ended there. The gate goes on, and the record an earlier gate left in this checkout is left as it is."
    return 0
  fi
  wait "$PREFLIGHT_PID" 2>/dev/null || status=$?
  end_preflight
  [ "$status" -ne "$GATE_IS_RUNNING" ] || exit 1
  [ "$status" -eq 0 ] \
    || echo "gate: pre-flight: ended with status $status before it had decided. The gate goes on, and the record an earlier gate left in this checkout is left as it is."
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
  note_run "$leader"
  watch_phase "$leader" "$PHASE_DIR" "$stall" "$budget" > /dev/null 2>&1 &
  PHASE_WATCHER=$!
  wait "$leader" 2>/dev/null || status=$?
  # The phase has ended, by itself or stopped, and its leader has been
  # collected: that pid is free from here on. The watcher is told before
  # anything else, and nothing below signals by that pid. The file a later
  # gate reads names that pid too, as this gate's test run, and it goes.
  : > "$PHASE_DIR/ended"
  PHASE_PID=""
  forget_run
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
  end_preflight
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
  # The phase is stopped and the gate is ending, so there is nothing for a
  # later gate to find.
  release_checkout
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
