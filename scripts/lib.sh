#!/usr/bin/env bash
# Shared helpers for the randomify Mac cron jobs. Sourced by each per-job script.
#
# Provides: repo-root resolution, a launchd-safe PATH, per-env config loading,
# and run_job() - a wrapper that adds a single-run lock, healthchecks.io
# heartbeat pings, and a phone (ntfy) + local failure alert around the job body.

# Repo root: scripts/ lives directly under it.
RANDOMIFY_REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# launchd does NOT inherit your interactive shell PATH, so node/pnpm are not found
# unless we add them here. Adjust to wherever your node + pnpm actually live
# (`which node`, `which pnpm`) - see scripts/README.md.
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/share/pnpm:$HOME/Library/pnpm:$PATH"

# nvm-managed node/pnpm: launchd has no nvm, so prepend the highest installed
# node version's bin (survives node upgrades). Without this the cron dies with
# "pnpm: command not found" (exit 127) under launchd's minimal PATH.
if [ -d "$HOME/.nvm/versions/node" ]; then
  _nvm_bin="$(/bin/ls -d "$HOME"/.nvm/versions/node/*/bin 2>/dev/null | sort -V | tail -1)" || true
  [ -n "$_nvm_bin" ] && export PATH="$_nvm_bin:$PATH"
fi

# mise-managed node/pnpm, same idea as nvm above. Only numeric version dirs
# are considered, so the global/latest aliases never win.
if [ -d "$HOME/.local/share/mise/installs/node" ]; then
  _mise_bin="$(/bin/ls -d "$HOME"/.local/share/mise/installs/node/[0-9]*/bin 2>/dev/null | sort -V | tail -1)" || true
  [ -n "$_mise_bin" ] && export PATH="$_mise_bin:$PATH"
fi

# load_env <env> - source data/musicbrainz/<env>.env (gitignored). Expected vars:
#   DATABASE_URL    Neon connection string for this environment's corpus
#   WEIGHTS_DATABASE_URL  job_weights connection string for rebuild-weights (optional; required once migrate hands the weight tables over)
#   CANDIDATE_LIMIT cap on backlog candidates (1000 for dev/staging; unset = full, prod)
#   RESOLVE_LIMIT   recordings to resolve per run (default 1000)
#   HEALTHCHECK_URL healthchecks.io ping URL for the running job (optional)
#   NTFY_TOPIC      ntfy.sh topic for instant phone push on failure (optional, secret)
load_env() {
  local env="$1"
  local file="$RANDOMIFY_REPO/data/musicbrainz/$env.env"
  if [ ! -f "$file" ]; then
    echo "missing env file: $file" >&2
    exit 1
  fi
  set -a
  # shellcheck disable=SC1090
  source "$file"
  set +a
}

# hc <suffix> - ping the healthchecks.io dead-man's-switch. "" = success,
# "/start" = job started, "/fail" = job failed. No-op if HEALTHCHECK_URL unset.
hc() {
  [ -n "${HEALTHCHECK_URL:-}" ] || return 0
  curl -fsS -m 10 --retry 3 "${HEALTHCHECK_URL}${1:-}" -o /dev/null || true
}

# record_run <name> <env> <status> <exit> <started_epoch> - append a durable
# run record (history) and overwrite a per-job status file (last run), so cron
# health is queryable locally even when the off-Mac healthcheck is unset or the
# Mac was off. See scripts/cron-status.sh.
record_run() {
  local name="$1" env="$2" status="$3" code="$4" started="$5"
  local dir="$RANDOMIFY_REPO/data/musicbrainz/logs"
  local ts ended dur
  ts="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  ended="$(date +%s)"
  dur=$((ended - started))
  mkdir -p "$dir"
  printf '{"ts":"%s","job":"%s","env":"%s","status":"%s","exit":%s,"duration_s":%s}\n' \
    "$ts" "$name" "$env" "$status" "$code" "$dur" >>"$dir/runs.jsonl"
  printf '%s %s %s exit=%s %ss\n' "$ts" "$status" "$name-$env" "$code" "$dur" \
    >"$dir/$name-$env.status"
}

# notify <title> <message> - instant phone push via ntfy + a local macOS banner.
notify() {
  local title="$1" message="$2"
  if [ -n "${NTFY_TOPIC:-}" ]; then
    curl -fsS -m 10 -H "Title: $title" -H "Priority: high" -H "Tags: rotating_light" \
      -d "$message" "https://ntfy.sh/${NTFY_TOPIC}" -o /dev/null || true
  fi
  osascript -e "display notification \"$message\" with title \"$title\"" >/dev/null 2>&1 || true
}

# migrate_schema [needs-index] - apply the corpus schema before a job; the jobs
# themselves never run DDL. Call after the pipeline build, with DATABASE_URL
# loaded. Exit 3 means the schema is applied and only the cover-thumb index
# failed, which only a caller passing needs-index treats as fatal. Exit 4
# means the schema is applied and only the job roles failed, which never gates
# a job.
migrate_schema() {
  local code=0
  DATABASE_URL="$DATABASE_URL" pnpm --dir "$RANDOMIFY_REPO/pipeline" run migrate || code=$?
  if [ "$code" -eq 3 ] && [ "${1:-}" != needs-index ]; then
    echo "warning: cover-thumb index build failed; continuing" >&2
    return 0
  fi
  if [ "$code" -eq 4 ]; then
    echo "warning: job roles were not applied; continuing" >&2
    return 0
  fi
  return "$code"
}

# Lock dir for the running job; released (with any job_cleanup) on exit.
_LOCKDIR=""

# Release the lock and run a job-defined `job_cleanup` if present. Bound to EXIT.
_cleanup_job() {
  if declare -F job_cleanup >/dev/null; then job_cleanup || true; fi
  [ -n "$_LOCKDIR" ] && rm -rf "$_LOCKDIR" 2>/dev/null
  return 0
}

# acquire_lock <dir> - atomic mkdir lock (portable; macOS has no flock). Reclaims
# a stale lock left by a crashed run whose PID is no longer alive.
acquire_lock() {
  local dir="$1"
  if mkdir "$dir" 2>/dev/null; then
    echo $$ >"$dir/pid"
    return 0
  fi
  local pid
  pid="$(cat "$dir/pid" 2>/dev/null || true)"
  if [ -n "$pid" ] && ! kill -0 "$pid" 2>/dev/null; then
    rm -rf "$dir"
    if mkdir "$dir" 2>/dev/null; then
      echo $$ >"$dir/pid"
      return 0
    fi
  fi
  return 1
}

# run_job <env> <name> <fn> - run job function <fn> under a single-run lock (so a
# job never overlaps itself), bracketed by heartbeat pings, with a phone + local
# alert on failure. A job may define a `job_cleanup` function (e.g. refresh's
# scratch removal); it runs on exit alongside releasing the lock.
run_job() {
  local env="$1" name="$2" fn="$3"
  _LOCKDIR="$RANDOMIFY_REPO/data/musicbrainz/.$name-$env.lock"
  if ! acquire_lock "$_LOCKDIR"; then
    echo "[$name/$env] already running, skipping" >&2
    _LOCKDIR=""
    exit 0
  fi
  trap _cleanup_job EXIT
  # Use a per-job healthcheck if set (HEALTHCHECK_URL_REFRESH / _RESOLVE /
  # _WEIGHTS) so each cadence gets its own check; else fall back to the shared
  # HEALTHCHECK_URL (fine when an env runs a single job, e.g. dev load-small).
  local jobvar="HEALTHCHECK_URL_$(echo "$name" | tr '[:lower:]' '[:upper:]')"
  HEALTHCHECK_URL="${!jobvar:-${HEALTHCHECK_URL:-}}"
  local started
  started="$(date +%s)"
  hc /start
  # Run the job body in a subshell with its own `set -e` so an intermediate
  # failure (download, build, extract) aborts the job. Calling "$fn" directly as
  # an `if` condition would suppress `set -e` for the whole body.
  if (
    set -e
    "$fn"
  ); then
    record_run "$name" "$env" ok 0 "$started"
    hc
  else
    local code=$?
    record_run "$name" "$env" fail "$code" "$started"
    hc /fail
    notify "randomify: $name failed ($env)" "exit $code - check the cron log in data/musicbrainz/logs"
    exit "$code"
  fi
}
