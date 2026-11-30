#!/bin/zsh
# One full factory tick on the Claude Code worker, for launchd (see
# contrib/com.deeptempo.factory.claude-code.plist). launchd gives a near-empty
# PATH, so this sets it; the lock keeps a slow tick from overlapping the next,
# and from updating the checkout under a tick still running.
set -u
# ENGINE is the factory's code and ROOT the deployment it runs: one checkout
# that is both, or the directory an engine is installed in as a package.
ENGINE="${0:A:h:h}"
ROOT="${ENGINE%%/node_modules/*}"
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
export FACTORY_WORKER=claude-code
export FACTORY_CLAUDE_BIN="$HOME/.local/bin/claude"
cd "$ROOT" || exit 1
# FACTORY_MODEL, FACTORY_MAX_JOBS and FACTORY_MAX_SESSIONS in .env change the
# three below without touching this file; the factory loads the rest of .env
# itself, and what is already in the environment wins.
for key in FACTORY_MODEL FACTORY_MAX_JOBS FACTORY_MAX_SESSIONS; do
  value="$(grep -E "^[[:space:]]*${key}[[:space:]]*=" .env 2>/dev/null | tail -1 | cut -d= -f2- | tr -d "\"' ")"
  [[ -n "$value" && -z "${(P)key:-}" ]] && export "$key=$value"
done
# worker.model is Grok (a Cursor model); Claude Code runs the Opus alternative.
export FACTORY_MODEL="${FACTORY_MODEL:-opus}"
# The subscription, not the Cursor budget, pays for these: run twice the jobs.
export FACTORY_MAX_JOBS="${FACTORY_MAX_JOBS:-6}"
# This Mac is the factory's; a plain local run gets one session, this one four.
export FACTORY_MAX_SESSIONS="${FACTORY_MAX_SESSIONS:-4}"

LOCK="$ROOT/telemetry/.tick.lock"
if ! mkdir "$LOCK" 2>/dev/null; then
  if kill -0 "$(cat "$LOCK/pid" 2>/dev/null)" 2>/dev/null; then
    echo "[$(date -u +%FT%TZ)] tick already running (pid $(cat "$LOCK/pid")); skipping" >> telemetry/launchd.log
    exit 0
  fi
  rm -rf "$LOCK"; mkdir "$LOCK" || exit 1
fi
echo $$ > "$LOCK/pid"
trap 'rm -rf "$LOCK"' EXIT

# If GitHub App auth is configured in .env, mint a short-lived GH_TOKEN so
# update.sh can reach the repo; the factory refreshes tokens itself during the tick.
if grep -qE '^[[:space:]]*FACTORY_GH_APP_ID[[:space:]]*=[[:space:]]*[^[:space:]]' "$ROOT/.env" 2>/dev/null; then
  if app_tok="$(node "$ENGINE/bin/factory.mjs" token 2>/dev/null)"; then
    export GH_TOKEN="$app_tok"
  fi
fi

"$ENGINE/contrib/update.sh"

LOG="telemetry/tick-claude-$(date -u +%Y%m%dT%H%M).log"
echo "[$(date -u +%FT%TZ)] tick start → $LOG" >> telemetry/launchd.log
node "$ENGINE/bin/factory.mjs" run >> "$LOG" 2>&1
rc=$?
echo "[$(date -u +%FT%TZ)] tick end rc=$rc → $LOG" >> telemetry/launchd.log
exit $rc
