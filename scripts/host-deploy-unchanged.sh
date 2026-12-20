#!/bin/bash
# Proves that a change to scripts/host-deploy.sh leaves its existing requests
# answering exactly as before: the same lines, the same exit codes, and the
# same calls into the world, in the same order.
#
#   scripts/host-deploy-unchanged.sh [<base ref>]   # default origin/main
#   scripts/host-deploy-unchanged.sh --transcript <script>
#
# It runs one fixed set of requests (every kind of answer a deploy, a rollback
# and a status can give) against the base ref's copy of the script and against
# the working copy, each on the same made-up host, and diffs the two
# transcripts. Exit 0 when they are byte-identical, 1 when they differ (the
# diff is printed), 2 when it could not run.
#
# A pre-merge tool, run by hand on a pull request that changes the host
# script, and kept out of scripts/gate.sh on purpose: a change that means to
# alter an answer would fail it, and that is a review question, not a gate.
#
# The made-up host is the script's own seam: the functions between "everything
# that touches the world" and "decisions" are replaced here, as the script's
# self-test replaces them. Nothing runs docker, curl or ssh, and no file
# outside a temporary folder is written.
set -euo pipefail

transcript() { # <script>: prints the transcript
  local script="$1" T
  T=$(mktemp -d)
  # The script, without its last line (the call to main), read into this
  # shell so its functions can be replaced. It resets PATH and the locale
  # itself, as it does on the host.
  # (A file, not a process substitution: bash 3.2 cannot source one.)
  sed '$d' "$script" >"$T/script.sh"
  # shellcheck disable=SC1090,SC1091
  source "$T/script.sh"
  set +e
  declare -f handle_request do_deploy >/dev/null \
    || { echo "host-deploy-unchanged: $script does not define the request handlers" >&2; exit 2; }
  STATE_DIR="$T/state"
  mkdir "$STATE_DIR"
  : >"$T/order"; : >"$T/registry"; : >"$T/local"; : >"$T/running"; : >"$T/world"
  health_seconds() { echo 0; }
  HEALTH_WAIT=0
  # The clock is the one thing that differs between two runs: the record's
  # time is pinned, and the seconds an answer reports are masked in ask.
  date() { echo "2026-01-01T00:00:00Z"; }
  sha_n() { printf '%040d' "$1"; }
  dig_n() { printf 'sha256:%064d' "$1"; }
  on_main() { sha_n "$1" >>"$T/order"; echo >>"$T/order"; }
  publish() { echo "$(dig_n "$1") $(sha_n "${2:-$1}")" >>"$T/registry"; }
  world() { echo "world: $*" >>"$T/world"; }
  script_sum() { echo "transcript"; }
  file_sum() { echo "sum-of-${1##*/}"; }
  readable() { [ ! -e "$T/not-installed" ]; }
  record() { world "record $1"; }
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
    world "pull $1"
    grep -q "^$(digest_of "$1") " "$T/registry" || return 1
    grep -qx "$(digest_of "$1")" "$T/local" || digest_of "$1" >>"$T/local"
  }
  img_present() { grep -qx "$(digest_of "$1")" "$T/local"; }
  img_label() { grep "^$(digest_of "$1") " "$T/registry" | cut -d' ' -f2; }
  img_remove() {
    world "remove $1"
    grep -vx "$(digest_of "$1")" "$T/local" >"$T/local.new" || true; mv "$T/local.new" "$T/local"
  }
  svc_up() {
    world "up $1 $2"
    [ ! -e "$T/up-fails" ] || return 1
    img_present "$2" || return 1
    digest_of "$2" >"$T/running"; echo "$2" >"$T/running-ref"; rm -f "$T/stopped"
  }
  svc_down() { world "down $1"; : >"$T/running"; }
  svc_container() { if [ -s "$T/running" ]; then echo "container"; fi; }
  ctr_running() { [ ! -e "$T/stopped" ]; }
  ctr_image() { cat "$T/running-ref"; }
  ctr_image_id() { cat "$T/running"; }
  ctr_sha() {
    [ ! -e "$T/stopped" ] || return 1
    [ "$(cat "$T/running")" != "$(cat "$T/sick" 2>/dev/null)" ] || return 1
    img_label "x@$(cat "$T/running")"
  }
  # Anything a newer script runs inside a container before a start. On the
  # path this file proves, it must never be called, and if it were, the call
  # would be in the transcript.
  zd_run() { world "access check $*"; return 0; }
  found_running() { echo "$(dig_n "$1")" | tee -a "$T/local" "$T/running-ref" >"$T/running"; }

  ask() { # <request line>
    local out rc
    if out=$(handle_request "$1" 2>&1); then rc=0; else rc=$?; fi
    echo "== $1"
    printf '%s\n' "$out" | sed -E 's/(pull|total)=[0-9]+s/\1=Ns/g'
    echo "exit $rc"
    cat "$T/world"; : >"$T/world"
  }

  local s1 d1 n
  s1=$(sha_n 1); d1=$(dig_n 1)
  ask "deploy canary $s1 $d1 extra"
  for n in 1 2 3 4 5 6 7 8 9 10; do on_main "$n"; publish "$n"; done
  ask "status"
  ask "deploy canary $s1 $d1"
  ask "deploy canary $s1 $d1"
  ask "deploy canary $(sha_n 2) $(dig_n 2)"
  ask "deploy canary $s1 $d1"
  publish 90
  ask "deploy canary $(sha_n 90) $(dig_n 90)"
  publish 91 3
  ask "deploy canary $(sha_n 4) $(dig_n 91)"
  ask "deploy canary $(sha_n 3) $(dig_n 77)"
  touch "$T/api-down"; ask "deploy canary $(sha_n 3) $(dig_n 3)"; rm "$T/api-down"
  dig_n 3 >"$T/sick"; ask "deploy canary $(sha_n 3) $(dig_n 3)"; rm "$T/sick"
  touch "$T/up-fails"; ask "deploy canary $(sha_n 3) $(dig_n 3)"; rm "$T/up-fails"
  touch "$T/locked"; ask "deploy canary $(sha_n 3) $(dig_n 3)"; rm "$T/locked"
  ask "rollback canary $(sha_n 3)"
  ask "rollback canary $s1"
  ask "deploy canary $(sha_n 3) $(dig_n 3)"
  ask "status"
  # The gateway: first deploy over something a person started, a failed
  # deploy put back, a good one, a rollback, a refusal with no container.
  found_running 5
  ask "deploy gateway $(sha_n 4) $(dig_n 4)"
  dig_n 6 >"$T/sick"; ask "deploy gateway $(sha_n 6) $(dig_n 6)"; rm "$T/sick"
  ask "deploy gateway $(sha_n 6) $(dig_n 6)"
  ask "deploy gateway $(sha_n 7) $(dig_n 7)"
  ask "rollback gateway $(sha_n 6)"
  ask "deploy gateway $(sha_n 8) $(dig_n 8)"
  touch "$T/not-installed"; ask "deploy gateway $(sha_n 9) $(dig_n 9)"; rm "$T/not-installed"
  : >"$T/running"
  ask "deploy gateway $(sha_n 9) $(dig_n 9)"
  ask "status"
  rm -rf "$T"
}

if [ "${1:-}" = "--transcript" ]; then
  [ "$#" -eq 2 ] || { echo "usage: $0 --transcript <script>" >&2; exit 2; }
  transcript "$2"
  exit 0
fi

base="${1:-origin/main}"
here=$(cd "$(dirname "$0")/.." && pwd)
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
git -C "$here" show "$base:scripts/host-deploy.sh" >"$dir/base.sh" 2>/dev/null \
  || { echo "host-deploy-unchanged: could not read scripts/host-deploy.sh at $base" >&2; exit 2; }
bash "$0" --transcript "$dir/base.sh" >"$dir/base.txt" 2>&1 || { echo "host-deploy-unchanged: the base transcript did not run" >&2; exit 2; }
bash "$0" --transcript "$here/scripts/host-deploy.sh" >"$dir/new.txt" 2>&1 || { echo "host-deploy-unchanged: the new transcript did not run" >&2; exit 2; }
# A transcript that never reached a decision proves nothing: both must hold
# every kind of answer.
for f in base new; do
  for want in "host-deploy: OK. deploy" "host-deploy: OK. rollback" "host-deploy: REFUSED." "host-deploy: FAILED." "world: up "; do
    grep -Fq -- "$want" "$dir/$f.txt" \
      || { echo "host-deploy-unchanged: the $f transcript has no '$want' line, so it ran nothing" >&2; exit 2; }
  done
done
lines=$(wc -l <"$dir/base.txt" | tr -d ' ')
if diff -u "$dir/base.txt" "$dir/new.txt"; then
  echo "host-deploy-unchanged ok: $lines transcript lines, byte-identical to $base."
else
  echo "host-deploy-unchanged FAILED: the transcript differs from $base."
  exit 1
fi
