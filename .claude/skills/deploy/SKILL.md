---
name: deploy
description: Use when deploying the DataToRAG MCP gateway to production. The normal path is the pipeline (GitHub builds the image, an approved workflow run asks the host to start it by digest). Also covers the scripted fallback (SSH, git pull, Docker rebuild), health checks, env rendering, migrations and plugin reinstall.
user_invocable: true
---

# Deploy DataToRAG MCP Gateway

## Prerequisites

- AWS CLI configured with a profile that has Lightsail access
- The production instance runs Docker Compose on AWS Lightsail

## Pipeline path (the normal path: the gateway and the canary)

GitHub builds the image and the host runs it by digest; nothing is built on
the host. Two surfaces: the `gateway`, and the `canary` (a container that only
answers `/health`, for proving a pipeline change without touching the
gateway). **The gateway deploys this way since 2026-10-09.** Its first
pipeline deploy replaced the host-built container with about five seconds of
outage seen from outside, and the plugins and the environment came through
unchanged. The gateway mounts no volume since the SCRUM-390 close-out. The scripted path below is the fallback.

Still by hand, before a gateway deploy that needs them: rendering the env file
(step 2b) and migrations. And a go, in words, from a person, every time.

```bash
# a deploy: the commit must be on main and have an image built there
gh workflow run release.yml --ref main -f surface=<canary|gateway> -f sha=<full-sha>
# a rollback: the commit being returned to, which must be the previous image
gh workflow run release.yml --ref main -f surface=<canary|gateway> -f sha=<full-sha> -f rollback=true
# a gateway deploy that runs the access check from the new image first
gh workflow run release.yml --ref main -f surface=gateway -f sha=<full-sha> -f access_zero_diff=true
```

- The run stops at the `production` environment until its reviewer approves.
  The approval is a record. The go is still a person saying so, in words.
- Read the answer in the run's summary: the lines starting `host-deploy:`.
  `OK` names the sha, the digest and the previous sha. `REFUSED` changed
  nothing. `FAILED` means the host put the old image back; the line says if it
  could not.
- The digest comes from the record the build run on `main` kept
  (`scripts/published-digest.sh`), never from the registry tag. No record
  means no deploy: the commit was not built on `main`, or the record is older
  than 90 days.
- The host refuses a commit that is not on `main` or not newer than the one
  running. Going back is `rollback`, one step, to the image recorded as
  previous.
- `scripts/host-deploy.sh` is installed on the host by a person and is never
  updated by a deploy. Every answer starts with its checksum; the run warns
  when that is not the checksum of the copy on `main`. Changing the script on
  the host is a host change with its own go.
- The compose file each surface runs under is also installed by a person:
  `docker/canary/compose.host.yml` and, for the gateway,
  `docker/docker-compose.prod.yml`. The run asks the host for its status first
  and **stops a deploy when the installed copy's checksum is not the file on
  `main`**. So a change to the gateway's compose file (a new value in
  `environment`, most often) needs the copy on the host replaced, a host
  change with its own go, before the next deploy. A rollback is not held to
  this. The check is the workflow's, a guard against a forgotten install; it
  does not bind someone who holds the deploy key and talks to the host
  directly. What binds them is the host script.
- The access check (`access_zero_diff`, a boolean input, off by default)
  runs on a gateway deploy only, and never on a rollback; the workflow
  refuses either combination. The input is the boolean and nothing else. It
  reaches the host as one fixed word at the end of the request line,
  `deploy gateway <sha> <digest> zerodiff`, which the workflow and the host
  script each check the same way. The command is fixed in the host script,
  `node dist/access-zero-diff.js`, and takes no argument: it decides on its
  own whether it checked every user. With the check on, the deploy job gets
  25 minutes instead of 15.
- After the pull and before the start, the host runs it as `docker run --rm`
  on the new image by digest, with a limit of 300 seconds and as little else
  as it needs: docker's default bridge network (outbound only, so not the
  gateway's network and none of its ports), the image's unprivileged `node`
  account, every capability dropped, no new privileges, a read-only root
  filesystem with a 16 MB `/tmp`, at most 64 processes, one CPU, 256 MB of
  memory with no swap (its measured peak is about 94 MB), no log kept by docker, no volume, and no port.
- The check gets at most two variables and nothing else of the gateway's:
  `DATABASE_URL`, and `GWS_RUN_ALLOWED_ACCOUNTS` when the env file sets it
  (both sides of the comparison judge gws_run by that list, as the gateway
  does; with no line for it the check runs without one, as the gateway
  would). Each is read from the gateway's env file as text, never sourced.
  The host reads only a plain unquoted `KEY=value` line, as render-env writes
  it. A value that starts with a quote, holds a tab or a carriage return, or
  another line that sets the key (with `export `, with spaces around `=`,
  indented), makes it unusable, and the deploy stops; so does a space in the
  URL, or anything in the allowlist other than addresses separated by
  commas and single spaces. Quotes are refused, not stripped. Each value
  reaches docker in its environment, and the command line only names it
  (`--env DATABASE_URL`, `--env GWS_RUN_ALLOWED_ACCOUNTS`), so neither is in
  an argument list, the answer, or the host's log: one is a credential, the
  other holds addresses. The env file is not passed and not mounted. The command builds its
  database client from that variable alone and makes its own session read
  only, with a 30 second statement limit and a 5 second lock wait; the host
  sets none of that.
- The check prints its counts, then its verdict as its last line:
  `access zero-diff: PASS`, `access zero-diff: FAIL`, or
  `access zero-diff: INCOMPLETE (<reason>)`. It exits 0 on PASS, 1 on FAIL,
  and 2 on INCOMPLETE or a refusal (a refusal is one line on stderr).
- The public answer carries the verdict line alone, and never a digit: no
  production count reaches the workflow log, the step summary, or the
  request line. The count lines go to the host's own log only, the way the
  script records its other events (`logger -t host-deploy`; read them with
  `journalctl -t host-deploy` on the host), at most 40 lines of the check's
  own safe shape with no word shaped like an id. Everything else, its stderr
  included, is dropped. Its output is capped at 64 KiB, and a last line with
  no newline after it (cut by the cap, or by the check dying mid-write) is
  dropped.
- The verdict is the last whole line the check printed, before any
  filtering, and an exit counts only when it agrees. The deploy goes ahead
  only on exit 0 with `access zero-diff: PASS` as that line; a line printed
  after PASS, whatever it is, means no PASS. Exit 1 with
  `access zero-diff: FAIL` last is a difference (or a connection row outside
  the personal space that the check cannot explain), and exit 2 with an
  INCOMPLETE verdict last is an incomplete check. The verdict line is
  relayed only in those three agreeing cases. Every other outcome is a
  failed check, said with the fixed line alone and no verdict: node's own
  exit 1 (a missing file, an unhandled error), a refusal, a verdict that does
  not match the exit, PASS cut short or not last, output over the cap, out of
  memory, or docker's own failure. Each stops the deploy with exit 4 and one
  line, none with a digit:
  `access zero-diff found a difference; not deploying`,
  `access zero-diff incomplete; not deploying`,
  `access zero-diff check failed; not deploying`,
  `access zero-diff check timed out; not deploying`, or
  `access zero-diff check failed: no usable DATABASE_URL in the env file; not deploying`.
  Nothing is started or stopped, the record is not written, and the image
  the request pulled is removed. On a timeout, a cap, or any exit that is not
  the check's own, the container is also removed by name.
- Time: the check runs about 21 statements per user, so its run time is
  roughly users times 21 times the database's round trip. At 3 to 5 ms a
  statement that is 60 to 105 ms a user, which fits the 300 second limit up
  to roughly 2,800 to 4,700 users; a larger database makes the check time
  out, which stops the deploy, and is the sign to raise the limit. It can
  hold the host's lock about six minutes longer than a deploy without it.
  Because that time grows with the number of users, the public log never
  shows it with the check on: the success line has no `pull=` or `total=`,
  and the step summary does not say how long the host took. Both timings
  are in the host's log (`timing: deploy ...`). With the check off, both
  lines are as they always were. A
  host script older than this option refuses the word, which changes
  nothing. The check needs an image that ships `dist/access-zero-diff.js`;
  on an image without it, the run fails and the deploy stops.
- With GitHub unavailable, an operator on the host runs
  `sudo host-deploy previous <surface>`, or `sudo host-deploy status` to read
  what is recorded.

For the gateway, also:

- A pipeline deploy restarts the gateway once, like any deploy. Sessions are
  dropped and clients re-initialize.
- It does not render the env file and does not run a migration. Step 2b
  below and the Migrations section still apply, before the deploy, by hand.
  The host script reads `/opt/datatorag-deploy/env/gateway.env`, the same
  file the scripted path reads.
- The commit the host checks is the one the image was built with, read inside
  the container once `/health` answers ok. The gateway gets two minutes to
  do so; counting the last wait and the last ask, the script gives up after
  at most about 132 seconds. A put-back gets the same again. Those two waits
  alone are over four minutes; with the limits on the pull (ten minutes) and
  on each start (three minutes), one request can hold the host's lock for
  longer than the workflow job's fifteen minutes. The job then ends without
  an answer while the host script carries on to the end: once a deploy or a
  rollback holds the lock, a cancelled job or a dropped connection does not
  stop it before the put-back or the record. Read `host-deploy status`, or
  the host's log, before asking again. (A host script older than this rule
  could be stopped at that point and leave a failed start in place; the
  checksum in every answer says which script the host has.)
- The host script judges a deploy against what is RUNNING, not against its
  record. When the running container is not the image it last deployed (its
  first deploy on a host, or any time after the scripted path was used), the
  new commit must be newer than the commit that container reports, and a
  start that fails is put back to that container's image. If that container
  cannot say which commit it is (it is unhealthy, or was built without one),
  the pipeline refuses and the scripted path is the way in.
- `rollback` is one step back, to the image the last pipeline deploy itself
  replaced, and only while the gateway is still on the image that deploy
  started. A pipeline deploy over an image the scripted path started (the
  first one always is) records NO previous: the answer says `previous=none`
  and there is no pipeline rollback until the next deploy. Once the scripted
  path has started something else, a rollback is refused too. In both cases
  the way back is the scripted path. `status` shows the record, which names
  the last image the PIPELINE deployed; read `docker ps` for what is running.
- Never run the two paths at the same time. The scripted path does not take
  the host script's lock. And after a pipeline deploy, the scripted path's
  next `rollback-<sha>` tag is named from `.deployed-sha`, which the pipeline
  does not write, so that one tag carries the wrong commit in its name: read
  the image's revision label, not the tag.
- `docker stop` does not hold the gateway down against the pipeline: a
  request for the recorded image starts a stopped container again. To keep
  it down in an incident, remove the container (every request is then
  refused) or remove the deploy key's line on the host.
- The pipeline replaces the gateway's container; it never creates or removes
  it. With no gateway container on the host at all, or when the host cannot
  be asked what is running, every request is refused and nothing changes.
  The recorded image, stopped, is the one thing it will start again as is.

Known limits of the host script, none of them a way to start the wrong
image:

- Its waits on docker use `timeout` with no kill fallback. A docker client
  that ignored the stop signal would hold the lock until a person ended it.
- The canary may be absent. With its container gone, the pipeline will not
  start the recorded commit again (it is "not newer" than itself); it will
  deploy a newer one. If the recorded commit is the tip of `main`, a person
  starts the canary on the host.
- The pipeline does not write `.deployed-sha`. After a pipeline deploy that
  file names the last commit the SCRIPTED path deployed.

## Scripted path (the gateway's fallback)

The pipeline (`release.yml`) is the deploy path. This script is the fallback
for a GitHub outage, kept on purpose; it builds on the host from a checkout.

`scripts/deploy-gateway-fallback.sh <full-sha>` runs steps 2 to 4 below in one go, with
the host and key taken from the environment so no live value lives in the
repo:

```bash
DEPLOY_HOST=ubuntu@<ip> DEPLOY_KEY=<pem> scripts/deploy-gateway-fallback.sh <full-sha>
```

What it guarantees, and the manual path must match:

- The rollback image is tagged `docker-gateway:rollback-<sha>` from the sha
  that is RUNNING (the host's `.deployed-sha`), before anything builds. The
  checkout is verified to be the requested sha before the build.
- Only the newest five rollback tags are kept (`DEPLOY_KEEP_ROLLBACKS`); each
  is a full image and the host disk filled once with dozens of them.
- The build cache is cut back to `DEPLOY_CACHE_MAX` (default 10GB) after a
  healthy deploy, with `docker builder prune`, which never removes an image.
  It grows by gigabytes a build; left alone it reached tens of gigabytes.
- A failed build, or a container that was not recreated, stops before the
  deployed sha is recorded. The old container keeps serving and `/health`
  stays ok, so health alone never proves the new sha is live: check the
  container's created time and the served build.
- `.deployed-sha` is written only after `/health` answers ok.

It does not render the env file (step 2b) and does not touch plugins (step 5).

## Steps

1. **Resolve SSH access**
   - Use `aws lightsail get-instances` to find the instance IP
   - Use `aws lightsail download-default-key-pair` to get the SSH key if needed
   - Save to a temp file with `chmod 600`, connect as `ubuntu@<instance-ip>`
   - If AWS CLI has SSL issues, set `AWS_CA_BUNDLE=""` as a workaround

2. **Pull latest code on the server**
   ```bash
   ssh -i <key> ubuntu@<ip> "cd ~/datatorag-mcp && git pull origin main"
   ```

2b. **Render the gateway's env file from SSM (secrets source of truth)**
   ```bash
   ssh -i <key> ubuntu@<ip> \
     "AWS_PROFILE=ssm-read /opt/datatorag-deploy/bin/render-env /datatorag-mcp/prd /opt/datatorag-deploy/env/gateway.env"
   ```
   - The file is `/opt/datatorag-deploy/env/gateway.env`, beside the pipeline's
     compose files and outside the checkout. Both deploy paths read that one
     file: the host script names it, and `scripts/deploy-gateway-fallback.sh` passes it
     to compose (`DEPLOY_ENV_FILE` overrides it). It is no longer
     `~/datatorag-mcp/.env`.
   - `/opt/datatorag-deploy/bin/render-env` is a copy of `scripts/render-env.sh`
     that a person installs on the host, like the host script. It needs no
     checkout. The `env/` folder and the file in it, and nothing else under
     `/opt/datatorag-deploy`, belong to the account that holds the read-only
     SSM profile, mode 0700 and 0600. Everything else there stays root's.
   - There is one env file. A copy left in the old checkout is a second set
     of the same secrets that nothing updates: remove it once the move is
     done.
   - Rendering changes the file, not the running gateway: the new values take
     effect at the next start (a deploy, or a restart).
   - It writes only declared names: those the config schema declares and those
     the compose file reads, listed in the script (`render-env.test.ts` holds
     the list equal to both). Any other parameter under the path is left out
     and named on stderr. A value with a line break refuses the whole render
     and leaves the old file. So a new config key is also a line in the
     script's list, and the host copy is reinstalled after that change.
   - Secrets live in SSM Parameter Store under `/datatorag-mcp/prd/*` (us-west-2). Hand-editing `.env` on the server is retired — edit the parameter (`aws ssm put-parameter ... --overwrite` with the datatorag profile) and re-render.
   - The server reads via the `ssm-read` AWS profile (read-only IAM user `datatorag-mcp-server`).
   - The server runs AWS CLI v2 (installed via the official installer — the apt `awscli` package no longer exists on Ubuntu 24.04).
   - Safe to skip only when no secrets changed since the last render.

3. **Tag the rollback image, then rebuild and restart the gateway**

   The rollback tag names the sha that is RUNNING, which is the one recorded
   in `~/datatorag-mcp/.deployed-sha` on the host. It is never `git rev-parse
   HEAD` on the host: by this step the checkout has already been pulled (and a
   migration step may have pulled it earlier still), so HEAD is the incoming
   sha and a tag taken from it names the rollback after the thing you are
   about to replace it with (SCRUM-230; it happened twice in one night). The
   file is the only fallback-free source; if it does not exist yet, this is
   the first deploy under the rule, so read HEAD once, say so in the report,
   and let this deploy create the file.
   ```bash
   # rollback tag from the RUNNING sha, before anything is rebuilt
   ssh -i <key> ubuntu@<ip> 'cd ~/datatorag-mcp && OLD=$(cut -c1-7 .deployed-sha) && IMG=$(docker ps --filter name=gateway --format "{{.Image}}" | head -1) && docker tag "$IMG" "docker-gateway:rollback-$OLD" && echo "rollback-$OLD"'
   ssh -i <key> ubuntu@<ip> "cd ~/datatorag-mcp/docker && docker compose --env-file /opt/datatorag-deploy/env/gateway.env -f docker-compose.prod.yml up -d --build gateway"
   ```
   - The env file lives at `/opt/datatorag-deploy/env/gateway.env` on the server (step 2b)
   - Must pass `--env-file /opt/datatorag-deploy/env/gateway.env` to docker compose
   - This rebuilds only the gateway container. The compose file defines no
     database service: production data is in Neon. The old host database's
     volume (`docker_postgres-data`) was left on the host as an undo and is
     not managed by compose
   - After the health check in step 4 passes, record the new sha:
     `ssh -i <key> ubuntu@<ip> "cd ~/datatorag-mcp && git rev-parse HEAD > .deployed-sha"`.
     Record it only on a passing health check; a deploy that never came up must
     not become the next deploy's rollback target.
   - Rolling back is `docker tag docker-gateway:rollback-<sha> docker-gateway:latest`
     followed by the same `compose up -d gateway` without `--build`, then the
     health check, then `.deployed-sha` set back to that sha.

4. **Health check**
   ```bash
   curl -s https://datatorag.com/health
   ```
   Wait for `{"status":"ok"}` before proceeding.

5. **Plugins need no step of their own**
   The plugins are part of the gateway image (`/app/plugins/<slug>`, built
   from the same commit) and the image says to load them from there. A plugin
   change is deployed by deploying the gateway. Nothing is pulled, installed
   or compiled in the running container. There is no plugins volume any more,
   so an image from before the plugins moved into the image starts none:
   check that a rollback target is newer than that before using it.

   **Then change the `tools` table by exactly what the plugin change changed,
   never by re-discovery.** The registry does not resync itself on a plugin
   deploy (SCRUM-138) and is never regenerated wholesale: an existing tool
   whose description or schema changed gets one surgical `UPDATE` of its row
   (served count flat); a new tool gets one `INSERT` plus the playground
   classification commit (count moves by one, smoke suite told in advance);
   a removed tool one `DELETE`. Full recipe and the reason in the
   `ops-debugging` skill's "Plugin update + registry change" section. The
   change runs through the `registry` workflow (`registry/README.md`,
   SCRUM-423) once its role and secret exist.

   **Verify the deploy** (as of 2026-07-13, `GET /api/servers` requires auth and returns
   `{"error":"Unauthorized"}` to anonymous requests — don't use it for status checks):
   - Compare the plugin's live tool list against the `tools` table in the production DB
     (Neon, see the db-query skill; there is no database container on the host).
   - Get the live list via Streamable HTTP from inside the gateway container
     (gws-mcp listens on port 40000): POST an `initialize` request to
     `http://localhost:40000/mcp`, capture the `mcp-session-id` response header, then
     POST `tools/list` with that header and extract the tool names.
   - If the sets match and `mcp_servers.status` is `active`, no tools-table update is needed.
     If they differ by more than the rows you just changed, stop and diff them; do not
     re-discover to make them match.

6. **Clean up**
   - Remove temp SSH key files after deploy
   - Never store SSH keys or credentials permanently outside of AWS/SSH config

## Checking Logs

```bash
# Gateway container logs (last N minutes)
ssh -i <key> ubuntu@<ip> "docker logs <gateway-container> --since 30m 2>&1"

# Via compose
ssh -i <key> ubuntu@<ip> \
  "cd ~/datatorag-mcp/docker && docker compose -f docker-compose.prod.yml --env-file /opt/datatorag-deploy/env/gateway.env logs --tail 100 gateway"

# Database queries: production data lives in Neon, queried through the Neon
# MCP (see the db-query skill). Direct clients, over ssh included, are blocked
# by scripts/hooks/db-client-guard.py (SCRUM-339).
```

## Migrations

Schema changes go through the drizzle journal only:
`pnpm --filter @datatorag-mcp/db db:migrate`, from the repo root. The
production connection string lives in SSM and is never written into a
command; a connection-string URL or a `$DATABASE_URL` reference in a command
is blocked by the same hook. So a production migration is run by a human with
the environment already set, and verified through the Neon MCP by reading
`drizzle.__drizzle_migrations`.
Apply a migration before starting the image that needs it: the gateway checks at boot that its build's newest migration has a row there, and if not it logs `[db] migration <tag> is not applied to this database` and exits before listening, so the health wait fails and the deploy rolls back (a check that cannot reach the database only warns).

## Plugin Repos

| Slug | Repo |
|------|------|
| gws-mcp | DataToRag/gws-mcp |

## Troubleshooting

- **A compose command warns about an unset variable**: `--env-file /opt/datatorag-deploy/env/gateway.env` was not passed.
- **Plugin build fails**: Check the `build_error` column in the `mcp_servers` table (`GET /api/servers` used to expose this as `buildError`, but the endpoint now requires auth). Common issues: missing system deps in Dockerfile, missing binaries.
- **Gateway won't start**: Check container logs for errors.
- **GWS MCP tools load but all API calls fail**: Users must separately connect their Google Workspace account via the DataToRAG web UI. The gateway stores per-user Google OAuth tokens in the `service_connections` table and forwards them to the GWS plugin via `X-User-Token` header. If no row exists for the user, or the token is expired and refresh fails, all tool calls return generic "Error occurred during tool execution" with no detail. Check the `service_connections` table for `token_expires_at` and `updated_at` to diagnose.
