#!/bin/bash
# Prune leaked Docker images, anonymous volumes, build cache, finished
# workspaces, and stale /tmp scratch on a GCP factory host so its 200 GB root
# disk does not fill up (ENOSPC). Installed by contrib/gcp/setup.sh to run
# hourly under cron; also safe to invoke by hand or from the babysitter.
#
# Modes:
#   normal   (default, root disk < 85%):
#            Docker images >72h, build cache >48h, workspaces >24h, /tmp >24h
#   pressure (`--pressure`, `FACTORY_PRUNE_PRESSURE=1`, or root disk >= 85%):
#            Docker images >24h, build cache >6h, workspaces >6h, /tmp >6h,
#            plus uv / pip / npm caches
#
# Safety guards:
#   - Host-wide flock (/tmp/factory-prune.lock) so multiple factory checkouts on
#     one VM never overlap prune passes.
#   - Never removes running containers or images/volumes in use.
#   - Never runs `docker volume prune -a` (only anonymous unused volumes are
#     pruned; named volumes are preserved).
#   - Never deletes a workspace referenced by a live session record
#     (telemetry/machine/sessions/*.json whose tickPid is alive), by
#     telemetry/current-runs.json, or by any running process (cwd, open fd, or
#     cmdline in /proc). Workspace age is measured by its newest nested entry
#     mtime rather than the top-level directory mtime.
#   - Preserves long-lived /tmp sockets and system dirs (tmux-*, ssh-*,
#     systemd-*, X11/Wayland sockets, factory-* locks/env/setup files).
{
set -uo pipefail

ENGINE="$(cd "$(dirname "$0")/../.." && pwd)"
ROOT="${ENGINE%%/node_modules/*}"
export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:${PATH:-}"
cd "$ROOT" || exit 1
mkdir -p telemetry

# A shell from before setup added this user to the docker group lacks it; a
# cron job, a fresh login, or this re-exec has it.
if command -v docker >/dev/null 2>&1 && ! docker info >/dev/null 2>&1 && [[ -z "${FACTORY_SG:-}" ]]; then
  exec sg docker -c "FACTORY_SG=1 $(printf '%q' "$0") $(printf '%q ' "$@")"
fi

LOCK_FILE="${FACTORY_PRUNE_LOCK:-/tmp/factory-prune.lock}"
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  echo "[$(date -u +%FT%TZ)] prune already running on this host; skipping" >> telemetry/prune.log
  exit 0
fi

LOG="telemetry/prune.log"
ALERT_STATE="telemetry/.prune-alert.last"
ALERT_COOLDOWN_SEC="${FACTORY_PRUNE_ALERT_COOLDOWN_SEC:-21600}" # 6 hours
PRESSURE_PCT="${FACTORY_PRUNE_PRESSURE_PCT:-85}"
HIGH_BEFORE_PCT="${FACTORY_PRUNE_WARN_PCT:-80}"
CRITICAL_AFTER_PCT="${FACTORY_PRUNE_ALERT_PCT:-90}"
MOUNT="${FACTORY_PRUNE_MOUNT:-/}"

disk_pct() {
  df -P "$MOUNT" 2>/dev/null | awk 'NR==2 {gsub(/%/, "", $5); print $5+0}'
}

disk_avail_kb() {
  df -Pk "$MOUNT" 2>/dev/null | awk 'NR==2 {print $4+0}'
}

disk_summary() {
  df -h "$MOUNT" 2>/dev/null | awk 'NR==2 {printf "%s used of %s (%s, %s free)", $3, $2, $5, $4}'
}

pid_alive() {
  local pid="${1:-}"
  [[ "$pid" =~ ^[0-9]+$ ]] && (( pid > 0 )) && kill -0 "$pid" 2>/dev/null
}

before_pct="$(disk_pct)"
before_avail_kb="$(disk_avail_kb)"
before_human="$(disk_summary)"

mode="normal"
if [[ "${1:-}" == "--pressure" ]] || [[ "${FACTORY_PRUNE_PRESSURE:-0}" == "1" ]] || (( before_pct >= PRESSURE_PCT )); then
  mode="pressure"
fi

if [[ "$mode" == "pressure" ]]; then
  img_until="24h"
  cache_until="6h"
  ws_mmin=360   # 6h
  tmp_mmin=360  # 6h
else
  img_until="72h"
  cache_until="48h"
  ws_mmin=1440  # 24h
  tmp_mmin=1440 # 24h
fi

# ── 1. Docker cleanup ──────────────────────────────────────────────────────
if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  # Stopped containers older than the cache window (running containers are untouched).
  docker container prune -f --filter "until=$cache_until" >/dev/null 2>&1 || true
  # Unused images (both dangling and tagged) older than img_until. Images used by
  # any existing container are never removed by docker image prune.
  docker image prune -a -f --filter "until=$img_until" >/dev/null 2>&1 || true
  # Unused anonymous volumes only — NEVER pass -a/--all so named volumes stay intact.
  docker volume prune -f >/dev/null 2>&1 || true
  # Unused buildx/BuildKit cache entries older than cache_until.
  docker builder prune -a -f --filter "until=$cache_until" >/dev/null 2>&1 || true
  # Unused networks older than cache_until.
  docker network prune -f --filter "until=$cache_until" >/dev/null 2>&1 || true
fi

# ── 2. Workspace cleanup across factory checkouts on this host ─────────────
# Collect every workspace path or ID that must not be touched.
declare -A protected_ws=()

protect_token() {
  local tok="${1:-}"
  [[ -n "$tok" ]] && protected_ws["$tok"]=1
}

# Candidate factory checkouts: $ROOT plus any sibling checkouts in $HOME.
checkouts=("$ROOT")
for d in "$HOME"/*; do
  [[ -d "$d/telemetry" && "$d" != "$ROOT" ]] && checkouts+=("$d")
done

for co in "${checkouts[@]}"; do
  # Live session records: telemetry/machine/sessions/*.json whose tickPid is alive.
  for sfile in "$co"/telemetry/machine/sessions/*.json; do
    [[ -f "$sfile" ]] || continue
    if command -v jq >/dev/null 2>&1; then
      tpid="$(jq -r '.tickPid // empty' "$sfile" 2>/dev/null || true)"
      sid="$(jq -r '.id // empty' "$sfile" 2>/dev/null || true)"
      sws="$(jq -r '.workspace // empty' "$sfile" 2>/dev/null || true)"
    else
      tpid="$(grep -oE '"tickPid"[[:space:]]*:[[:space:]]*[0-9]+' "$sfile" 2>/dev/null | grep -oE '[0-9]+' | head -1 || true)"
      sid="$(basename "$sfile" .json)"
      sws=""
    fi
    if pid_alive "$tpid"; then
      protect_token "$sid"
      protect_token "$sws"
      [[ -n "$sws" ]] && protect_token "$(basename "$sws")"
    fi
  done

  # Active pipeline records in telemetry/current-runs.json.
  rfile="$co/telemetry/current-runs.json"
  if [[ -f "$rfile" ]]; then
    if command -v jq >/dev/null 2>&1; then
      while IFS= read -r tok; do
        protect_token "$tok"
      done < <(jq -r '.[] | (.agentId // empty), (.runId // empty), (.taskId // empty)' "$rfile" 2>/dev/null || true)
    else
      while IFS= read -r tok; do
        protect_token "$tok"
      done < <(grep -oE '"(agentId|runId|taskId)"[[:space:]]*:[[:space:]]*"[^"]+"' "$rfile" 2>/dev/null | cut -d'"' -f4 || true)
    fi
  fi

  # Live slot holder if present.
  hfile="$co/telemetry/machine/slot/holder.json"
  if [[ -f "$hfile" ]] && command -v jq >/dev/null 2>&1; then
    htpid="$(jq -r '.tickPid // empty' "$hfile" 2>/dev/null || true)"
    hsid="$(jq -r '.session // empty' "$hfile" 2>/dev/null || true)"
    pid_alive "$htpid" && protect_token "$hsid"
  fi
done

# Scan /proc for any workspace path referenced by a running process's cwd,
# open file descriptors, or command line.
if [[ -d /proc ]]; then
  while IFS= read -r target; do
    if [[ "$target" =~ /telemetry/workspaces/([^/[:space:]]+) ]]; then
      protect_token "${BASH_REMATCH[1]}"
    fi
  done < <(
    find /proc -maxdepth 2 -name cwd -exec readlink {} + 2>/dev/null || true
    find /proc -maxdepth 3 -path '/proc/[0-9]*/fd/*' -exec readlink {} + 2>/dev/null || true
    cat /proc/[0-9]*/cmdline 2>/dev/null | tr '\0' '\n' | grep -F '/telemetry/workspaces/' || true
  )
fi

ws_removed=0
for co in "${checkouts[@]}"; do
  ws_root="$co/telemetry/workspaces"
  [[ -d "$ws_root" ]] || continue
  for ws in "$ws_root"/*; do
    [[ -d "$ws" ]] || continue
    ws_name="$(basename "$ws")"
    if [[ -n "${protected_ws[$ws]:-}" || -n "${protected_ws[$ws_name]:-}" ]]; then
      continue
    fi
    # Check if any file or directory inside the workspace was modified within ws_mmin.
    recent="$(find "$ws" -mmin "-$ws_mmin" -print -quit 2>/dev/null || true)"
    if [[ -z "$recent" ]]; then
      rm -rf "$ws" 2>/dev/null && ws_removed=$((ws_removed + 1)) || true
    fi
  done
done

# ── 3. /tmp scratch cleanup ────────────────────────────────────────────────
# Remove stale agent scratch in /tmp while preserving system sockets, tmux/ssh
# sessions, and active factory lock/setup files.
TMP_ROOT="${FACTORY_PRUNE_TMP:-/tmp}"
tmp_removed=0
if [[ -d "$TMP_ROOT" ]]; then
  for entry in "$TMP_ROOT"/*; do
    [[ -e "$entry" || -L "$entry" ]] || continue
    b="$(basename "$entry")"
    case "$b" in
      tmux-*|ssh-*|systemd-*|snap-private-tmp|cursor|factory-prune.lock|factory-setup.sh|factory.env|.X*|.ICE*|.font*|.Test*)
        continue ;;
    esac
    # Only touch entries owned by the current user.
    [[ -O "$entry" ]] || continue
    # Skip anything with a socket inside or modified within tmp_mmin.
    if [[ -d "$entry" ]]; then
      has_sock="$(find "$entry" -type s -print -quit 2>/dev/null || true)"
      [[ -n "$has_sock" ]] && continue
      recent="$(find "$entry" -mmin "-$tmp_mmin" -print -quit 2>/dev/null || true)"
      [[ -n "$recent" ]] && continue
      rm -rf "$entry" 2>/dev/null && tmp_removed=$((tmp_removed + 1)) || true
    elif [[ -f "$entry" ]]; then
      recent="$(find "$entry" -mmin "-$tmp_mmin" -print -quit 2>/dev/null || true)"
      [[ -n "$recent" ]] && continue
      rm -f "$entry" 2>/dev/null && tmp_removed=$((tmp_removed + 1)) || true
    fi
  done
fi

# ── 4. Pressure-mode cache purge ───────────────────────────────────────────
if [[ "$mode" == "pressure" ]]; then
  command -v uv >/dev/null 2>&1 && uv cache clean >/dev/null 2>&1 || rm -rf "$HOME/.cache/uv" 2>/dev/null || true
  command -v pip >/dev/null 2>&1 && pip cache purge >/dev/null 2>&1 || rm -rf "$HOME/.cache/pip" 2>/dev/null || true
  command -v npm >/dev/null 2>&1 && npm cache clean --force >/dev/null 2>&1 || rm -rf "$HOME/.npm/_cacache" 2>/dev/null || true
fi

# ── 5. Log summary & rate-limited alert under sustained pressure ───────────
after_pct="$(disk_pct)"
after_avail_kb="$(disk_avail_kb)"
after_human="$(disk_summary)"
reclaimed_kb=$(( after_avail_kb - before_avail_kb ))
(( reclaimed_kb < 0 )) && reclaimed_kb=0
reclaimed_mb=$(( reclaimed_kb / 1024 ))

echo "[$(date -u +%FT%TZ)] prune ($mode): before=[$before_human] after=[$after_human] reclaimed=${reclaimed_mb}MB workspaces_removed=$ws_removed tmp_removed=$tmp_removed" >> "$LOG"

# Alert if disk remains critical (>= 90%) after pruning, or started >= 80% before.
# Rate-limited to once per ALERT_COOLDOWN_SEC.
if (( after_pct >= CRITICAL_AFTER_PCT )) || (( before_pct >= HIGH_BEFORE_PCT )); then
  now_epoch="$(date -u +%s)"
  last_epoch=0
  [[ -f "$ALERT_STATE" ]] && last_epoch="$(cat "$ALERT_STATE" 2>/dev/null || echo 0)"
  [[ "$last_epoch" =~ ^[0-9]+$ ]] || last_epoch=0
  if (( now_epoch - last_epoch >= ALERT_COOLDOWN_SEC )); then
    echo "$now_epoch" > "$ALERT_STATE"
    "$ENGINE/contrib/babysit/alert.sh" "disk pressure on $(hostname)" \
      "Root disk ($MOUNT) is at ${after_pct}% after a $mode prune (was ${before_pct}%, reclaimed ${reclaimed_mb} MB; $after_human). Check large directories on $(hostname) and see $ROOT/$LOG."
  fi
fi

exit 0
}
