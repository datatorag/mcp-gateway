#!/usr/bin/env bash
# Render an .env file from AWS SSM Parameter Store.
# Usage: render-env.sh [ssm-path] [outfile]
#   AWS_PROFILE / AWS_REGION respected; defaults: path /datatorag-mcp/prd, outfile ./.env
#
# On a laptop it is run from a checkout, for the dev file (see .env.example).
#
# On the production host it does not need a checkout: a person installs a
# copy beside the deploy files and renders the gateway's env file where both
# deploy paths read it (see the deploy skill):
#   AWS_PROFILE=<read-only profile> /opt/datatorag-deploy/bin/render-env \
#     /datatorag-mcp/prd /opt/datatorag-deploy/env/gateway.env
#
# The new file replaces the old one in one step and only if something was
# read: a failed or empty read leaves the file that was there. A running
# gateway keeps the values it started with until it is restarted.
#
# Only declared names are written: the names the gateway's config schema
# declares and the names the production compose file reads, listed below
# (a test fails when the list and those two disagree). Any other parameter
# under the path, or one whose name is not a valid environment name, is
# left out and named on stderr. A value holding a line break would break the
# file's NAME=value shape, so the whole render is refused, naming the
# parameter and never its value, and the file that was there stays.
set -euo pipefail
# The file holds secrets from its first byte: nobody else may read it while it
# is being written, whatever the folder's mode is.
umask 077

SSM_PATH="${1:-/datatorag-mcp/prd}"
OUT="${2:-.env}"
REGION="${AWS_REGION:-us-west-2}"

# BEGIN DECLARED NAMES (kept equal to the config schema and the compose file by render-env.test.ts)
DECLARED="
ANTHROPIC_API_KEY
APIFY_API_TOKEN
ASK_FIRST
ATLASSIAN_CLIENT_ID
ATLASSIAN_CLIENT_SECRET
BREVO_API_KEY
BREVO_OAUTH_CLIENT_ID
BREVO_OAUTH_CLIENT_SECRET
CONNECTION_TOKEN_KEYS
CRON_SECRET
DATABASE_URL
DOCKER_HOST_OVERRIDE
GATEWAY_BASE_URL
GATEWAY_IMAGE
GATEWAY_PORT
GATEWAY_SHA
GOOGLE_CLIENT_ID
GOOGLE_CLIENT_SECRET
GOOGLE_GWS_CLIENT_ID
GOOGLE_GWS_CLIENT_SECRET
GWS_RUN_ALLOWED_ACCOUNTS
INTERNAL_EXCLUDE_EMAILS
INTERNAL_EXCLUDE_IDS
LEADS_CONFIRMATION_FROM
LEADS_IP_SALT
NEXT_PUBLIC_GOOGLE_ADS_CONVERSION_LABEL
NEXT_PUBLIC_GOOGLE_ADS_SIGNUP_CONVERSION_LABEL
NEXT_PUBLIC_POSTHOG_KEY
NODE_ENV
NOTION_OAUTH_CLIENT_ID
NOTION_OAUTH_CLIENT_SECRET
PLAYGROUND_MESSAGE_CAP
PLAYGROUND_MODEL
PLUGIN_MCP_URLS
POSTHOG_ALLOW_NONPRODUCTION
POSTHOG_API_KEY
POSTHOG_CONNECTOR_BASE_URL
POSTHOG_PERSONAL_API_KEY
POSTHOG_PROJECT_ID
PUBLIC_APP_URL
SCRAPE_DAILY_CEILING_USD
SCRAPE_FETCH_PROXY
SCRAPE_HOST_HASH_KEY
SKILLS_DENYLIST
SKILL_RUN_APPROVAL_CARD
SLACK_BOT_TOKEN
SLACK_CHANNEL_ALERTS
SLACK_CHANNEL_DIGEST
SLACK_CHANNEL_FEEDBACK
SLACK_CHANNEL_LEADS
SLACK_CONNECTOR_CLIENT_ID
SLACK_CONNECTOR_CLIENT_SECRET
SLACK_CONNECTOR_TEAM_ID
STRIPE_API_KEY
STRIPE_METER_EVENT_NAME
STRIPE_METER_ID
STRIPE_PAYG_PRICE_ID
STRIPE_PROMOTION_CODE_ID
STRIPE_PRO_MONTHLY_PRICE_ID
STRIPE_PRO_YEARLY_PRICE_ID
STRIPE_SEAT_MONTHLY_PRICE_ID
STRIPE_SEAT_PORTAL_CONFIGURATION_ID
STRIPE_SEAT_YEARLY_PRICE_ID
STRIPE_WEBHOOK_SECRET
TEST_RUNNER_ENVIRONMENT
TEST_RUNNER_FIXTURES
"
# END DECLARED NAMES

trap 'rm -f "$OUT.tmp" "$OUT.read.tmp"' EXIT
aws ssm get-parameters-by-path \
  --path "$SSM_PATH" --with-decryption --region "$REGION" --output json > "$OUT.read.tmp"

NAMES='.Parameters[] | {name: (.Name | split("/") | last), value: .Value}'
VALID='test("^[A-Za-z_][A-Za-z0-9_]*$")'

BROKEN=$(jq -r "$NAMES | select(.value | test(\"[\\r\\n]\")) | .name" "$OUT.read.tmp")
if [ -n "$BROKEN" ]; then
  echo "ERROR: a value holds a line break, which the env file cannot carry. Nothing was written; $OUT is unchanged. Parameters:" >&2
  echo "$BROKEN" | sed 's/^/  /' >&2
  exit 1
fi

LEFT_OUT=$(jq -r --arg declared "$DECLARED" \
  "(\$declared | split(\"\\n\") | map(select(length > 0))) as \$d | $NAMES | select((.name | $VALID | not) or (.name as \$n | \$d | index(\$n) | not)) | .name" \
  "$OUT.read.tmp")
if [ -n "$LEFT_OUT" ]; then
  echo "left out, not a name the gateway declares:" >&2
  echo "$LEFT_OUT" | sed 's/^/  /' >&2
fi

jq -r --arg declared "$DECLARED" \
  "(\$declared | split(\"\\n\") | map(select(length > 0))) as \$d | $NAMES | select((.name | $VALID) and (.name as \$n | \$d | index(\$n))) | .name + \"=\" + .value" \
  "$OUT.read.tmp" | sort > "$OUT.tmp"
rm -f "$OUT.read.tmp"

COUNT=$(wc -l < "$OUT.tmp" | tr -d ' ')
if [ "$COUNT" -eq 0 ]; then
  echo "ERROR: no declared parameters found under $SSM_PATH. Refusing to write an empty $OUT" >&2
  rm -f "$OUT.tmp"
  exit 1
fi

mv "$OUT.tmp" "$OUT"
chmod 600 "$OUT"
echo "rendered $COUNT vars from $SSM_PATH -> $OUT"
