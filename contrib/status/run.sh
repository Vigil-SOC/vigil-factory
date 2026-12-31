#!/bin/bash
# The status page's two scheduled jobs, for cron on the GCP host and launchd on
# a Mac: `run.sh report` every 15 minutes says this host is alive and redraws
# the page, `run.sh health` every two hours has an agent read this host's logs.
# Both do nothing until factory.config.json names a status.repo. The engine
# loads .env, mints its own GitHub token, and keeps two of a kind from overlapping.
set -u
# ENGINE is the factory's code and ROOT the deployment it runs: one checkout
# that is both, or the directory an engine is installed in as a package.
ENGINE="$(cd "$(dirname "$0")/../.." && pwd)"
ROOT="${ENGINE%%/node_modules/*}"
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
export DISABLE_AUTOUPDATER=1
# Scheduled Mac and GCP hosts run the claude-code worker (matching tick.sh and
# tick-claude-code.sh); .env or an explicit FACTORY_WORKER still overrides it.
if [[ -z "${FACTORY_WORKER:-}" ]] && ! grep -qE '^[[:space:]]*FACTORY_WORKER[[:space:]]*=' "$ROOT/.env" 2>/dev/null; then
  export FACTORY_WORKER=claude-code
fi
cd "$ROOT" || exit 1
mkdir -p telemetry/status
case "${1:-}" in
  report) set -- report --heartbeat ;;
  health) set -- health ;;
  *) echo "usage: run.sh report|health" >&2; exit 2 ;;
esac
LOG=telemetry/status/status.log
# Ninety-six reports a day: keep the last few weeks.
if [[ -f "$LOG" && "$(wc -c < "$LOG")" -gt 1000000 ]]; then tail -n 2000 "$LOG" > "$LOG.tmp" && mv "$LOG.tmp" "$LOG"; fi
exec node "$ENGINE/bin/factory.mjs" "$@" >> "$LOG" 2>&1
