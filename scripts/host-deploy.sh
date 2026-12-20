#!/bin/bash
# The host's side of a deploy (SCRUM-394). It runs on the production host, as
# root, and is the only thing a deploy request can reach.
#
#   host-deploy request "<line>"     # what the deploy key is forced to run
#   host-deploy previous <surface>   # an operator on the host, GitHub not needed
#   host-deploy status
#   host-deploy --self-test          # anywhere; touches no container
#
# A request line is one of exactly these, single spaces, nothing else:
#   deploy <surface> <sha> <digest>
#   deploy gateway <sha> <digest> zerodiff
#   rollback <surface> <sha>
#   status
#
# `zerodiff` asks for the access check before the start (see zd_run). It is
# one fixed word, accepted on a gateway deploy only, and carries no command
# and no number.
#
# Exit status: 0 done, 3 refused, 1 failed (what was running is put back),
# 4 stopped by the access check (nothing was started or stopped).
#
# It is installed by a person, to a fixed path, from a commit on main. A deploy
# never updates it: a deploy that could replace the thing that validates
# deploys would make the validation decorative. Its answer to a request starts
# with its own checksum, so a copy that has drifted from the repository is seen.
#
# What it guarantees for `deploy`:
#   - The surface is in the list in surface_spec. The sha is 40 hex characters
#     and the digest is a sha256. Anything else is refused before anything runs.
#   - The image is pulled by digest, from this repository's registry namespace
#     and from nowhere else. A tag is never read.
#   - The commit is on main, and it is NEWER than the one running: both are
#     asked of GitHub's public API, and no answer is a refusal. So a stolen
#     deploy key cannot put an old image back, except the one step `rollback`
#     allows.
#   - The image's revision label is the sha that was asked for.
#   - With `zerodiff`, the access check runs from the new image, by digest,
#     after the pull and before the start. Unless it passes, nothing is
#     started or stopped and the record is not written.
#   - After the start, the container is running the requested image and the
#     surface itself reports that sha (ctr_sha says how, per surface). If
#     either is not so, what was running is started again and the record is
#     left as it was. "What was running" is asked of the host: the image
#     the record names as current when that is what the container is on, and
#     otherwise the image the container was found on, whoever started it.
#   - "Newer than the one running" is judged the same way: against the commit
#     the running container reports when it is not the recorded image. If such
#     a container cannot say which commit it is, the request is refused. So
#     is any request when the host cannot be asked what is running, and any
#     request for a surface marked `keep` that has no container at all.
#   - A surface marked `keep` in surface_spec is never taken down by this
#     script. It is recreated on a new image or left alone.
#   - The record (current and previous image per surface) is written only
#     after that check passes.
#   - KEEP images per surface stay on the host, the current one and its
#     previous always among them, so a rollback works with the registry
#     unreachable. A request that is refused or fails removes only an image
#     that same request brought in, never one that was there.
#
# A deploy or a rollback that has started finishes even if whoever asked for
# it goes away: a hangup or a closed connection does not stop it before the
# put-back or before the record. Its outcome is then in the host's log and in
# `status`, not in an answer nobody is reading.
#
# What it guarantees for `rollback`: it starts the image recorded as previous,
# only if that is the commit named, and only while the surface is still on
# the image this script deployed last. Nothing is pulled and nothing is asked
# of GitHub.
#
# What it does NOT do, so its output is not read as more than it is:
#   - It cannot tell who published an image. Anyone who can push to this
#     repository's registry namespace can publish one whose label names any
#     commit. Choosing the digest from the build that ran on main is the
#     deploy workflow's job (release.yml). So the deploy key together with
#     push access to a branch is enough to start an image of one's choosing,
#     under the limits of the surface's compose file, on the network the
#     gateway is on.
#   - It does not stop a holder of the key from using up the hour's
#     unauthenticated reads of GitHub, after which deploys are refused until
#     the hour is over. A rollback asks GitHub nothing and still works.
#   - It does not render an env file, run a migration or touch a database.
#     The gateway's compose file reads an env file that is already on the
#     host, under this script's folder, and is kept current by a person;
#     this script only checks it is there. That file is INPUT to this script,
#     written by the operator account, not something this script vouches for:
#     whoever can write it decides the gateway's environment. A commit that
#     needs a migration needs it run first, by hand.
#   - It does not install or update the compose files it uses. A person does.
#     `status` prints each one's checksum so the deploy workflow can compare
#     it with the copy on main before it asks for anything.
#   - `rollback` returns only to the image this script itself replaced. A
#     deploy over an image something else started (the first time this script
#     deploys a surface, or after the scripted path was used) records no
#     previous at all: not that image, and not the older one the record still
#     named. The way back from such a deploy is whatever started that image.
#   - It does not stop a holder of the key from restarting a surface by asking
#     for a newer commit that then fails its check. What was running is put
#     back each time.
#   - On a surface that may be absent (the canary), when the container is gone
#     the record is all there is: a commit is ordered against the recorded
#     one, and a failed start is put back to the recorded image, although
#     nothing was running. A surface marked `keep` never gets that far.
#   - `previous` and `rollback` do not check that the older image is a good
#     idea. They are the undo.
set -euo pipefail
# The path, the locale the patterns below are read in, and the variables
# docker and curl would take a daemon, a config or a proxy from are set or
# cleared here. That is a second line: the first is sudo, which must reset
# the environment before this script starts.
PATH=/usr/sbin:/usr/bin:/sbin:/bin
LC_ALL=C
HOME=/root
export PATH LC_ALL HOME
unset DOCKER_HOST DOCKER_CONFIG DOCKER_CONTEXT DOCKER_TLS_VERIFY DOCKER_CERT_PATH \
  COMPOSE_FILE COMPOSE_PROJECT_NAME COMPOSE_PROFILES COMPOSE_ENV_FILES \
  HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy \
  CURL_CA_BUNDLE SSL_CERT_FILE SSL_CERT_DIR
umask 022

REPO="datatorag/mcp-gateway"
REGISTRY_PREFIX="ghcr.io/$REPO"
API="https://api.github.com/repos/$REPO"
ROOT="/opt/datatorag-deploy"
STATE_DIR="$ROOT/state"
KEEP=5
SELF="$0"

SURFACES="canary gateway"
# <surface> -> "<compose file> <compose project> <service> <image variable>
#               <env file, or -> <down|keep>".
# The last field says what a failed first start may do when nothing was
# running before: `down` removes the project again, `keep` never does.
# A new surface is its name in SURFACES, one line here, one compose file, and
# a case in ctr_sha.
surface_spec() {
  case "$1" in
    canary) echo "$ROOT/compose/canary.yml dtr-canary canary CANARY_IMAGE - down" ;;
    # The gateway keeps the compose project it has always had, so its
    # container, its plugin volume and its network are the same ones. Its env
    # file lives beside the compose files, outside any checkout: a person
    # renders it there (scripts/render-env.sh), and the scripted deploy path
    # reads the same file.
    gateway) echo "$ROOT/compose/gateway.yml docker gateway GATEWAY_IMAGE $ROOT/env/gateway.env keep" ;;
    *) return 1 ;;
  esac
}

valid_sha() { [[ "$1" =~ ^[0-9a-f]{40}$ ]]; }
valid_digest() { [[ "$1" =~ ^sha256:[0-9a-f]{64}$ ]]; }
valid_image_id() { [[ "$1" =~ ^sha256:[0-9a-f]{64}$ ]]; } # a local image, by its id
image_ref() { echo "$REGISTRY_PREFIX/$1@$2"; } # <surface> <digest>

# Sets REQ_ACTION, REQ_SURFACE, REQ_SHA, REQ_DIGEST and REQ_ZERODIFF (yes or
# no), or fails. The line must be exactly what this function would print back:
# no second space, no tab, no newline, no character outside the ones a request
# is made of.
parse_request() {
  local line="$1" a="" b="" c="" d="" e="" extra=""
  REQ_ACTION="" REQ_SURFACE="" REQ_SHA="" REQ_DIGEST="" REQ_ZERODIFF=no
  case "$line" in "" | *[!a-z0-9:\ ]*) return 1 ;; esac
  read -r a b c d e extra <<<"$line"
  [ -z "$extra" ] || return 1
  case "$a" in
    status)
      [ "$line" = "status" ] || return 1 ;;
    rollback)
      [ "$line" = "rollback $b $c" ] || return 1
      surface_spec "$b" >/dev/null && valid_sha "$c" || return 1 ;;
    deploy)
      if [ -z "$e" ]; then
        [ "$line" = "deploy $b $c $d" ] || return 1
      else
        # The access check ships in the gateway's image, so only a gateway
        # deploy may ask for it, and only with this one word.
        [ "$e" = zerodiff ] && [ "$b" = gateway ] && [ "$line" = "deploy $b $c $d $e" ] || return 1
      fi
      surface_spec "$b" >/dev/null && valid_sha "$c" && valid_digest "$d" || return 1 ;;
    *) return 1 ;;
  esac
  REQ_ACTION="$a" REQ_SURFACE="$b" REQ_SHA="$c" REQ_DIGEST="$d"
  if [ -n "$e" ]; then REQ_ZERODIFF=yes; fi
}

# ---- everything that touches the world; the self-test replaces these --------

script_sum() { sha256sum "$SELF" | cut -d' ' -f1; }
file_sum() { sha256sum "$1" 2>/dev/null | cut -d' ' -f1; }
readable() { [ -r "$1" ]; }
record() { logger -t host-deploy -- "$1" 2>/dev/null || true; } # the host's own log
take_lock() {
  exec 9>"$STATE_DIR/lock"
  flock -n 9
}
# One public, unauthenticated read. Bounded in time and in size. -q first: no
# curlrc is read.
api() {
  curl -q --fail --silent --show-error --proto '=https' --tlsv1.2 \
    --max-time 20 --max-filesize 20000000 \
    -H 'Accept: application/vnd.github+json' "$API/$1"
}
# Every docker call that waits on something outside this script has a limit,
# so a registry or a container that never answers cannot hold the lock.
img_pull() { timeout 600 docker pull --quiet "$1" >/dev/null; }
img_present() { docker image inspect "$1" >/dev/null 2>&1; }
img_label() { docker image inspect "$1" --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}'; }
img_remove() { docker image rm "$1" >/dev/null 2>&1; }
compose_for() { # <surface> <image reference> <compose arguments...>
  local file project service var envfile fresh surface="$1" ref="$2"
  shift 2
  read -r file project service var envfile fresh <<<"$(surface_spec "$surface")"
  export "$var=$ref"
  local base=(--project-name "$project" --file "$file")
  if [ "$envfile" != - ]; then base+=(--env-file "$envfile"); fi
  # --no-build and --pull never: this script decided what runs, by digest,
  # and compose must not fetch or build anything on its own.
  case "$1" in
    up) timeout 180 docker compose "${base[@]}" up --detach --no-build --pull never "$service" ;;
    down) timeout 180 docker compose "${base[@]}" down ;;
    # The service's own containers, stopped ones included, and not the
    # one-off containers `compose run` leaves behind. Asked of docker by
    # label, so it needs neither the compose file nor the env file.
    ps) timeout 30 docker ps --all --quiet \
      --filter "label=com.docker.compose.project=$project" \
      --filter "label=com.docker.compose.service=$service" \
      --filter "label=com.docker.compose.oneoff=False" ;;
  esac
}
svc_up() { compose_for "$1" "$2" up; }           # <surface> <image reference>
svc_down() { compose_for "$1" "$2" down; }       # only this surface's project
# The ids of the surface's containers, stopped ones included: none, one, or
# (which is never right) more. It fails when the host could not be asked;
# that is not "none".
svc_container() { compose_for "$1" "$2" ps; }
ctr_image() { docker inspect "$1" --format '{{ .Config.Image }}'; }
ctr_image_id() { docker inspect "$1" --format '{{ .Image }}'; }
ctr_running() { [ "$(docker inspect "$1" --format '{{ .State.Running }}' 2>/dev/null)" = true ]; }
# <surface> <container>: the commit the running surface says it is. It prints
# nothing and fails until the surface answers as healthy.
ctr_sha() {
  case "$1" in
    canary)
      timeout "$ASK_LIMIT" docker exec "$2" node -e \
        "fetch('http://127.0.0.1:8080/health',{signal:AbortSignal.timeout(5000)}).then(r=>r.json()).then(j=>console.log(j.sha)).catch(()=>process.exit(1))" ;;
    # The gateway's /health does not name a commit. The commit is the one its
    # image was built with, read inside the container, and it counts only
    # once the gateway itself answers ok.
    gateway)
      timeout "$ASK_LIMIT" docker exec "$2" node -e \
        "fetch('http://127.0.0.1:80/health',{signal:AbortSignal.timeout(5000)}).then(r=>r.json()).then(j=>{if(j.status!=='ok')process.exit(1);console.log(process.env.GATEWAY_SHA||'')}).catch(()=>process.exit(1))" ;;
  esac
}
# How many seconds a surface has to report its commit after a start. One ask
# is cut off after ASK_LIMIT seconds, inside the container and from outside,
# so the whole wait is at most this plus one ask.
health_seconds() { case "$1" in gateway) echo 120 ;; *) echo 40 ;; esac; }
HEALTH_WAIT=2
ASK_LIMIT=10
# The access check, asked for with `zerodiff`: a read-only comparison shipped
# in the gateway's image. The command is fixed here and nowhere else, and
# takes no argument; a request only turns it on. It runs in a container of
# its own, removed when it ends, on the new image by digest (already pulled,
# so docker fetches nothing).
#
# Its environment is at most two variables and nothing else of the gateway's:
# DATABASE_URL, and GWS_RUN_ALLOWED_ACCOUNTS when the gateway's env file sets
# it (both sides of the comparison read the gws_run allowlist, and the
# gateway itself runs with it), each read from that file as a plain line,
# never sourced. Each reaches docker in docker's own environment and is
# named, without its value, on the command line (`--env NAME`), so no value
# is ever in an argument list that ps or a log could show. Neither value is
# printed or logged: one is a credential, the other holds addresses. The env
# file is not passed and not mounted. The command builds its database client from that variable alone,
# and makes its own session read only, with a 30 s statement limit and a 5 s
# lock wait; nothing here sets those.
#
# The container gets as little as the command needs. It is not on the
# gateway's network but on docker's default bridge, outbound only, so it
# cannot reach the gateway's own ports. It runs as the image's unprivileged
# `node` account (uid 1000; the image's files are readable by it), with every
# capability dropped, no new privileges, a read-only root filesystem and a
# small /tmp, at most ZD_PIDS processes, one CPU, ZD_MEMORY of memory and no
# swap (running out ends it as a failed check), and no log kept by docker.
# It mounts no volume and publishes no port. Its stderr is dropped here and
# its stdout is capped at ZD_CAP bytes; zd_answer decides what reaches the
# answer and what reaches only the host's log.
# <image reference> <database url> [<gws_run allowlist>]: sets ZD_OUT to
# the check's stdout, its
# last newline kept, so a line cut short can be told from a whole one. Its
# exit status is the check's (0 PASS, 1 FAIL, 2 INCOMPLETE or a refusal),
# 124 when it ran out of time, ZD_CAPPED when it printed more than the cap,
# or docker's own.
ZD_LIMIT=300
ZD_CAP=65536
ZD_CAPPED=200
ZD_MEMORY=256m
ZD_PIDS=64
zd_run() {
  local name="dtr-access-zero-diff-$$" rc started=$SECONDS pass=(--env DATABASE_URL)
  # The allowlist is named only when the env file set it; its value is in
  # docker's environment either way, and an empty one is never forwarded.
  if [ "$#" -ge 3 ]; then pass+=(--env GWS_RUN_ALLOWED_ACCOUNTS); fi
  # One byte past the cap is read, so going over is seen. The exit status
  # rides after the output, behind its last `|`, and is cut off here.
  ZD_OUT=$(DATABASE_URL="$2" GWS_RUN_ALLOWED_ACCOUNTS="${3:-}" \
    timeout --kill-after=10 "$ZD_LIMIT" docker run --rm --pull never --name "$name" \
    --network bridge --user node --cap-drop ALL --security-opt no-new-privileges \
    --read-only --tmpfs /tmp:rw,noexec,nosuid,size=16m \
    --pids-limit "$ZD_PIDS" --cpus 1 --memory "$ZD_MEMORY" --memory-swap "$ZD_MEMORY" \
    --log-driver none "${pass[@]}" \
    "$1" node dist/access-zero-diff.js 2>/dev/null \
    | head -c $((ZD_CAP + 1)); echo "|${PIPESTATUS[0]}")
  rc=${ZD_OUT##*|}
  ZD_OUT=${ZD_OUT%|*}
  # Killed after ignoring the stop signal at the limit is a timeout too.
  if [ "$rc" = 137 ] && [ $((SECONDS - started)) -ge "$ZD_LIMIT" ]; then rc=124; fi
  if [ "${#ZD_OUT}" -gt "$ZD_CAP" ]; then
    ZD_OUT=${ZD_OUT:0:$ZD_CAP}
    rc=$ZD_CAPPED
  fi
  # When the docker client was stopped, or ended on something other than the
  # check's own exit (a broken pipe at the cap, for one), the container may
  # still be running.
  case "$rc" in
    0 | 1 | 2 | 137) ;;
    *) timeout 30 docker rm --force "$name" >/dev/null 2>&1 || true ;;
  esac
  return "$rc"
}

# ---- decisions -------------------------------------------------------------

# An answer line. Nobody may be listening any more (see stay_to_the_end), and
# that must not end the work, so a failed write is not an error.
#
# It is written by a separate program, not by the shell's own echo, on
# purpose. When the shell's echo fails to write, some versions of bash keep
# the unwritten line in a buffer and let it out later into the next `$( )`,
# so the value a command substitution returns would start with an old answer
# line: the recorded digest, for one. Seen with bash 3.2 in this script's own
# self-test. A separate program has no buffer to leave behind.
say() { /bin/echo "host-deploy: $1" || true; }
# Once a deploy or a rollback has the lock, it finishes whatever happens to
# the connection that asked for it. If the caller goes away (a cancelled or
# timed-out workflow job, a dropped ssh session), the hangup and the closed
# pipe must not stop the script between a failed start and the put-back, or
# between a good start and the record. The host's log still gets every
# outcome, and `status` shows the record afterwards.
stay_to_the_end() { trap '' HUP PIPE; }
refuse() { say "REFUSED. $1"; record "refused: $1"; exit 3; }
fail() { say "FAILED. $1"; record "failed: $1"; exit 1; }

# ---- the access check's answer ---------------------------------------------

# What the check prints goes two ways. The answer is read in a public log,
# so it gets the verdict line alone, and never a digit: production counts do
# not belong there. The host's own log (record) gets the check's lines of its
# own shape, counts included: the prefix, at most ZD_LINE_MAX characters,
# only letters, digits, spaces, colons, parentheses, underscores, hyphens and
# periods, no word shaped like an id (ten digits in a row, or eight
# characters or more mixing digits with letters or hyphens), at most
# ZD_LINES_MAX lines. Everything else is dropped, logged nowhere.
ZD_LINE_MAX=160
ZD_LINES_MAX=40
zd_id_shaped() { # <line>
  local w
  # The line holds only the safe characters by now, none of them a glob.
  for w in $(tr ':()' '   ' <<<"$1"); do
    [[ "$w" =~ [0-9]{10} ]] && return 0
    [ "${#w}" -ge 8 ] && [[ "$w" =~ [0-9] ]] && [[ "$w" =~ [A-Za-z_-] ]] && return 0
  done
  return 1
}
# <line>: one of the three verdicts, in lowercase words for a reason, with
# no digit anywhere.
zd_verdict_shaped() {
  local shape='^access zero-diff: (PASS|FAIL|INCOMPLETE \([a-z_ ]{1,60}\))$'
  case "$1" in *[0-9]*) return 1 ;; esac
  [[ "$1" =~ $shape ]]
}
# Only whole lines count: a last line with no newline after it was cut off
# (by the cap, or by the check dying mid-write), so it is dropped. Sets
# ZD_LAST to the last whole line the check printed, before any filtering: the
# verdict is that line or nothing, so a line printed after PASS, whatever it
# is, means no PASS. It writes nothing to the answer: zd_check relays the
# verdict, and only when the exit agrees with it.
zd_answer() { # <the check's stdout, its last newline kept>
  local line n=0 shape='^access zero-diff: [A-Za-z0-9 :()_.-]*$' whole
  whole=${1%"${1##*$'\n'}"}
  ZD_LAST=${whole%$'\n'}
  ZD_LAST=${ZD_LAST##*$'\n'}
  while IFS= read -r line; do
    [ "${#line}" -le "$ZD_LINE_MAX" ] || continue
    [[ "$line" =~ $shape ]] || continue
    ! zd_id_shaped "${line#access zero-diff: }" || continue
    n=$((n + 1))
    [ "$n" -le "$ZD_LINES_MAX" ] || break
    record "$line"
  done <<<"$whole"
}
# <file> <key>: the value of the key, from a plain unquoted KEY=value line as
# render-env writes it, printed for the caller to keep in a variable. The
# file is read as text, line by line, never sourced. The line must be
# exactly the key, `=`, and the value, from its first character; the value
# must not be empty, must hold no tab or carriage return, and must not start
# with a quote. Quotes are refused, not stripped. When the key appears more
# than once in that form, the last wins. Any other line that sets the key
# (with `export `, with spaces around `=`, indented) makes the whole answer
# unusable, as does a bad value: it fails rather than guess.
# Exit 0 with the value, 1 when no line sets the key, 2 when it is unusable.
env_file_value() {
  local line v="" found=0 odd=0 other="^[[:space:]]*(export[[:space:]]+)?$2[[:space:]]*="
  [ -r "$1" ] || return 1
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      "$2="*)
        found=1
        v=${line#"$2="}
        case "$v" in
          "" | *$'\t'* | *$'\r'* | \"* | \'*) odd=1 ;;
        esac ;;
      *) if [[ "$line" =~ $other ]]; then odd=1 found=1; fi ;;
    esac
  done <"$1"
  [ "$found" = 1 ] || return 1
  [ "$odd" = 0 ] || return 2
  printf '%s' "$v"
}
# <file>: the database URL, which holds no space at all. Fails otherwise.
zd_database_url() {
  local v
  v=$(env_file_value "$1" DATABASE_URL) || return 1
  case "$v" in *[[:space:]]*) return 1 ;; esac
  printf '%s' "$v"
}
# <file>: the gws_run allowlist: addresses (letters, digits, and . _ % + - @),
# separated by commas, single spaces allowed between them and nowhere else.
# Exit 0 with the value, 1 when the file does not set it (the gateway then
# runs without one too), 2 when the line is there but unusable.
zd_allowlist() {
  local v rc=0 shape='^[A-Za-z0-9._%+@,-]+( [A-Za-z0-9._%+@,-]+)*$'
  v=$(env_file_value "$1" GWS_RUN_ALLOWED_ACCOUNTS) || rc=$?
  [ "$rc" = 0 ] || return "$rc"
  [[ "$v" =~ $shape ]] || return 2
  printf '%s' "$v"
}
# <surface> <image reference>: 0 when the check passed.
# Otherwise one line says why, and it fails. The database URL lives in a
# local variable for this one call and is never written anywhere.
zd_check() {
  local envfile url allow arc=0 rc=0 why
  envfile=$(surface_spec "$1" | cut -d' ' -f5)
  if ! url=$(zd_database_url "$envfile" 2>/dev/null); then
    why="access zero-diff check failed: no usable DATABASE_URL in the env file; not deploying"
    say "$why"
    record "$why"
    return 1
  fi
  allow=$(zd_allowlist "$envfile" 2>/dev/null) || arc=$?
  if [ "$arc" = 2 ]; then
    why="access zero-diff check failed: no usable GWS_RUN_ALLOWED_ACCOUNTS in the env file; not deploying"
    say "$why"
    record "$why"
    url=""
    return 1
  fi
  if [ "$arc" = 0 ]; then zd_run "$2" "$url" "$allow" || rc=$?; else zd_run "$2" "$url" || rc=$?; fi
  url="" allow=""
  zd_answer "$ZD_OUT"
  ZD_OUT=""
  # An exit means what the check says only when the last line it printed
  # agrees: PASS with 0, FAIL with 1, INCOMPLETE with 2. Only then is that
  # verdict line relayed. Node also exits 1 when the file is missing or a
  # promise is left unhandled, and 2 is also a refusal (one line on stderr,
  # dropped). Anything else is a failed check, said with the fixed line alone
  # and no verdict. These lines hold no digit either.
  why="access zero-diff check failed; not deploying"
  case "$rc/$ZD_LAST" in
    "0/access zero-diff: PASS") say "$ZD_LAST"; return 0 ;;
    "1/access zero-diff: FAIL") say "$ZD_LAST"; why="access zero-diff found a difference; not deploying" ;;
    "2/access zero-diff: INCOMPLETE ("*)
      if zd_verdict_shaped "$ZD_LAST"; then say "$ZD_LAST"; why="access zero-diff incomplete; not deploying"; fi ;;
    124/*) why="access zero-diff check timed out; not deploying" ;;
  esac
  say "$why"
  record "$why (exit $rc)"
  return 1
}

state_file() { echo "$STATE_DIR/$1.json"; }
# <surface> <jq path>: a value from the record, or nothing.
state_get() {
  local f
  f=$(state_file "$1")
  [ -f "$f" ] || return 0
  jq -r "$2 // empty" "$f"
}
state_check() {
  local f
  f=$(state_file "$1")
  [ ! -f "$f" ] || jq -e 'type == "object"' "$f" >/dev/null 2>&1 \
    || fail "The record for $1 cannot be read. Nothing was changed."
}
state_write() { # <surface> <json>
  local f tmp
  f=$(state_file "$1")
  tmp="$f.new"
  printf '%s\n' "$2" >"$tmp"
  mv "$tmp" "$f"
}

# <sha> <current sha or empty>: refuse unless the commit is on main and, when
# something is running, newer than it.
check_order() {
  local sha="$1" current="$2" main relation
  main=$(api "git/ref/heads/main" | jq -r '.object.sha // empty') || main=""
  valid_sha "$main" || refuse "Could not read main from GitHub, so the commit's place on it is unknown."
  relation=$(api "compare/$sha...$main?per_page=1" | jq -r '.status // empty') || relation=""
  case "$relation" in
    ahead | identical) ;;
    "") refuse "Could not ask GitHub whether $sha is on main." ;;
    *) refuse "$sha is not on main." ;;
  esac
  [ -n "$current" ] || return 0
  relation=$(api "compare/$current...$sha?per_page=1" | jq -r '.status // empty') || relation=""
  case "$relation" in
    ahead) ;;
    "") refuse "Could not ask GitHub whether $sha is newer than what is running." ;;
    *) refuse "$sha is not newer than the commit that is running. Going back is a rollback, and only to the previous image." ;;
  esac
}

# <surface> <image reference> <sha>: start it and prove it is what was asked for.
start_and_check() {
  local surface="$1" ref="$2" sha="$3" out cid answer="" limit until
  limit=$(health_seconds "$surface")
  if ! out=$(svc_up "$surface" "$ref" 2>&1); then
    # Why goes to the host's own log. The answer to the caller is read in a
    # public place and holds only this script's sentences.
    say "The service did not start. The host's log has the reason."
    record "compose: $(printf '%s' "$out" | tail -5 | tr '\n' ' ')"
    return 1
  fi
  cid=$(svc_container "$surface" "$ref" 2>/dev/null | head -1) || cid=""
  [ -n "$cid" ] || { say "No container exists for $surface after the start."; return 1; }
  [ "$(ctr_image "$cid" 2>/dev/null)" = "$ref" ] \
    || { say "The container is not running the requested image."; return 1; }
  until=$((SECONDS + limit))
  while :; do
    answer=$(ctr_sha "$surface" "$cid" 2>/dev/null) && [ "$answer" = "$sha" ] && return 0
    [ "$SECONDS" -lt "$until" ] || break
    sleep "$HEALTH_WAIT"
  done
  say "$surface did not report commit $sha within ${limit}s."
  return 1
}

# <surface> <attempted reference> [<image id found running> <its commit>]:
# put back what was running. When the container that was running was not the
# one the record names (this script never deployed the surface, or something
# else has started it since), that is the image it was found on, by its id.
# Otherwise it is what the record says is current. With neither, nothing was
# running.
put_back() {
  local surface="$1" tried="$2" found_id="${3:-}" found_sha="${4:-}" sha digest back fresh
  sha=$(state_get "$surface" .current.sha)
  digest=$(state_get "$surface" .current.digest)
  if [ -n "$found_id" ]; then
    back="$found_id" sha="$found_sha"
  elif [ -n "$digest" ]; then
    back=$(image_ref "$surface" "$digest")
  else
    fresh=$(surface_spec "$surface" | cut -d' ' -f6)
    if [ "$fresh" = down ]; then
      svc_down "$surface" "$tried" >/dev/null 2>&1 || true
      say "Nothing was running before, so $surface was stopped again."
    else
      say "Nothing was running before. $surface is left as the failed start left it and needs a person on the host."
      record "nothing to put back for $surface"
    fi
    return 0
  fi
  if start_and_check "$surface" "$back" "$sha"; then
    say "Put back: $surface is running $sha again."
  else
    say "COULD NOT PUT BACK $surface. It needs a person on the host."
    record "could not put back $surface"
  fi
}

# <surface>: refuse unless a person has put this surface's files on the host.
check_installed() {
  local file project service var envfile fresh
  read -r file project service var envfile fresh <<<"$(surface_spec "$1")"
  readable "$file" || refuse "This host has no compose file for $1. A person installs it. Nothing was changed."
  [ "$envfile" = - ] || readable "$envfile" \
    || refuse "This host has no env file for $1. Nothing was changed."
}

# <surface> <any image reference>: what is on the host for this surface now.
# This is asked of the host, not of the record. The record says what this
# script last deployed; something else (the scripted path, a person) may have
# started a different image since, or the script may never have deployed this
# surface.
#
# Sets LOOK_CID (the container, or empty), LOOK_UP (yes when it is running),
# and, when the container is NOT on the image the record names as current,
# LOOK_FOUND_ID and LOOK_FOUND_SHA: its image and the commit it reports.
#
# Every question here that gets no answer is a refusal: the host could not be
# asked; there is more than one container; a surface marked `keep` has no
# container at all; a container on an image this script did not start cannot
# say which commit it is.
look() {
  local surface="$1" out on digest fresh
  LOOK_CID="" LOOK_UP=no LOOK_FOUND_ID="" LOOK_FOUND_SHA=""
  out=$(svc_container "$surface" "$2" 2>/dev/null) \
    || refuse "Could not ask this host what is running for $surface. Nothing was changed."
  [ "$(grep -c . <<<"$out")" -le 1 ] \
    || refuse "$surface has more than one container on this host. Nothing was changed until a person has looked."
  LOOK_CID=$(head -1 <<<"$out")
  if [ -z "$LOOK_CID" ]; then
    fresh=$(surface_spec "$surface" | cut -d' ' -f6)
    [ "$fresh" = down ] \
      || refuse "$surface has no container on this host. A person starts it; this script only replaces one. Nothing was changed."
    return 0
  fi
  if ctr_running "$LOOK_CID"; then LOOK_UP=yes; fi
  on=$(ctr_image "$LOOK_CID" 2>/dev/null) || on=""
  digest=$(state_get "$surface" .current.digest)
  if [ -z "$digest" ] || [ "$on" != "$(image_ref "$surface" "$digest")" ]; then
    LOOK_FOUND_ID=$(ctr_image_id "$LOOK_CID" 2>/dev/null) || LOOK_FOUND_ID=""
    LOOK_FOUND_SHA=$(ctr_sha "$surface" "$LOOK_CID" 2>/dev/null) || LOOK_FOUND_SHA=""
    valid_image_id "$LOOK_FOUND_ID" && valid_sha "$LOOK_FOUND_SHA" \
      || refuse "$surface is on an image this script did not start, and it does not say which commit it is. Nothing was changed."
  fi
}

do_deploy() {
  local surface="$1" sha="$2" digest="$3" zerodiff="${4:-no}" ref current current_digest started=$SECONDS
  ref=$(image_ref "$surface" "$digest")
  check_installed "$surface"
  state_check "$surface"
  current=$(state_get "$surface" .current.sha)
  current_digest=$(state_get "$surface" .current.digest)

  # A container that is not on the recorded image is "found": the new commit
  # must be newer than the commit IT reports, and a failed start is put back
  # to ITS image.
  look "$surface" "$ref"
  local found_id="$LOOK_FOUND_ID" found_sha="$LOOK_FOUND_SHA" running="$current"
  if [ -n "$found_id" ]; then running="$found_sha"; fi

  if [ -z "$found_id" ] && [ "$current" = "$sha" ] && [ "$current_digest" = "$digest" ]; then
    if [ "$LOOK_UP" = yes ]; then
      say "OK. $surface is already running $sha. Nothing was changed."
      return 0
    fi
    # The recorded image, in a container that exists and is stopped: start it
    # again, and GitHub is not asked. With no container at all there is
    # nothing on the host that agrees with the record, so the commit is
    # ordered like any other, and the recorded one is then "not newer".
    [ -n "$LOOK_CID" ] || check_order "$sha" "$running"
  else
    check_order "$sha" "$running"
  fi

  # An image that was already here may be the one a rollback needs. Only an
  # image this request brings in is this request's to remove.
  local brought=1
  if img_present "$ref"; then brought=0; fi
  img_pull "$ref" 2>/dev/null || fail "Could not pull the image for $surface by its digest. Nothing was changed."
  local label
  label=$(img_label "$ref" 2>/dev/null) || label=""
  if [ "$label" != "$sha" ]; then
    if [ "$brought" = 1 ]; then img_remove "$ref" || true; fi
    refuse "The image's revision label is not $sha. Nothing was changed."
  fi
  local pulled=$((SECONDS - started))

  # Before anything is started or stopped. A check that does not pass ends
  # the request here, with the running container as it was and no record.
  if [ "$zerodiff" = yes ] && ! zd_check "$surface" "$ref"; then
    if [ "$brought" = 1 ]; then img_remove "$ref" || true; fi
    exit 4
  fi

  if ! start_and_check "$surface" "$ref" "$sha"; then
    put_back "$surface" "$ref" "$found_id" "$found_sha"
    if [ "$brought" = 1 ]; then img_remove "$ref" || true; fi
    fail "$surface was not left running $sha. The record is unchanged."
  fi

  local f old new dropped d
  f=$(state_file "$surface")
  old=$(cat "$f" 2>/dev/null) || old=""
  [ -n "$old" ] || old="null"
  # kept: newest first, one entry per digest, the first KEEP of them.
  # previous: what this deploy replaced, and only if that was the recorded
  # image. Over an image something else started, the recorded current is NOT
  # what was replaced, and may be far older than it, so there is no previous
  # and no rollback until the next deploy.
  local over_found=false
  if [ -n "$found_id" ]; then over_found=true; fi
  new=$(jq -n --arg sha "$sha" --arg digest "$digest" --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    --argjson keep "$KEEP" --argjson old "$old" --argjson found "$over_found" '
      ($old // {}) as $o
      | (if $found then null
         elif ($o.current // null) != null and $o.current.digest != $digest
         then $o.current else ($o.previous // null) end) as $prev
      # The new current and its previous go first, so the two images a
      # rollback and a put-back need are never among the ones dropped,
      # however often a commit has been rolled back to.
      | ([{sha: $sha, digest: $digest}]
         + (if $prev == null then [] else [{sha: $prev.sha, digest: $prev.digest}] end)
         + ($o.kept // [])
         | reduce .[] as $e ([]; if any(.[]; .digest == $e.digest) then . else . + [$e] end)) as $all
      | { current: {sha: $sha, digest: $digest, at: $at},
          previous: $prev,
          kept: $all[0:$keep],
          dropped: $all[$keep:] }')
  dropped=$(jq -r '.dropped[].digest' <<<"$new")
  state_write "$surface" "$(jq 'del(.dropped)' <<<"$new")"
  for d in $dropped; do
    img_remove "$(image_ref "$surface" "$d")" || true
  done
  record "deployed $surface $sha $digest"
  if [ -n "$found_id" ]; then
    say "$surface was running $found_sha, on an image this script did not start. That image is not recorded, so there is no rollback until the next deploy."
  fi
  # previous= in the answer is what the record now holds as the way back.
  local replaced
  replaced=$(state_get "$surface" .previous.sha)
  replaced="${replaced:-none}"
  if [ "$zerodiff" = yes ]; then
    # With the access check, the time a deploy takes grows with the number of
    # users it checked, so the answer, which is read in a public log, gives
    # none; the host's own log keeps both.
    record "timing: deploy $surface pull=${pulled}s total=$((SECONDS - started))s"
    say "OK. deploy $surface sha=$sha digest=$digest previous=$replaced"
  else
    say "OK. deploy $surface sha=$sha digest=$digest previous=$replaced pull=${pulled}s total=$((SECONDS - started))s"
  fi
}

do_rollback() {
  local surface="$1" sha="$2" prev prev_digest ref cur cur_digest started=$SECONDS
  check_installed "$surface"
  state_check "$surface"
  prev=$(state_get "$surface" .previous.sha)
  prev_digest=$(state_get "$surface" .previous.digest)
  cur=$(state_get "$surface" .current.sha)
  cur_digest=$(state_get "$surface" .current.digest)
  [ -n "$prev" ] || refuse "No previous image is recorded for $surface."
  [ "$prev" = "$sha" ] || refuse "The previous image of $surface is not commit $sha."
  ref=$(image_ref "$surface" "$prev_digest")
  # A rollback is one step back from the image THIS script deployed. If
  # something else has started another image since, the record no longer
  # describes what is running, and going to its "previous" could be a long way
  # back from there. The way back from that image is whatever started it.
  look "$surface" "$ref"
  [ -z "$LOOK_FOUND_ID" ] \
    || refuse "$surface is running $LOOK_FOUND_SHA, on an image this script did not start. The record's previous image is not one step back from that. Nothing was changed."
  img_present "$ref" || refuse "The previous image of $surface is no longer on this host."

  if ! start_and_check "$surface" "$ref" "$prev"; then
    put_back "$surface" "$ref"
    fail "$surface was not left running $prev. The record is unchanged."
  fi
  local f
  f=$(state_file "$surface")
  state_write "$surface" "$(jq --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    '{current: (.previous + {at: $at}), previous: .current, kept: .kept}' "$f")"
  record "rolled back $surface to $prev $prev_digest"
  say "OK. rollback $surface sha=$prev digest=$prev_digest previous=$cur total=$((SECONDS - started))s"
}

do_status() {
  local s f sum
  for s in $SURFACES; do
    # The compose file a person installed for this surface, by checksum, so a
    # copy that is not the repository's is seen before a deploy is asked for.
    sum=$(file_sum "$(surface_spec "$s" | cut -d' ' -f1)") || sum=""
    say "compose $s ${sum:-none}"
    f=$(state_file "$s")
    if [ -f "$f" ]; then
      say "$s $(jq -c '{current: .current, previous: .previous, kept: (.kept | length)}' "$f")"
    else
      say "$s has never been deployed by this script."
    fi
  done
}

handle_request() {
  say "script $(script_sum)"
  parse_request "$1" || refuse "Not a request this host accepts."
  if [ "$REQ_ACTION" = status ]; then
    do_status
    return
  fi
  take_lock || refuse "Another deploy is running on this host."
  stay_to_the_end
  case "$REQ_ACTION" in
    deploy) do_deploy "$REQ_SURFACE" "$REQ_SHA" "$REQ_DIGEST" "$REQ_ZERODIFF" ;;
    rollback) do_rollback "$REQ_SURFACE" "$REQ_SHA" ;;
  esac
}

# ---- self-test: the decisions, against a made-up host -----------------------

self_test() {
  local failed=0 T out rc
  T=$(mktemp -d)
  STATE_DIR="$T/state"
  mkdir "$STATE_DIR"
  : >"$T/order" # commits on main, oldest first
  : >"$T/registry" # "<digest> <label>" the registry would serve
  : >"$T/local" # digests on the host
  : >"$T/running" # the digest that is running
  : >"$T/pulls"
  : >"$T/downs"
  : >"$T/ups"
  : >"$T/zd-calls" # one line per access check: its arguments and what was running
  : >"$T/zd-out" # what the check prints
  echo 0 >"$T/zd-rc" # and how it exits
  health_seconds() { echo 0; } # one ask
  HEALTH_WAIT=0
  # The real command line is tested below with docker and timeout replaced;
  # every other case gets this stand-in.
  eval "real_zd_run() $(declare -f zd_run | tail -n +2)"
  # A database URL that must never be seen: not in the answer, not in an
  # argument list. (No user or password in it, on purpose.)
  local zd_marker="marker://zd-marker-host.invalid/zd_marker_db?sslmode=require"
  # An allowlist that must never be seen either: it holds addresses.
  local zd_allow="allow-marker@example.invalid, second-marker@example.invalid"
  zd_run() { # records which values it was handed, never the values
    local u=other a=absent
    if [ "$2" = "$zd_marker" ]; then u=marker; fi
    if [ "$#" -ge 3 ]; then a=other; if [ "$3" = "$zd_allow" ]; then a=marker; fi; fi
    echo "$1 url=$u allow=$a args=$# running=$(cat "$T/running")" >>"$T/zd-calls"
    ZD_OUT=$(cat "$T/zd-out"; printf x) # the file's bytes, last newline kept
    ZD_OUT=${ZD_OUT%x}
    return "$(cat "$T/zd-rc")"
  }

  sha_n() { printf '%040d' "$1"; }
  dig_n() { printf 'sha256:%064d' "$1"; }
  on_main() { sha_n "$1" >>"$T/order"; echo >>"$T/order"; }
  publish() { echo "$(dig_n "$1") $(sha_n "${2:-$1}")" >>"$T/registry"; } # <n> [<n the label claims>]

  script_sum() { echo "self-test"; }
  file_sum() { [ ! -e "$T/not-installed" ] && echo "sum-of-${1##*/}"; }
  readable() { [ ! -e "$T/not-installed" ]; }
  : >"$T/record" # the host's own log
  record() { printf '%s\n' "$1" >>"$T/record"; }
  take_lock() { [ ! -e "$T/locked" ]; }
  api() {
    [ ! -e "$T/api-down" ] || return 22
    case "$1" in
      git/ref/heads/main) printf '{"object":{"sha":"%s"}}\n' "$(tail -1 "$T/order")" ;;
      compare/*)
        local pair a b ia ib
        pair="${1#compare/}"; pair="${pair%%\?*}"
        a="${pair%%...*}"; b="${pair##*...}"
        ia=$(grep -n "^$a\$" "$T/order" | cut -d: -f1) || ia=""
        ib=$(grep -n "^$b\$" "$T/order" | cut -d: -f1) || ib=""
        if [ -z "$ia" ] || [ -z "$ib" ]; then echo '{"status":"diverged"}'
        elif [ "$ib" -gt "$ia" ]; then echo '{"status":"ahead"}'
        elif [ "$ib" -eq "$ia" ]; then echo '{"status":"identical"}'
        else echo '{"status":"behind"}'; fi ;;
      *) return 22 ;;
    esac
  }
  digest_of() { echo "${1##*@}"; }
  img_pull() {
    grep -q "^$(digest_of "$1") " "$T/registry" || return 1
    echo "$1" >>"$T/pulls"
    grep -qx "$(digest_of "$1")" "$T/local" || digest_of "$1" >>"$T/local"
  }
  img_present() { grep -qx "$(digest_of "$1")" "$T/local"; }
  img_label() { grep "^$(digest_of "$1") " "$T/registry" | cut -d' ' -f2; }
  img_remove() { grep -vx "$(digest_of "$1")" "$T/local" >"$T/local.new" || true; mv "$T/local.new" "$T/local"; }
  svc_up() {
    echo "$2" >>"$T/ups"
    [ ! -e "$T/up-fails" ] || return 1
    img_present "$2" || return 1
    digest_of "$2" >"$T/running"
    echo "$2" >"$T/running-ref"
    rm -f "$T/stopped" # a start leaves it running
  }
  svc_down() { : >"$T/running"; echo "$1" >>"$T/downs"; }
  svc_container() {
    [ ! -e "$T/ps-fails" ] || return 1
    if [ -s "$T/running" ]; then echo "container"; fi
    if [ -e "$T/second-container" ]; then echo "another"; fi
  }
  ctr_running() { [ ! -e "$T/stopped" ]; }
  ctr_image() { cat "$T/running-ref"; }
  ctr_image_id() { cat "$T/running"; } # the made-up host's image ids are its digests
  ctr_sha() {
    [ ! -e "$T/stopped" ] || return 1
    [ "$(cat "$T/running")" != "$(cat "$T/sick" 2>/dev/null)" ] || return 1
    img_label "x@$(cat "$T/running")"
  }

  ask() { # <request line>: sets out and rc
    if out=$(handle_request "$1" 2>&1); then rc=0; else rc=$?; fi
  }
  expect() { # <description> <wanted rc> <text the output must hold> <request line>
    ask "$4"
    if [ "$rc" != "$2" ] || ! grep -Fq -- "$3" <<<"$out"; then
      echo "host-deploy self-test FAILED: $1 (rc $rc): $(tail -1 <<<"$out")"
      failed=1
    fi
  }
  is() { # <description> <got> <wanted>
    [ "$2" = "$3" ] || { echo "host-deploy self-test FAILED: $1: got '$2', wanted '$3'"; failed=1; }
  }
  running() { cat "$T/running"; }
  cur() { state_get "${1:-canary}" .current.sha; }
  prev() { state_get "${1:-canary}" .previous.sha; }
  downs() { wc -l <"$T/downs" | tr -d ' '; }
  # Something this script did not start is running image <n>.
  found_running() { echo "$(dig_n "$1")" | tee -a "$T/local" "$T/running-ref" >"$T/running"; }

  local s1 d1 n
  s1=$(sha_n 1); d1=$(dig_n 1)
  # A request is refused unless it is exactly a request.
  local bad
  for bad in \
    "" "deploy" "deploy canary" "deploy canary $s1" "deploy canary $s1 $d1 x" \
    "deploy plugins $s1 $d1" "deploy ../canary $s1 $d1" "deploy canary ${s1%?} $d1" \
    "deploy canary main $d1" "deploy canary $s1 ${d1#sha256:}" "deploy canary $s1 sha512:${d1#sha256:}" \
    "deploy  canary $s1 $d1" " deploy canary $s1 $d1" "deploy canary $s1 $d1 " \
    "deploy canary $s1 $d1; id" "deploy canary $s1 \$(id)" "deploy canary $s1 $d1"$'\n'"status" \
    "deploy canary $s1"$'\t'"$d1" "DEPLOY canary $s1 $d1" "rollback canary" "rollback canary $s1 $d1" \
    "rollback plugins $s1" "status now" "previous canary" "--self-test" "shell" "bash -i"; do
    expect "a malformed request is refused" 3 "Not a request this host accepts." "$bad"
  done
  is "a refused request starts nothing" "$(running)" ""

  for n in 1 2 3 4 5 6 7 8; do on_main "$n"; publish "$n"; done

  expect "a first deploy" 0 "OK. deploy canary sha=$s1 digest=$d1 previous=none" "deploy canary $s1 $d1"
  is "the first deploy is running" "$(running)" "$d1"
  is "the first deploy is recorded" "$(cur)/$(prev)" "$s1/"
  expect "the same deploy again changes nothing" 0 "already running" "deploy canary $s1 $d1"
  expect "a newer commit deploys" 0 "previous=$s1" "deploy canary $(sha_n 2) $(dig_n 2)"
  is "current and previous after the second deploy" "$(cur)/$(prev)" "$(sha_n 2)/$s1"

  expect "an older commit is refused" 3 "not newer" "deploy canary $s1 $d1"
  is "a refused deploy leaves what was running" "$(running)" "$(dig_n 2)"
  is "a refused deploy leaves the record" "$(cur)/$(prev)" "$(sha_n 2)/$s1"

  publish 90 # an image for a commit that is not on main
  expect "a commit that is not on main is refused" 3 "is not on main" "deploy canary $(sha_n 90) $(dig_n 90)"
  # A well-formed request must not be a way to delete the image a rollback
  # needs: the previous image, asked for under a newer commit's name.
  expect "the previous image under another commit's name is refused" 3 "revision label" "deploy canary $(sha_n 3) $d1"
  is "and the previous image is still on the host" "$(grep -c "$d1" "$T/local")" "1"
  publish 91 3 # digest 91 holds an image whose label says commit 3
  expect "an image labelled for another commit is refused" 3 "revision label" "deploy canary $(sha_n 4) $(dig_n 91)"
  is "the mislabelled image is not kept" "$(grep -c "$(dig_n 91)" "$T/local")" "0"
  expect "an image the registry does not have fails" 1 "Could not pull" "deploy canary $(sha_n 3) $(dig_n 77)"
  is "still running the second deploy" "$(running)" "$(dig_n 2)"

  touch "$T/api-down"
  expect "no answer from GitHub is a refusal" 3 "Could not read main" "deploy canary $(sha_n 3) $(dig_n 3)"
  rm "$T/api-down"

  dig_n 3 >"$T/sick"
  expect "a surface that does not report its commit fails the deploy" 1 "The record is unchanged" "deploy canary $(sha_n 3) $(dig_n 3)"
  is "the image that was running is put back" "$(running)" "$(dig_n 2)"
  is "the image that failed is not left on the host" "$(grep -c "$(dig_n 3)" "$T/local")" "0"
  is "the record is as it was" "$(cur)/$(prev)" "$(sha_n 2)/$s1"
  rm "$T/sick"
  touch "$T/up-fails"
  expect "a service that does not start fails the deploy" 1 "The record is unchanged" "deploy canary $(sha_n 3) $(dig_n 3)"
  rm "$T/up-fails"
  is "and nothing else is running" "$(running)" "$(dig_n 2)"

  touch "$T/locked"
  expect "a second deploy at the same time is refused" 3 "Another deploy is running" "deploy canary $(sha_n 3) $(dig_n 3)"
  rm "$T/locked"

  # Rollback: only to the previous image, with nothing pulled and GitHub not asked.
  expect "a rollback to a commit that is not the previous one is refused" 3 "is not commit" "rollback canary $(sha_n 3)"
  : >"$T/pulls"
  touch "$T/api-down"
  expect "a rollback to the previous image" 0 "OK. rollback canary sha=$s1" "rollback canary $s1"
  rm "$T/api-down"
  is "the rollback pulled nothing" "$(wc -l <"$T/pulls" | tr -d ' ')" "0"
  is "the previous image is running" "$(running)" "$d1"
  is "current and previous swapped" "$(cur)/$(prev)" "$s1/$(sha_n 2)"
  expect "forward again" 0 "previous=$s1" "deploy canary $(sha_n 2) $(dig_n 2)"
  is "current and previous after going forward" "$(cur)/$(prev)" "$(sha_n 2)/$s1"

  # A commit that is rolled back to again and again must not sink out of the
  # kept images: after each round it is the previous one, and it stays.
  local round
  for round in 3 4 5 6; do
    expect "round $round: back to the first commit" 0 "OK. rollback canary sha=$s1" "rollback canary $s1"
    expect "round $round: forward to a newer one" 0 "previous=$s1" "deploy canary $(sha_n "$round") $(dig_n "$round")"
  done
  is "the commit rolled back to four times is still on the host" "$(grep -c "$d1" "$T/local")" "1"
  expect "and can be rolled back to a fifth time" 0 "OK. rollback canary sha=$s1" "rollback canary $s1"
  expect "forward again before the next block" 0 "previous=$s1" "deploy canary $(sha_n 6) $(dig_n 6)"
  : >"$T/local"; rm "$STATE_DIR/canary.json"; : >"$T/running"
  expect "reset: first" 0 "previous=none" "deploy canary $s1 $d1"
  expect "reset: second" 0 "previous=$s1" "deploy canary $(sha_n 2) $(dig_n 2)"

  # Only the newest KEEP images stay, and the two that matter are among them.
  for n in 3 4 5 6 7 8; do
    expect "deploy $n" 0 "OK. deploy" "deploy canary $(sha_n "$n") $(dig_n "$n")"
  done
  is "images kept on the host" "$(grep -c . "$T/local")" "$KEEP"
  is "the oldest image was removed" "$(grep -c "$d1" "$T/local")" "0"
  is "the previous image is still on the host" "$(grep -c "$(dig_n 7)" "$T/local")" "1"
  img_remove "x@$(dig_n 7)"
  expect "a rollback whose image is gone is refused" 3 "no longer on this host" "rollback canary $(sha_n 7)"
  is "and the newest stays running" "$(running)" "$(dig_n 8)"

  # A first deploy that fails leaves nothing running.
  rm "$STATE_DIR/canary.json"; : >"$T/running"
  dig_n 8 >"$T/sick"
  expect "a failed first deploy" 1 "stopped again" "deploy canary $(sha_n 8) $(dig_n 8)"
  is "leaves nothing running" "$(running)" ""
  is "and no record" "$(cur)" ""

  echo "not json" >"$STATE_DIR/canary.json"
  expect "an unreadable record stops everything" 1 "cannot be read" "deploy canary $(sha_n 8) $(dig_n 8)"
  rm "$STATE_DIR/canary.json"

  # The caller may go away mid-request: the pipe the answer goes down is then
  # broken. An answer line that cannot be written is not an error, and once
  # the lock is held a hangup or a broken pipe is ignored, so the work is
  # finished and recorded. Here the reader of the pipe takes the first line
  # and leaves, as a caller that was there at the start would, and the
  # stand-in lock waits a moment so that it has left.
  # (The real script runs with errexit, where a say that returned failure
  # would end it. Here its return value is tested directly.)
  ( trap '' PIPE; { sleep 0.3; say "nobody is listening" && : >"$T/said"; } | true ) 2>/dev/null || true
  is "a line that cannot be written is not a failure" "$(ls "$T" | grep -c '^said$')" "1"
  : >"$T/running"; rm -f "$T/sick"
  ( take_lock() { sleep 0.3; }
    { handle_request "deploy canary $(sha_n 8) $(dig_n 8)"; trap -p HUP PIPE >"$T/traps"; } | head -1 >/dev/null ) 2>/dev/null || true
  is "a deploy whose caller is gone still finishes" "$(running)" "$(dig_n 8)"
  is "and is recorded" "$(cur)" "$(sha_n 8)"
  # What the shell lists as ignored can only be compared when this shell was
  # started with both signals at their defaults. A runner may start its steps
  # with one already ignored, and then a shell either lists it from the start
  # or never lists it, depending on the version. The cases above and below,
  # which test what happens, run either way.
  local plain=1
  # A child that survives signalling itself inherited that signal ignored.
  if sh -c 'kill -PIPE $$; exit 0' 2>/dev/null || sh -c 'kill -HUP $$; exit 0' 2>/dev/null; then plain=0; fi
  if [ "$plain" = 1 ]; then
    is "a hangup and a broken pipe are ignored once the lock is held" "$(grep -c "^trap -- '' SIG" "$T/traps")" "2"
  fi
  ( trap -p HUP PIPE >"$T/traps-at-start" ) || true
  ( handle_request "status" >/dev/null; trap -p HUP PIPE >"$T/traps" ) || true
  if [ "$plain" = 1 ]; then
    is "a status request does not change how signals are handled" "$(cat "$T/traps")" "$(cat "$T/traps-at-start")"
  fi
  # The case the rule exists for: the new image fails its check AFTER the
  # caller has gone. The line that says so cannot be written, and the put-back
  # comes after that line.
  on_main 20; publish 20
  dig_n 20 >"$T/sick"
  ( take_lock() { sleep 0.3; }
    handle_request "deploy canary $(sha_n 20) $(dig_n 20)" | head -1 >/dev/null ) 2>/dev/null || true
  rm "$T/sick"
  is "the failed image was started, so there was something to put back" "$(grep -c "@$(dig_n 20)\$" "$T/pulls")" "1"
  is "a failed start whose caller is gone is still put back" "$(running)" "$(dig_n 8)"
  is "and the record still names what is running" "$(cur)" "$(sha_n 8)"
  rm "$STATE_DIR/canary.json"; : >"$T/running"

  # A surface a person has not installed is refused before anything runs.
  touch "$T/not-installed"
  expect "a surface with no files on the host is refused" 3 "A person installs it" "deploy canary $(sha_n 8) $(dig_n 8)"
  expect "and so is a rollback of it" 3 "A person installs it" "rollback canary $(sha_n 7)"
  ask "status"
  is "status says the compose file is not there" "$(grep -c 'compose gateway none' <<<"$out")" "1"
  rm "$T/not-installed"
  ask "status"
  is "status names each surface's compose file" "$(grep -c '^host-deploy: compose ' <<<"$out")" "2"

  # The gateway: a surface that is already running, started by something
  # else, the first time this script is asked to deploy it.
  : >"$T/local"; : >"$T/downs"
  found_running 5 # the image a person's deploy left running; it reports commit 5
  expect "the first deploy must be newer than what was found running" 3 "not newer" "deploy gateway $(sha_n 4) $(dig_n 4)"
  is "and what was running still is" "$(running)" "$(dig_n 5)"
  dig_n 6 >"$T/sick"
  expect "a first deploy that fails" 1 "Put back" "deploy gateway $(sha_n 6) $(dig_n 6)"
  is "puts back the image that was found running" "$(running)" "$(dig_n 5)"
  is "never takes the surface down" "$(downs)" "0"
  is "and writes no record" "$(cur gateway)" ""
  rm "$T/sick"
  expect "a first deploy over a running surface" 0 "previous=none" "deploy gateway $(sha_n 6) $(dig_n 6)"
  is "says the image it replaced is not recorded" "$(grep -c 'no rollback until the next deploy' <<<"$out")" "1"
  is "is running" "$(running)" "$(dig_n 6)"
  is "is recorded, with no previous" "$(cur gateway)/$(prev gateway)" "$(sha_n 6)/"
  is "left the image it replaced on the host" "$(grep -c "$(dig_n 5)" "$T/local")" "1"
  expect "there is no rollback after a first deploy" 3 "No previous image" "rollback gateway $(sha_n 5)"
  expect "the second deploy" 0 "previous=$(sha_n 6)" "deploy gateway $(sha_n 7) $(dig_n 7)"
  expect "and then a rollback works" 0 "OK. rollback gateway sha=$(sha_n 6)" "rollback gateway $(sha_n 6)"

  # The record now says commit 6. Then something else (the scripted path)
  # starts a newer image, commit 8. The record is stale; the host is not.
  found_running 8
  touch "$T/api-down"
  expect "asking for the recorded commit is not a way around the ordering" 3 "Could not read main" "deploy gateway $(sha_n 6) $(dig_n 6)"
  rm "$T/api-down"
  expect "the recorded commit is older than what is running" 3 "not newer" "deploy gateway $(sha_n 6) $(dig_n 6)"
  expect "newer than the record is not enough" 3 "not newer" "deploy gateway $(sha_n 7) $(dig_n 7)"
  is "what something else started is still running" "$(running)" "$(dig_n 8)"
  on_main 9; publish 9
  dig_n 9 >"$T/sick"
  expect "a failed deploy over it" 1 "Put back: gateway is running $(sha_n 8)" "deploy gateway $(sha_n 9) $(dig_n 9)"
  is "is put back to what was running, not to the record" "$(running)" "$(dig_n 8)"
  is "and the record is as it was" "$(cur gateway)/$(prev gateway)" "$(sha_n 6)/$(sha_n 7)"
  dig_n 8 >"$T/sick"
  expect "a found image that cannot say its commit is a refusal" 3 "does not say which commit" "deploy gateway $(sha_n 9) $(dig_n 9)"
  is "and it is left running" "$(running)" "$(dig_n 8)"
  rm "$T/sick"
  expect "a newer commit deploys over it" 0 "previous=none" "deploy gateway $(sha_n 9) $(dig_n 9)"
  # What it replaced was 8, which is not recorded. The record's old current,
  # 6, is not one step back from 9 and must not become the way back.
  is "and records no previous: not 8, and not the stale 6" "$(cur gateway)/$(prev gateway)" "$(sha_n 9)/"
  touch "$T/api-down"
  expect "so a rollback to the stale commit is refused" 3 "No previous image" "rollback gateway $(sha_n 6)"
  rm "$T/api-down"
  is "and the new image stays" "$(running)" "$(dig_n 9)"
  is "the gateway was never taken down" "$(downs)" "0"
  # The same with no record at all.
  rm "$STATE_DIR/gateway.json"; found_running 8
  dig_n 8 >"$T/sick"
  expect "with no record, a found image that cannot say its commit is a refusal" 3 "does not say which commit" "deploy gateway $(sha_n 9) $(dig_n 9)"
  rm "$T/sick"

  # The record says 9 and the gateway is on it. Then the scripted path starts
  # commit 10. A rollback is one step back from what THIS script deployed, so
  # it is refused: the record's previous image is not one step back from 10.
  rm -f "$STATE_DIR/gateway.json"; : >"$T/local"; found_running 5
  expect "set up: first deploy" 0 "OK. deploy" "deploy gateway $(sha_n 6) $(dig_n 6)"
  expect "set up: second deploy" 0 "OK. deploy" "deploy gateway $(sha_n 7) $(dig_n 7)"
  on_main 10; publish 10; found_running 10
  touch "$T/api-down"
  expect "a rollback over an image something else started is refused" 3 "did not start" "rollback gateway $(sha_n 6)"
  rm "$T/api-down"
  is "and that image is still running" "$(running)" "$(dig_n 10)"
  is "and the record is as it was" "$(cur gateway)/$(prev gateway)" "$(sha_n 7)/$(sha_n 6)"

  # Not being able to ask what is running is not "nothing is running".
  touch "$T/ps-fails"
  expect "a deploy when the host cannot be asked is refused" 3 "Could not ask this host" "deploy gateway $(sha_n 7) $(dig_n 7)"
  expect "and so is a rollback" 3 "Could not ask this host" "rollback gateway $(sha_n 6)"
  rm "$T/ps-fails"
  is "nothing was touched" "$(running)" "$(dig_n 10)"

  touch "$T/second-container"
  expect "more than one container is a refusal" 3 "more than one container" "deploy gateway $(sha_n 7) $(dig_n 7)"
  rm "$T/second-container"

  # A stopped container is still a container: what it is on still decides.
  touch "$T/stopped"
  expect "a stopped image something else started cannot say its commit" 3 "does not say which commit" "deploy gateway $(sha_n 7) $(dig_n 7)"
  rm "$T/stopped"

  # The gateway is replaced, never created: with no container at all, every
  # request is refused, the recorded commit included, whatever GitHub says.
  : >"$T/running"; : >"$T/downs"
  expect "the recorded commit with no container is refused" 3 "has no container" "deploy gateway $(sha_n 7) $(dig_n 7)"
  expect "a newer commit with no container is refused" 3 "has no container" "deploy gateway $(sha_n 10) $(dig_n 10)"
  expect "a rollback with no container is refused" 3 "has no container" "rollback gateway $(sha_n 6)"
  is "nothing was started" "$(running)" ""
  is "and nothing was taken down" "$(downs)" "0"

  # The canary may be absent. Then nothing on the host agrees with the record,
  # so the recorded commit is not started again for the asking.
  expect "set up: canary" 0 "OK. deploy" "deploy canary $(sha_n 8) $(dig_n 8)"
  : >"$T/running"
  expect "the recorded commit with the container gone is ordered like any other" 3 "not newer" "deploy canary $(sha_n 8) $(dig_n 8)"
  is "and nothing was started" "$(running)" ""
  rm "$STATE_DIR/canary.json"

  # The recorded image, stopped: starting it again asks GitHub nothing.
  expect "set up: canary" 0 "OK. deploy" "deploy canary $(sha_n 8) $(dig_n 8)"
  touch "$T/stopped"; touch "$T/api-down"
  expect "the recorded image, stopped, is started again" 0 "OK. deploy canary sha=$(sha_n 8)" "deploy canary $(sha_n 8) $(dig_n 8)"
  rm "$T/api-down"
  is "and it is running" "$(running)" "$(dig_n 8)"
  rm "$STATE_DIR/canary.json"; : >"$T/running"
  is "the two surfaces keep separate records" "$(cur)" ""

  # The access check (zero-diff): asked for with one word, on a gateway
  # deploy, and nothing else.
  local z1 z2 ev
  z1="$(sha_n 30) $(dig_n 30)"
  for bad in \
    "deploy canary $z1 zerodiff" "deploy gateway $z1 zerodiff 5" "deploy gateway $z1 zerodiff x" \
    "deploy gateway $z1 zerodiffs" "deploy gateway $z1 ZERODIFF" "deploy gateway $z1  zerodiff" \
    "deploy gateway $z1 zerodiff " "deploy gateway $(sha_n 30) zerodiff" "rollback gateway $(sha_n 30) zerodiff" \
    "status zerodiff" "deploy gateway $z1 true" "deploy gateway $z1 node" "deploy gateway $z1 5" \
    "deploy gateway $z1 zerodiff"$'\n'"status" "deploy gateway $z1"$'\t'"zerodiff" "deploy gateway $z1 zerodiff;id"; do
    expect "a malformed check request is refused" 3 "Not a request this host accepts." "$bad"
  done
  is "and no check ran" "$(grep -c . "$T/zd-calls")" "0"

  # The env file is read as text for DATABASE_URL alone, from a plain
  # unquoted KEY=value line as render-env writes it. Anything else that sets
  # the key is unusable, never guessed at.
  ev="$T/env-test"
  value_of() { # <file content>: the value, or "(none)"
    printf '%s' "$1" >"$ev"
    zd_database_url "$ev" || printf '(none)'
  }
  is "a plain value" "$(value_of $'A=1\nDATABASE_URL=marker://h/d\nB=2\n')" "marker://h/d"
  is "a hash inside the value stays" "$(value_of $'DATABASE_URL=marker://h/d#x\n')" "marker://h/d#x"
  is "the last plain line wins" "$(value_of $'DATABASE_URL=marker://h/old\nDATABASE_URL=marker://h/new\n')" "marker://h/new"
  is "no newline at the end" "$(value_of 'DATABASE_URL=marker://h/d')" "marker://h/d"
  is "another key that starts the same is not it" "$(value_of $'DATABASE_URL_OLD=marker://h/d\nXDATABASE_URL=marker://h/e\n')" "(none)"
  is "double quotes are refused" "$(value_of $'DATABASE_URL="marker://h/d"\n')" "(none)"
  is "single quotes are refused" "$(value_of $'DATABASE_URL=\'marker://h/d\'\n')" "(none)"
  is "one quote is refused" "$(value_of $'DATABASE_URL="marker://h/d\n')" "(none)"
  is "export is refused" "$(value_of $'export DATABASE_URL=marker://h/d\n')" "(none)"
  is "a space before = is refused" "$(value_of $'DATABASE_URL =marker://h/d\n')" "(none)"
  is "a space after = is refused" "$(value_of $'DATABASE_URL= marker://h/d\n')" "(none)"
  is "an indented line is refused" "$(value_of $'  DATABASE_URL=marker://h/d\n')" "(none)"
  is "a carriage return is refused" "$(value_of $'DATABASE_URL=marker://h/d\r\n')" "(none)"
  is "a trailing space or comment is refused" "$(value_of $'DATABASE_URL=marker://h/d # old\n')" "(none)"
  is "a tab inside is refused" "$(value_of $'DATABASE_URL=marker://h/d\tx\n')" "(none)"
  is "a plain line beside an odd one is refused" "$(value_of $'DATABASE_URL=marker://h/d\nexport DATABASE_URL=marker://h/e\n')" "(none)"
  is "an odd line before a plain one is refused too" "$(value_of $'DATABASE_URL = marker://h/e\nDATABASE_URL=marker://h/d\n')" "(none)"
  is "an empty value is none" "$(value_of $'DATABASE_URL=\n')" "(none)"
  is "a missing key is none" "$(value_of $'A=1\n')" "(none)"
  is "a missing file is none" "$(rm -f "$ev"; env_file_value "$ev" DATABASE_URL || printf '(none)')" "(none)"
  is "a value is text, not run" "$(value_of "DATABASE_URL=\$(id>$T/ran)"$'\n')" "\$(id>$T/ran)"
  is "so nothing ran" "$(ls "$T" | grep -c '^ran$')" "0"

  # The gws_run allowlist, from the same file the same way: absent is fine
  # (the gateway runs without it too); an odd line is unusable, never guessed.
  allow_of() { # <file content>: the value, "(absent)" or "(unusable)"
    local v rc=0
    printf '%s' "$1" >"$ev"
    v=$(zd_allowlist "$ev") || rc=$?
    case "$rc" in 0) printf '%s' "$v" ;; 1) printf '(absent)' ;; *) printf '(unusable)' ;; esac
  }
  local al="GWS_RUN_ALLOWED_ACCOUNTS"
  is "one address" "$(allow_of "$al=a@example.invalid"$'\n')" "a@example.invalid"
  is "addresses with commas and single spaces" "$(allow_of "$al=a@x.invalid, b.c+d@y.invalid,e_f@z.invalid"$'\n')" "a@x.invalid, b.c+d@y.invalid,e_f@z.invalid"
  is "no line is absent" "$(allow_of $'A=1\n')" "(absent)"
  is "another key that starts the same is absent" "$(allow_of "${al}_OLD=a@x.invalid"$'\n')" "(absent)"
  is "a quoted value is unusable" "$(allow_of "$al=\"a@x.invalid\""$'\n')" "(unusable)"
  is "export is unusable" "$(allow_of "export $al=a@x.invalid"$'\n')" "(unusable)"
  is "a space before = is unusable" "$(allow_of "$al =a@x.invalid"$'\n')" "(unusable)"
  is "a leading space in the value is unusable" "$(allow_of "$al= a@x.invalid"$'\n')" "(unusable)"
  is "a trailing comment is unusable" "$(allow_of "$al=a@x.invalid # old"$'\n')" "(unusable)"
  is "two spaces are unusable" "$(allow_of "$al=a@x.invalid,  b@y.invalid"$'\n')" "(unusable)"
  is "a carriage return is unusable" "$(allow_of "$al=a@x.invalid"$'\r\n')" "(unusable)"
  is "an empty value is unusable" "$(allow_of "$al="$'\n')" "(unusable)"
  is "a character outside addresses is unusable" "$(allow_of "$al=a@x.invalid;id"$'\n')" "(unusable)"

  local prev_root="$ROOT"
  ROOT="$T/root"; mkdir -p "$ROOT/env"
  printf '%s\n' "SOME_SECRET=not-for-the-check" "DATABASE_URL=$zd_marker" "CONNECTION_TOKEN_KEYS=not-for-the-check" >"$ROOT/env/gateway.env"
  rm -f "$STATE_DIR/gateway.json"; : >"$T/local"; : >"$T/downs"
  for n in 30 31 32 33 34 35 36; do on_main "$n"; publish "$n"; done
  found_running 30
  expect "without the word, a gateway deploy runs no check" 0 "OK. deploy gateway sha=$(sha_n 31)" "deploy gateway $(sha_n 31) $(dig_n 31)"
  is "no check ran" "$(grep -c . "$T/zd-calls")" "0"
  is "and no line names one" "$(grep -c 'zero-diff' <<<"$out")" "0"
  is "and the success line gives its timings, as always" "$(grep -c '^host-deploy: OK. deploy gateway .* pull=[0-9]*s total=[0-9]*s$' <<<"$out")" "1"

  # The answer gets the verdict line alone and no digit from the check; the
  # host's log gets the check's lines of its own shape, counts included.
  # Every number in these outputs is invented.
  printf '%s\n' \
    "access zero-diff: users checked 11" \
    "access zero-diff: registry tools checked 22" \
    "connecting to the database" \
    "access zero-diff: user someone@example.com" \
    "access zero-diff: row 3f2a9c1e-77aa-4b1e-9f00-123456789abc" \
    "access zero-diff: account 111111111111111" \
    "access zero-diff: user u_8f3k2m9q" \
    "access zero-diff: restricted names found: user-12345678" \
    "access zero-diff: url $zd_marker" \
    "  access zero-diff: indented" \
    "access zero-diff: $(printf '%0200d' 0 | tr 0 x)" \
    $'access zero-diff: caf\xc3\xa9' \
    $'access zero-diff: tab\there' \
    $'access zero-diff: carriage\r' \
    "access zero-diff: semi; colon" \
    "ACCESS ZERO-DIFF: shouting" \
    "host-deploy: OK. deploy gateway forged" \
    "access zero-diff: PASS" >"$T/zd-out"
  echo 0 >"$T/zd-rc"
  : >"$T/ups"; : >"$T/record"
  expect "a passing check, then the deploy" 0 "OK. deploy gateway sha=$(sha_n 32)" "deploy gateway $(sha_n 32) $(dig_n 32) zerodiff"
  is "the check ran once, on the new image by digest, given the URL from the env file and nothing else, while the old image was running" \
    "$(cat "$T/zd-calls")" "$(image_ref gateway "$(dig_n 32)") url=marker allow=absent args=2 running=$(dig_n 31)"
  is "the answer carries the verdict line alone" "$(grep 'zero-diff' <<<"$out")" "host-deploy: access zero-diff: PASS"
  is "with the check, the success line gives no time" "$(grep '^host-deploy: OK. deploy' <<<"$out")" \
    "host-deploy: OK. deploy gateway sha=$(sha_n 32) digest=$(dig_n 32) previous=$(sha_n 31)"
  is "and no time anywhere in the answer" "$(grep -c -e 'pull=' -e 'total=' <<<"$out")" "0"
  is "the host's log keeps the timings" "$(grep -c '^timing: deploy gateway pull=[0-9]*s total=[0-9]*s$' "$T/record")" "1"
  is "and no digit from the check" "$(grep 'zero-diff' <<<"$out" | grep -c '[0-9]')" "0"
  is "the host's log gets the check's lines of its own shape, counts included" "$(grep '^access zero-diff: ' "$T/record")" \
"access zero-diff: users checked 11
access zero-diff: registry tools checked 22
access zero-diff: PASS"
  is "nothing forged, no id, no email, no URL in the answer or the host's log" \
    "$(printf '%s\n%s\n' "$(cat "$T/record")" "$out" | grep -c -e forged -e '@' -e zd-marker-host -e u_8f3k2m9q -e 3f2a9c1e -e 1111111111 -e 12345678)" "0"
  is "the gateway was started once, after the check" "$(cat "$T/ups")" "$(image_ref gateway "$(dig_n 32)")"

  # With the gws_run allowlist in the env file, the check is handed it too;
  # it is never printed or logged. (The check here says FAIL, so nothing
  # else changes.)
  printf '%s\n' "DATABASE_URL=$zd_marker" "GWS_RUN_ALLOWED_ACCOUNTS=$zd_allow" "SOME_SECRET=x" >"$ROOT/env/gateway.env"
  printf '%s\n' "access zero-diff: users checked 11" "access zero-diff: FAIL" >"$T/zd-out"; echo 1 >"$T/zd-rc"
  : >"$T/zd-calls"; : >"$T/record"
  expect "a check with the allowlist set" 4 "found a difference" "deploy gateway $(sha_n 36) $(dig_n 36) zerodiff"
  is "the check is handed the allowlist from the env file" "$(cat "$T/zd-calls")" "$(image_ref gateway "$(dig_n 36)") url=marker allow=marker args=3 running=$(dig_n 32)"
  is "and the allowlist is in neither the answer nor the host's log" "$(printf '%s\n%s\n' "$(cat "$T/record")" "$out" | grep -c -e allow-marker -e second-marker)" "0"
  # An odd allowlist line stops the deploy before the check.
  printf '%s\n' "DATABASE_URL=$zd_marker" "GWS_RUN_ALLOWED_ACCOUNTS=\"$zd_allow\"" >"$ROOT/env/gateway.env"
  : >"$T/zd-calls"; : >"$T/record"
  expect "a quoted allowlist line" 4 "host-deploy: access zero-diff check failed: no usable GWS_RUN_ALLOWED_ACCOUNTS in the env file; not deploying" "deploy gateway $(sha_n 36) $(dig_n 36) zerodiff"
  is "runs no check" "$(grep -c . "$T/zd-calls")" "0"
  is "and prints and logs no address" "$(printf '%s\n%s\n' "$(cat "$T/record")" "$out" | grep -c -e allow-marker -e '@')" "0"
  is "and the gateway stays as it was" "$(running)" "$(dig_n 32)"
  printf '%s\n' "SOME_SECRET=not-for-the-check" "DATABASE_URL=$zd_marker" >"$ROOT/env/gateway.env"
  echo 0 >"$T/zd-rc"

  # The verdict is the last line the check printed, before any filtering: a
  # line after PASS, even one that is dropped, means no PASS.
  local after
  for after in "debug: done" "" "access zero-diff: users checked 11" "access zero-diff: PASS extra"; do
    printf '%s\n' "access zero-diff: PASS" "$after" >"$T/zd-out"
    expect "a line after PASS ('$after') means no PASS" 4 "host-deploy: access zero-diff check failed; not deploying" "deploy gateway $(sha_n 36) $(dig_n 36) zerodiff"
    is "a line after PASS ('$after'): no verdict is relayed" "$(grep -c 'access zero-diff: PASS' <<<"$out")" "0"
    is "a line after PASS ('$after'): the gateway stays as it was" "$(running)" "$(dig_n 32)"
  done

  # A check that prints a lot: the host's log keeps its first 40 lines, and
  # the verdict is still its last line.
  local many=""
  for n in $(seq 1 60); do many="${many}access zero-diff: line $n"$'\n'; done
  printf '%saccess zero-diff: PASS\n' "$many" >"$T/zd-out"
  : >"$T/record"
  expect "a check that prints a lot" 0 "OK. deploy gateway sha=$(sha_n 33)" "deploy gateway $(sha_n 33) $(dig_n 33) zerodiff"
  is "the host's log keeps at most 40 of its lines" "$(grep -c '^access zero-diff: ' "$T/record")" "40"
  is "and the answer only its verdict" "$(grep 'zero-diff' <<<"$out")" "host-deploy: access zero-diff: PASS"

  # The command's final output, with each of its last lines: the answer is
  # that line alone, and the host's log has every line. Invented numbers.
  local zd_block last
  zd_block="access zero-diff: users checked 11
access zero-diff: registry tools checked 22
access zero-diff: restricted names found 33
access zero-diff: users differing 0
access zero-diff: unexpected listed_before_only 0
access zero-diff: unexpected listed_now_only 0
access zero-diff: unexpected offered_services 0
access zero-diff: unexpected gate_outcome 0
access zero-diff: approved restricted_connector_hidden users 44 items 55"
  for last in "PASS" "FAIL" "INCOMPLETE (no user to check)" "INCOMPLETE (not every user was checked)" \
    "INCOMPLETE (no restricted tool in the registry)" "INCOMPLETE (no gws_run row in the registry)"; do
    printf '%s\n%s\n' "$zd_block" "access zero-diff: $last" >"$T/zd-out"
    : >"$T/record"
    zd_answer "$(cat "$T/zd-out")"$'\n' >"$T/zd-relayed"
    is "ending $last: the verdict is that line, and nothing is written yet" "$ZD_LAST/$(grep -c . "$T/zd-relayed")" "access zero-diff: $last/0"
    is "ending $last: the host's log has every line" "$(cat "$T/record")" "$(cat "$T/zd-out")"
  done
  local odd
  for odd in "access zero-diff: INCOMPLETE (fewer than five users)x" "access zero-diff: INCOMPLETE (fewer than 5 users)" \
    "access zero-diff: INCOMPLETE ()" "access zero-diff: INCOMPLETE (Upper Case)" "access zero-diff: PASS " \
    "access zero-diff: pass" "access zero-diff: FAIL 1"; do
    is "'$odd' is not a verdict" "$(if zd_verdict_shaped "$odd"; then echo yes; else echo no; fi)" "no"
  done
  echo 0 >"$T/zd-rc"; : >"$T/zd-out"

  # A check that does not pass stops the deploy before the start: the old
  # container is not touched, the record is not written, one line says why.
  local cs want_rc want_text before
  before=$(cat "$STATE_DIR/gateway.json")
  # Each case: <name>|<exit>|<last line, or "cut:" for one with no newline,
  # or "none">|<the line saying why>. The output before the last line is the
  # same every time: a count, then stderr-like noise that must be dropped.
  local zd_failed="access zero-diff check failed; not deploying"
  for cs in \
    "fail|1|access zero-diff: FAIL|access zero-diff found a difference; not deploying" \
    "exit 1 without FAIL (node's own exit 1)|1|none|$zd_failed" \
    "exit 1 ending in a FAIL with more on the line|1|access zero-diff: FAIL differences 2|$zd_failed" \
    "exit 1 ending in PASS|1|access zero-diff: PASS|$zd_failed" \
    "exit 0 without PASS|0|none|$zd_failed" \
    "exit 0 ending in FAIL|0|access zero-diff: FAIL|$zd_failed" \
    "exit 0 with PASS cut short|0|cut:access zero-diff: PASS|$zd_failed" \
    "exit 0 with PASS not last|0|access zero-diff: PASS"$'\n'"access zero-diff: users checked 3|$zd_failed" \
    "incomplete|2|access zero-diff: INCOMPLETE (no gws_run row in the registry)|access zero-diff incomplete; not deploying" \
    "exit 2 without INCOMPLETE (a refusal)|2|access zero-diff: FAIL|$zd_failed" \
    "exit 2 with an INCOMPLETE that is no verdict|2|access zero-diff: INCOMPLETE (fewer than 5 users)|$zd_failed" \
    "exit 2 ending in PASS|2|access zero-diff: PASS|$zd_failed" \
    "exit 0 ending in INCOMPLETE|0|access zero-diff: INCOMPLETE (no user to check)|$zd_failed" \
    "exit 1 ending in INCOMPLETE|1|access zero-diff: INCOMPLETE (no user to check)|$zd_failed" \
    "exit 0 with a line after PASS|0|access zero-diff: PASS"$'\n'"debug: done|$zd_failed" \
    "timeout|124|none|access zero-diff check timed out; not deploying" \
    "docker's own exit|125|none|$zd_failed" \
    "out of memory|137|access zero-diff: PASS|$zd_failed" \
    "a broken pipe|141|access zero-diff: PASS|$zd_failed" \
    "over the cap|$ZD_CAPPED|access zero-diff: PASS|$zd_failed" \
    "no DATABASE_URL|nourl|none|access zero-diff check failed: no usable DATABASE_URL in the env file; not deploying" \
    "a quoted DATABASE_URL|quoted|none|access zero-diff check failed: no usable DATABASE_URL in the env file; not deploying"; do
    local cname crc clast
    cname=${cs%%|*}; cs=${cs#*|}
    crc=${cs%%|*}; cs=${cs#*|}
    clast=${cs%%|*}; want_text=${cs#*|}
    want_rc="$cname"
    printf '%s\n' "DATABASE_URL=$zd_marker" >"$ROOT/env/gateway.env"
    case "$crc" in
      nourl) printf '%s\n' "SOME_SECRET=x" "DATABASE_URL_OLD=$zd_marker" >"$ROOT/env/gateway.env"; crc=0 ;;
      quoted) printf '%s\n' "DATABASE_URL=\"$zd_marker\"" >"$ROOT/env/gateway.env"; crc=0 ;;
    esac
    printf '%s\n' "access zero-diff: users differing 22" "a stack trace someone@example.com" >"$T/zd-out"
    case "$clast" in
      none) ;;
      cut:*) printf '%s' "${clast#cut:}" >>"$T/zd-out" ;;
      *) printf '%s\n' "$clast" >>"$T/zd-out" ;;
    esac
    echo "$crc" >"$T/zd-rc"
    : >"$T/ups"; : >"$T/downs"; : >"$T/zd-calls"; : >"$T/record"
    expect "check $want_rc stops the deploy" 4 "host-deploy: $want_text" "deploy gateway $(sha_n 34) $(dig_n 34) zerodiff"
    is "check $want_rc: the line saying why is the last" "$(tail -1 <<<"$out")" "host-deploy: $want_text"
    if [ "$want_text" != "$zd_failed" ] && [ "$crc" = 0 ] && [ "$clast" = none ]; then
      is "check $want_rc: no check ran" "$(grep -c . "$T/zd-calls")" "0"
    else
      is "check $want_rc: the check's count goes to the host's log, not the answer, and the noise nowhere" \
        "$(grep -c '^access zero-diff: users differing 22$' "$T/record")/$(grep -c 'users differing' <<<"$out")/$(grep -c '@' <<<"$out"; grep -c '@' "$T/record")" "1/0/0
0"
      is "check $want_rc: the check ran" "$(grep -c . "$T/zd-calls")" "1"
    fi
    case "$clast" in
      cut:*) is "check $want_rc: the cut line is not relayed" "$(grep -c 'PASS' <<<"$out")" "0" ;;
    esac
    is "check $want_rc: the URL is never in the answer" "$(grep -c 'zd-marker-host' <<<"$out")" "0"
    # A verdict is relayed only when the exit agrees with it, and then just
    # before the line saying why; otherwise the fixed line stands alone.
    local verdicts
    verdicts=$(grep -c '^host-deploy: access zero-diff: \(PASS\|FAIL\|INCOMPLETE\)' <<<"$out" || true)
    case "$want_text" in
      *"found a difference"*) is "check $want_rc: FAIL is relayed just before the reason" "$verdicts/$(tail -2 <<<"$out" | head -1)" "1/host-deploy: access zero-diff: FAIL" ;;
      *"incomplete;"*) is "check $want_rc: the INCOMPLETE verdict is relayed just before the reason" "$verdicts/$(tail -2 <<<"$out" | head -1)" "1/host-deploy: $clast" ;;
      *) is "check $want_rc: no verdict line is relayed" "$verdicts" "0" ;;
    esac
    is "check $want_rc: no digit in any zero-diff line of the answer" "$(grep 'zero-diff' <<<"$out" | grep -c '[0-9]')" "0"
    is "check $want_rc: the old image is still running" "$(running)" "$(dig_n 33)"
    is "check $want_rc: no compose up" "$(grep -c . "$T/ups")" "0"
    is "check $want_rc: no compose down" "$(grep -c . "$T/downs")" "0"
    is "check $want_rc: the record is unchanged" "$(cat "$STATE_DIR/gateway.json")" "$before"
    is "check $want_rc: the image it pulled is not kept" "$(grep -c "$(dig_n 34)" "$T/local")" "0"
  done
  echo 0 >"$T/zd-rc"; : >"$T/zd-out"
  ROOT="$prev_root"

  # The command line itself, with docker and timeout replaced: the fixed
  # command and no argument, by digest, docker's default bridge, the image's
  # unprivileged account, no capability, no new privileges, a read-only root
  # and a small /tmp, a process, CPU and memory limit with no swap, no log
  # kept by docker, one variable named and its value only in docker's
  # environment, no env file, no mount, no port, a time limit, stderr dropped.
  : >"$T/zd-docker"
  timeout() {
    if [ "$1" = 30 ]; then shift; "$@"; return; fi
    printf '%s\n' "$@" >"$T/zd-argv"
    printf '%s|%s|%s\n' "${DATABASE_URL:-unset}" "${PGOPTIONS:-unset}" "${GWS_RUN_ALLOWED_ACCOUNTS:-unset}" >"$T/zd-env"
    echo "noise on stderr someone@example.com" >&2
    printf 'access zero-diff: PASS\n'
    if [ -e "$T/zd-big" ]; then printf '%070000d\n' 0; fi
    return "$(cat "$T/zd-rc")"
  }
  docker() { echo "docker $*" >>"$T/zd-docker"; }
  # <args>: runs the real one; sets rc and out (its ZD_OUT, last newline kept)
  run_real() {
    if real_zd_run "$@" 2>"$T/zd-stderr"; then rc=0; else rc=$?; fi
    out=$ZD_OUT
  }
  z2="$REGISTRY_PREFIX/gateway@$(dig_n 35)"
  # Whatever the caller's environment holds for these two is put aside, so
  # the cases below start from a known state, and put back at the end.
  local had_url=no had_url_value="" had_pgo=no had_pgo_value="" had_allow=no had_allow_value=""
  if [ "${DATABASE_URL+set}" = set ]; then had_url=yes had_url_value=$DATABASE_URL; fi
  if [ "${PGOPTIONS+set}" = set ]; then had_pgo=yes had_pgo_value=$PGOPTIONS; fi
  if [ "${GWS_RUN_ALLOWED_ACCOUNTS+set}" = set ]; then had_allow=yes had_allow_value=$GWS_RUN_ALLOWED_ACCOUNTS; fi
  unset DATABASE_URL PGOPTIONS GWS_RUN_ALLOWED_ACCOUNTS
  run_real "$z2" "$zd_marker"
  is "the check's command line" "$(cat "$T/zd-argv")" "--kill-after=10
300
docker
run
--rm
--pull
never
--name
dtr-access-zero-diff-$$
--network
bridge
--user
node
--cap-drop
ALL
--security-opt
no-new-privileges
--read-only
--tmpfs
/tmp:rw,noexec,nosuid,size=16m
--pids-limit
64
--cpus
1
--memory
256m
--memory-swap
256m
--log-driver
none
--env
DATABASE_URL
$z2
node
dist/access-zero-diff.js"
  is "the URL is in no argument" "$(grep -c 'zd-marker-host' "$T/zd-argv")" "0"
  is "the URL is in docker's environment, and nothing sets PGOPTIONS or an allowlist" "$(cat "$T/zd-env")" "$zd_marker|unset|unset"
  # With the allowlist: named on the command line, its value only in
  # docker's environment.
  run_real "$z2" "$zd_marker" "$zd_allow"
  is "the allowlist is named after the URL, and nothing else changes" "$(cat "$T/zd-argv")" "$(printf '%s\n' --kill-after=10 300 docker run --rm \
    --pull never --name "dtr-access-zero-diff-$$" --network bridge --user node --cap-drop ALL --security-opt no-new-privileges \
    --read-only --tmpfs /tmp:rw,noexec,nosuid,size=16m --pids-limit 64 --cpus 1 --memory 256m --memory-swap 256m \
    --log-driver none --env DATABASE_URL --env GWS_RUN_ALLOWED_ACCOUNTS "$z2" node dist/access-zero-diff.js)"
  is "its value is in no argument" "$(grep -c -e allow-marker -e second-marker "$T/zd-argv")" "0"
  is "and is in docker's environment" "$(cut -d'|' -f3 "$T/zd-env")" "$zd_allow"
  is "and not in the script's own environment after it" "${GWS_RUN_ALLOWED_ACCOUNTS+set}" ""
  is "started unset, DATABASE_URL is still unset in the script after it" "${DATABASE_URL+set}" ""
  is "and the URL is nowhere in the script's environment" "$(env | grep -c 'zd-marker-host')" "0"
  # Started with an unrelated value, it is left exactly as it was: docker
  # still gets the URL from the env file, and the script keeps its own.
  local unrelated="unrelated://elsewhere.invalid/db"
  export DATABASE_URL="$unrelated"
  run_real "$z2" "$zd_marker"
  is "an inherited DATABASE_URL is left exactly as it was" "${DATABASE_URL-(unset)}" "$unrelated"
  is "and docker got the URL from the env file, not the inherited one" "$(cut -d'|' -f1 "$T/zd-env")" "$zd_marker"
  is "and the URL is nowhere in the script's environment" "$(env | grep -c 'zd-marker-host')" "0"
  unset DATABASE_URL
  run_real "$z2" "$zd_marker"
  is "its stdout is returned whole, last newline kept" "$out" "access zero-diff: PASS"$'\n'
  is "and its stderr is dropped" "$(grep -c . "$T/zd-stderr")" "0"
  is "a pass exits 0 and removes nothing" "$rc/$(grep -c . "$T/zd-docker")" "0/0"
  local zrc
  for zrc in 1 2; do
    echo "$zrc" >"$T/zd-rc"; run_real "$z2" "$zd_marker"
    is "the check's own exit $zrc is kept, and nothing is removed" "$rc/$(grep -c . "$T/zd-docker")" "$zrc/0"
  done
  echo 124 >"$T/zd-rc"; run_real "$z2" "$zd_marker"
  is "a timeout exits 124" "$rc" "124"
  is "and removes the container by its name" "$(cat "$T/zd-docker")" "docker rm --force dtr-access-zero-diff-$$"
  : >"$T/zd-docker"; echo 137 >"$T/zd-rc"; run_real "$z2" "$zd_marker"
  is "a kill before the limit is not a timeout" "$rc/$(grep -c . "$T/zd-docker")" "137/0"
  ZD_LIMIT=0; run_real "$z2" "$zd_marker"; ZD_LIMIT=300
  is "a kill at the limit is a timeout" "$rc/$(grep -c . "$T/zd-docker")" "124/1"
  : >"$T/zd-docker"; echo 141 >"$T/zd-rc"; run_real "$z2" "$zd_marker"
  is "a broken pipe keeps its exit and removes the container" "$rc/$(cat "$T/zd-docker")" "141/docker rm --force dtr-access-zero-diff-$$"
  : >"$T/zd-docker"; echo 125 >"$T/zd-rc"; run_real "$z2" "$zd_marker"
  is "docker's own failure also removes the container" "$rc/$(grep -c . "$T/zd-docker")" "125/1"
  : >"$T/zd-docker"; echo 0 >"$T/zd-rc"; touch "$T/zd-big"; run_real "$z2" "$zd_marker"; rm "$T/zd-big"
  is "output over the cap is a failure of its own" "$rc" "$ZD_CAPPED"
  is "and is cut to the cap" "${#out}" "$ZD_CAP"
  is "and removes the container" "$(cat "$T/zd-docker")" "docker rm --force dtr-access-zero-diff-$$"
  # What the cap leaves: a PASS that came first, and a cut last line.
  zd_answer "$out" >"$T/zd-relayed"
  is "the line the cap cut is not the verdict" "$ZD_LAST" "access zero-diff: PASS"
  unset -f timeout docker run_real
  if [ "$had_url" = yes ]; then export DATABASE_URL="$had_url_value"; fi
  if [ "$had_pgo" = yes ]; then export PGOPTIONS="$had_pgo_value"; fi
  if [ "$had_allow" = yes ]; then export GWS_RUN_ALLOWED_ACCOUNTS="$had_allow_value"; fi

  rm -rf "$T"
  if [ "$failed" = 1 ]; then exit 2; fi
  echo "host-deploy self-test ok: requests, ordering, put-back, rollback, pruning and the access check behave as documented."
}

main() {
  case "${1:-}" in
    --self-test)
      self_test ;;
    request)
      [ "$#" -eq 2 ] || { say "REFUSED. Not a request this host accepts."; exit 3; }
      handle_request "$2" ;;
    status)
      [ "$#" -eq 1 ] || { echo "usage: host-deploy status" >&2; exit 2; }
      handle_request "status" ;;
    previous)
      [ "$#" -eq 2 ] && surface_spec "$2" >/dev/null \
        || { echo "usage: host-deploy previous <surface>" >&2; exit 2; }
      local prev
      prev=$(state_get "$2" .previous.sha)
      [ -n "$prev" ] || { say "REFUSED. No previous image is recorded for $2."; exit 3; }
      handle_request "rollback $2 $prev" ;;
    *)
      echo "usage: host-deploy request \"<line>\" | previous <surface> | status | --self-test" >&2
      exit 2 ;;
  esac
}

main "$@"
