#!/bin/bash
# Tests the request line release.yml builds and checks, against the host
# script that has to accept it.
#
#   bash scripts/release-request.test.sh
#
# It runs the workflow's own shell, cut out of the file: the request step
# ("What will be asked of the host") with the lookup of the digest and git
# replaced, and the deploy job's check of the line. Then every line that check
# accepts or refuses is put to the host script's own parser, which must agree.
# Nothing reaches GitHub, a registry or a host.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
WF="$ROOT/.github/workflows/release.yml"
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
failed=0
fail() { echo "release-request test FAILED: $1"; failed=1; }

# The `run: |` block of the step with this name, unindented.
step_script() { # <step name>
  awk -v name="$1" '
    $0 ~ "- name: " name "$" { found = 1; next }
    found && /^ *run: \|$/ { inrun = 1; match($0, /^ */); ind = RLENGTH + 2; next }
    inrun && /^ *- name: / { exit }
    inrun { if ($0 ~ /^ *$/) print ""; else if (match($0, /^ */) && RLENGTH >= ind) print substr($0, ind + 1); else exit }
  ' "$WF"
}

step_script "What will be asked of the host" >"$T/request.sh"
grep -q 'line="deploy $INPUT_SURFACE $INPUT_SHA $digest"' "$T/request.sh" \
  || { echo "release-request test FAILED: could not find the request step in release.yml"; exit 2; }
# The deploy job's check of the line: the test and the line after it.
grep -A1 '\[\[ "$LINE" =~' "$WF" | sed 's/^ *//' >"$T/check.sh"
[ "$(grep -c . "$T/check.sh")" = 2 ] \
  || { echo "release-request test FAILED: could not find the line check in release.yml"; exit 2; }

# A made-up checkout: the files the step reads, a digest lookup that answers
# one digest, and a git that says every commit is on main.
mkdir -p "$T/repo/scripts" "$T/repo/docker/canary" "$T/bin"
cp "$ROOT/scripts/host-deploy.sh" "$T/repo/scripts/"
cp "$ROOT/docker/docker-compose.prod.yml" "$T/repo/docker/"
cp "$ROOT/docker/canary/compose.host.yml" "$T/repo/docker/canary/"
DIGEST="sha256:$(printf '%064d' 7)"
printf '#!/bin/bash\necho %s\n' "$DIGEST" >"$T/repo/scripts/published-digest.sh"
printf '#!/bin/bash\nexit 0\n' >"$T/bin/git"
chmod +x "$T/repo/scripts/published-digest.sh" "$T/bin/git"
SHA=$(printf '%040d' 3)

request() { # <surface> <rollback> <access_zero_diff> <min users>: sets out, rc and line
  : >"$T/output"; : >"$T/summary"
  rc=0
  out=$(cd "$T/repo" && env PATH="$T/bin:$PATH" REF=refs/heads/main \
    INPUT_SURFACE="$1" INPUT_SHA="$SHA" INPUT_ROLLBACK="$2" INPUT_ACCESS_ZERO_DIFF="$3" \
    INPUT_ACCESS_ZERO_DIFF_MIN_USERS="$4" \
    GITHUB_OUTPUT="$T/output" GITHUB_STEP_SUMMARY="$T/summary" bash "$T/request.sh" 2>&1) || rc=$?
  line=$(sed -n 's/^line=//p' "$T/output")
}
want_line() { # <description> <surface> <rollback> <access_zero_diff> <min users> <line>
  request "$2" "$3" "$4" "$5"
  [ "$rc" = 0 ] && [ "$line" = "$6" ] || fail "$1: exit $rc, line '$line', wanted '$6' ($out)"
}
want_refusal() { # <description> <surface> <rollback> <access_zero_diff> <min users> <text>
  request "$2" "$3" "$4" "$5"
  [ "$rc" != 0 ] && [ -z "$line" ] && grep -Fq -- "$6" <<<"$out" || fail "$1: exit $rc, line '$line' ($out)"
}

want_line "a gateway deploy, check off" gateway false false "" "deploy gateway $SHA $DIGEST"
want_line "a canary deploy, check off" canary false false "" "deploy canary $SHA $DIGEST"
want_line "a rollback, check off" gateway true false "" "rollback gateway $SHA"
want_line "a gateway deploy, check on" gateway false true 25 "deploy gateway $SHA $DIGEST zerodiff 25"
want_line "the largest count" gateway false true 999999999 "deploy gateway $SHA $DIGEST zerodiff 999999999"
want_refusal "the check on a canary deploy" canary false true 25 "gateway deploy only"
want_refusal "the check on a rollback" gateway true true 25 "a rollback cannot ask for it"
want_refusal "an input that is not a boolean" gateway false "node dist/x.js" "" "must be true or false"
want_refusal "an empty input" gateway false "" "" "must be true or false"
for n in "" 0 01 -1 1e3 12a " 5" "5 " "5 x" 1234567890 "5;id" '$(id)'; do
  want_refusal "a count of '$n' with the check" gateway false true "$n" "access_zero_diff_min_users is required"
done
want_refusal "a count without the check" gateway false false 25 "used only with access_zero_diff"
want_refusal "a count on a rollback without the check" gateway true false 25 "used only with access_zero_diff"

# The deploy job's check, and the host's parser, on the same lines.
LINE=""
line_ok() { # <line>: the workflow's check
  LINE="$1"
  ( eval "$(cat "$T/check.sh")" ) >/dev/null 2>&1
}
sed '$d' "$ROOT/scripts/host-deploy.sh" >"$T/host.sh"
host_ok() { # <line>: the host's parser
  ( # shellcheck disable=SC1090,SC1091
    source "$T/host.sh"; parse_request "$1" )
}
for good in \
  "deploy gateway $SHA $DIGEST" "deploy canary $SHA $DIGEST" "deploy gateway $SHA $DIGEST zerodiff 25" \
  "deploy gateway $SHA $DIGEST zerodiff 1" "deploy gateway $SHA $DIGEST zerodiff 999999999" \
  "rollback gateway $SHA" "rollback canary $SHA"; do
  line_ok "$good" || fail "the workflow refuses a request it should send: $good"
  host_ok "$good" || fail "the host refuses a request the workflow sends: $good"
done
for bad in \
  "deploy canary $SHA $DIGEST zerodiff 25" "rollback gateway $SHA zerodiff 25" "deploy gateway $SHA $DIGEST zerodiff" \
  "deploy gateway $SHA $DIGEST zerodiff 0" "deploy gateway $SHA $DIGEST zerodiff 01" "deploy gateway $SHA $DIGEST zerodiff -1" \
  "deploy gateway $SHA $DIGEST zerodiff 1e3" "deploy gateway $SHA $DIGEST zerodiff 12a" "deploy gateway $SHA $DIGEST zerodiff 1234567890" \
  "deploy gateway $SHA $DIGEST zerodiff 25 x" "deploy gateway $SHA $DIGEST zerodiff 25 " "deploy gateway $SHA $DIGEST zerodiff  25" \
  "deploy gateway $SHA $DIGEST 25" "deploy gateway $SHA $DIGEST true 25" "deploy gateway $SHA $DIGEST ZERODIFF 25" \
  "deploy gateway $SHA $DIGEST node dist/access-zero-diff.js" "deploy gateway $SHA $DIGEST zerodiff 25;id"; do
  ! line_ok "$bad" || fail "the workflow would send: $bad"
  ! host_ok "$bad" || fail "the host would accept: $bad"
done

if [ "$failed" = 1 ]; then exit 1; fi
echo "release-request test ok: the request step builds the line each input asks for, and the workflow and the host accept the same lines."
