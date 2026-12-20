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

request() { # <surface> <rollback> <access_zero_diff>: sets out, rc and line
  : >"$T/output"; : >"$T/summary"
  rc=0
  out=$(cd "$T/repo" && env PATH="$T/bin:$PATH" REF=refs/heads/main \
    INPUT_SURFACE="$1" INPUT_SHA="$SHA" INPUT_ROLLBACK="$2" INPUT_ACCESS_ZERO_DIFF="$3" \
    GITHUB_OUTPUT="$T/output" GITHUB_STEP_SUMMARY="$T/summary" bash "$T/request.sh" 2>&1) || rc=$?
  line=$(sed -n 's/^line=//p' "$T/output")
}
want_line() { # <description> <surface> <rollback> <access_zero_diff> <line>
  request "$2" "$3" "$4"
  [ "$rc" = 0 ] && [ "$line" = "$5" ] || fail "$1: exit $rc, line '$line', wanted '$5' ($out)"
}
want_refusal() { # <description> <surface> <rollback> <access_zero_diff> <text>
  request "$2" "$3" "$4"
  [ "$rc" != 0 ] && [ -z "$line" ] && grep -Fq -- "$5" <<<"$out" || fail "$1: exit $rc, line '$line' ($out)"
}

want_line "a gateway deploy, check off" gateway false false "deploy gateway $SHA $DIGEST"
want_line "a canary deploy, check off" canary false false "deploy canary $SHA $DIGEST"
want_line "a rollback, check off" gateway true false "rollback gateway $SHA"
want_line "a gateway deploy, check on" gateway false true "deploy gateway $SHA $DIGEST zerodiff"
want_refusal "the check on a canary deploy" canary false true "gateway deploy only"
want_refusal "the check on a rollback" gateway true true "a rollback cannot ask for it"
want_refusal "an input that is not a boolean" gateway false "node dist/x.js" "must be true or false"
want_refusal "an empty input" gateway false "" "must be true or false"

# No count is asked for or carried: the check's input is the boolean alone.
if grep -q 'min_users' "$WF"; then fail "release.yml still names a user count input"; fi
# The deploy job's time: 25 minutes with the check, 15 without.
grep -qx '    timeout-minutes: ${{ inputs.access_zero_diff && 25 || 15 }}' "$WF" \
  || fail "the deploy job's timeout-minutes is not 25 with the check and 15 without"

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
  "deploy gateway $SHA $DIGEST" "deploy canary $SHA $DIGEST" "deploy gateway $SHA $DIGEST zerodiff" \
  "rollback gateway $SHA" "rollback canary $SHA"; do
  line_ok "$good" || fail "the workflow refuses a request it should send: $good"
  host_ok "$good" || fail "the host refuses a request the workflow sends: $good"
done
for bad in \
  "deploy canary $SHA $DIGEST zerodiff" "rollback gateway $SHA zerodiff" "deploy gateway $SHA $DIGEST zerodiff 25" \
  "deploy gateway $SHA $DIGEST zerodiff 1" "deploy gateway $SHA $DIGEST zerodiff x" "deploy gateway $SHA $DIGEST zerodiff " \
  "deploy gateway $SHA $DIGEST  zerodiff" "deploy gateway $SHA $DIGEST 25" "deploy gateway $SHA $DIGEST true" \
  "deploy gateway $SHA $DIGEST ZERODIFF" "deploy gateway $SHA $DIGEST zerodiffs" \
  "deploy gateway $SHA $DIGEST node dist/access-zero-diff.js" "deploy gateway $SHA $DIGEST zerodiff;id"; do
  ! line_ok "$bad" || fail "the workflow would send: $bad"
  ! host_ok "$bad" || fail "the host would accept: $bad"
done

# The deploy step itself ("Ask the host"), with ssh replaced by a host that
# answers a status and an OK. With the check on, the step summary does not
# say how long the host took: that time grows with the number of users.
step_script "Ask the host" >"$T/deploy.sh"
grep -q 'ask "$LINE"' "$T/deploy.sh" || { echo "release-request test FAILED: could not find the deploy step in release.yml"; exit 2; }
cat >"$T/bin/ssh" <<'STUB'
#!/bin/bash
line="${@: -1}"
echo "host-deploy: script $SCRIPT_ON_MAIN"
case "$line" in
  status) echo "host-deploy: compose gateway $COMPOSE_ON_MAIN"; echo "host-deploy: compose canary $COMPOSE_ON_MAIN" ;;
  *) echo "host-deploy: OK. deploy gateway" ;;
esac
STUB
chmod +x "$T/bin/ssh"
deploy_step() { # <line>: sets drc; the summary is in $T/dsummary
  : >"$T/dsummary"; drc=0
  env PATH="$T/bin:$PATH" LINE="$1" SCRIPT_ON_MAIN="$(printf '%064d' 1)" COMPOSE_ON_MAIN="$(printf '%064d' 2)" \
    DEPLOY_SSH_KEY=key DEPLOY_HOST=host.invalid DEPLOY_KNOWN_HOSTS=known GITHUB_STEP_SUMMARY="$T/dsummary" \
    bash "$T/deploy.sh" >"$T/dout" 2>&1 || drc=$?
}
deploy_step "deploy gateway $SHA $DIGEST"
[ "$drc" = 0 ] && grep -Eq '^The host answered in [0-9]+s, exit 0:$' "$T/dsummary" \
  || fail "with the check off, the summary no longer says how long the host took (exit $drc): $(cat "$T/dout")"
deploy_step "deploy gateway $SHA $DIGEST zerodiff"
[ "$drc" = 0 ] && grep -qx 'The host answered, exit 0:' "$T/dsummary" && ! grep -q 'answered in' "$T/dsummary" \
  || fail "with the check on, the summary says how long the host took (exit $drc): $(cat "$T/dsummary")"

if [ "$failed" = 1 ]; then exit 1; fi
echo "release-request test ok: the request step builds the line each input asks for, the workflow and the host accept the same lines, and the deploy step gives no host time with the check on."
