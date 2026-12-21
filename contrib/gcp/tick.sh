#!/bin/bash
# One full factory tick on the Claude Code worker, for cron on the GCP host
# (contrib/gcp/setup.sh installs the entry). The Linux sibling of
# contrib/tick-claude-code.sh: the same worker selection, a PATH for cron's
# near-empty one, a lock so a slow tick does not overlap the next (or have the
# checkout updated under it), and .env exported for update.sh's gh and git.
# The body is one block, so bash has read all of it before update.sh can
# replace this file.
{
set -u
# ENGINE is the factory's code and ROOT the deployment it runs: one checkout
# that is both, or the directory an engine is installed in as a package.
ENGINE="$(cd "$(dirname "$0")/../.." && pwd)"
ROOT="${ENGINE%%/node_modules/*}"
export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin"
cd "$ROOT" || exit 1
mkdir -p telemetry

# A shell from before setup added this user to the docker group lacks it; a
# cron job, a fresh login, or this re-exec has it.
if ! docker info >/dev/null 2>&1 && [[ -z "${FACTORY_SG:-}" ]]; then
  exec sg docker -c "FACTORY_SG=1 $(printf '%q' "$0")"
fi

exec 9>telemetry/.tick-gcp.lock
if ! flock -n 9; then
  echo "[$(date -u +%FT%TZ)] tick already running (pid $(cat telemetry/.tick-gcp.pid 2>/dev/null)); skipping" >> telemetry/launchd.log
  exit 0
fi
echo $$ > telemetry/.tick-gcp.pid

# The factory loads .env itself, but update.sh runs gh and git first. Same
# parsing as loadDotEnv: KEY=value, no expansion, real env wins.
while IFS= read -r line; do
  [[ "$line" =~ ^[[:space:]]*([A-Za-z_][A-Za-z0-9_]*)[[:space:]]*=(.*)$ ]] || continue
  key="${BASH_REMATCH[1]}"; value="${BASH_REMATCH[2]}"
  value="${value#[\"\']}"; value="${value%[\"\']}"
  [[ -n "${!key+x}" ]] || export "$key=$value"
done < <(cat .env 2>/dev/null)

# The VM's own GitHub credentials: either a GitHub App (FACTORY_GH_APP_ID +
# private key, minted into a short-lived GH_TOKEN for update.sh; the factory
# itself refreshes tokens over long ticks) or a scoped GH_TOKEN in .env.
if [[ -n "${FACTORY_GH_APP_ID:-}" ]]; then
  GH_TOKEN="$(node "$ENGINE/bin/factory.mjs" token)" || {
    echo "[$(date -u +%FT%TZ)] tick not started: failed to mint GitHub App installation token" | tee -a telemetry/launchd.log >&2
    exit 3
  }
  export GH_TOKEN
elif [[ -z "${GH_TOKEN:-}" ]]; then
  echo "[$(date -u +%FT%TZ)] tick not started: set GH_TOKEN or FACTORY_GH_APP_ID in $ROOT/.env (see contrib/gcp/README.md)" | tee -a telemetry/launchd.log >&2
  exit 3
fi

# claude-code unless .env names another local worker (FACTORY_WORKER=muse-code).
export FACTORY_WORKER="${FACTORY_WORKER:-claude-code}"
# worker.model is Grok (a Cursor model); each local worker runs its own
# alternative from worker.models. FACTORY_MODEL, FACTORY_MAX_JOBS and
# FACTORY_MAX_SESSIONS in .env change these without touching this file.
case "$FACTORY_WORKER" in
  muse-code)
    export FACTORY_MODEL="${FACTORY_MODEL:-muse}"
    # setup.sh installs it here; META_API_KEY in .env is its auth.
    export FACTORY_MUSE_BIN="${FACTORY_MUSE_BIN:-$HOME/.local/bin/muse}" ;;
  *)
    export FACTORY_MODEL="${FACTORY_MODEL:-opus}" ;;
esac
# The subscription, not the Cursor budget, pays for these: run twice the jobs.
export FACTORY_MAX_JOBS="${FACTORY_MAX_JOBS:-6}"
# Claude Code sessions at once. The host is sized for it (e2-standard-16, 64 GB).
export FACTORY_MAX_SESSIONS="${FACTORY_MAX_SESSIONS:-4}"
export FACTORY_CLAUDE_BIN="$HOME/.local/bin/claude"
# setup.sh pins Claude Code; the host and its review containers stay on it.
export DISABLE_AUTOUPDATER=1

"$ENGINE/contrib/update.sh"

LOG="telemetry/tick-gcp-$(date -u +%Y%m%dT%H%M).log"
echo "[$(date -u +%FT%TZ)] tick start (gcp $(hostname)) → $LOG" >> telemetry/launchd.log
node "$ENGINE/bin/factory.mjs" run >> "$LOG" 2>&1
rc=$?
echo "[$(date -u +%FT%TZ)] tick end rc=$rc → $LOG" >> telemetry/launchd.log
exit $rc
}
