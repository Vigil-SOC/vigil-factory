#!/bin/bash
# Make this Ubuntu 24.04 VM a factory host: Docker, Node 24, gh, Claude Code,
<<<<<<< HEAD
# the factory checkout, and cron entries for contrib/gcp/tick.sh, babysit.sh,
# and prune.sh. Runs as the login user (with sudo), from provision.sh; safe to
# re-run.
=======
# the factory checkout, and cron entries for contrib/gcp/tick.sh, babysit.sh and
# contrib/status/run.sh. Runs as the
# login user (with sudo), from provision.sh; safe to re-run.
>>>>>>> bfdf373 (feat(status): centralized GitHub issue status page, agentic health pass, and urgent Slack alerts)
# FACTORY_REPO=<owner/name> is the factory repo this host runs (provision.sh
# passes its own checkout's); the checkout is ~/<repo name>, so a second
# factory on the same host gets a directory and cron entries of its own.
# Expects ~/<repo name>/.env with GH_TOKEN (push-env.sh puts it there).
# FACTORY_BRANCH=<branch> checks out a branch other than main (see below).
# FACTORY_BABYSIT=0 installs the tick alone, without the babysitter.
set -euo pipefail
CLAUDE_VERSION="${FACTORY_CLAUDE_VERSION:-2.1.318}"
REPO="${FACTORY_REPO:-Vigil-SOC/vigil-factory}"
DIR="$HOME/${REPO##*/}"
export DEBIAN_FRONTEND=noninteractive
say() { echo "== setup: $*"; }

say "base packages"
sudo apt-get update -qq
# zsh: contrib/update.sh and the babysitter scripts are zsh.
sudo apt-get install -y -qq git zsh curl ca-certificates gnupg jq util-linux build-essential >/dev/null

if ! command -v docker >/dev/null; then
  say "Docker Engine"
  sudo install -m 0755 -d /etc/apt/keyrings
  sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  sudo chmod a+r /etc/apt/keyrings/docker.asc
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" \
    | sudo tee /etc/apt/sources.list.d/docker.list >/dev/null
  sudo apt-get update -qq
  sudo apt-get install -y -qq docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin >/dev/null
fi
sudo systemctl enable --now docker >/dev/null
# Takes effect at the next login; cron jobs get it, and tick.sh falls back to
# `sg docker` when run from a session that predates it.
sudo usermod -aG docker "$USER"

if ! node -v 2>/dev/null | grep -q '^v24\.'; then
  say "Node 24 (NodeSource)"
  curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash - >/dev/null
  sudo apt-get install -y -qq nodejs >/dev/null
fi

if ! command -v gh >/dev/null; then
  say "gh"
  sudo install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg | sudo tee /etc/apt/keyrings/githubcli-archive-keyring.gpg >/dev/null
  sudo chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
    | sudo tee /etc/apt/sources.list.d/github-cli.list >/dev/null
  sudo apt-get update -qq
  sudo apt-get install -y -qq gh >/dev/null
fi

# Claude Code in ~/.local, as on the Mac (FACTORY_CLAUDE_BIN=~/.local/bin/claude),
# pinned so the host and the review containers built from it run one version.
export PATH="$HOME/.local/bin:$PATH"
if [[ "$(claude --version 2>/dev/null | awk '{print $1}')" != "$CLAUDE_VERSION" ]]; then
  say "Claude Code $CLAUDE_VERSION"
  npm install -g --silent --prefix "$HOME/.local" "@anthropic-ai/claude-code@$CLAUDE_VERSION" \
    || { say "Claude Code $CLAUDE_VERSION failed to install; installing latest"; npm install -g --silent --prefix "$HOME/.local" @anthropic-ai/claude-code; }
fi
grep -q 'HOME/.local/bin' "$HOME/.profile" 2>/dev/null || echo 'export PATH="$HOME/.local/bin:$PATH"' >> "$HOME/.profile"

# The token for the clone, the fetches and the agents' pushes: GH_TOKEN in
# .env, or a freshly minted GitHub App installation token when FACTORY_GH_APP_ID
# is set and the engine is already installed. Nothing falls back to another login.
token="$(grep -E '^[[:space:]]*GH_TOKEN[[:space:]]*=' "$DIR/.env" 2>/dev/null | tail -1 | cut -d= -f2- | tr -d "\"' ")" || true
if [[ -z "$token" ]] && grep -qE '^[[:space:]]*FACTORY_GH_APP_ID[[:space:]]*=[[:space:]]*[^[:space:]]' "$DIR/.env" 2>/dev/null; then
  for bin in "$DIR/bin/factory.mjs" "$DIR"/node_modules/*/bin/factory.mjs "$DIR"/node_modules/@*/*/bin/factory.mjs; do
    if [[ -f "$bin" ]]; then
      token="$(cd "$DIR" && node "$bin" token 2>/dev/null)" && break
    fi
  done
fi

# Every two hours at :47, off the Actions schedule (17 */2). The tick's own
# lock makes one still running when the next is due skip; without GH_TOKEN it
# stops at once, so the entry can wait for the token.
# The engine's scripts: in the checkout itself, or in the engine the checkout
# installs as a package (node_modules/<name>/ or node_modules/@<scope>/<name>/).
engine_scripts() {
  local tick
  for tick in "$DIR"/contrib/gcp/tick.sh "$DIR"/node_modules/*/contrib/gcp/tick.sh "$DIR"/node_modules/@*/*/contrib/gcp/tick.sh; do
    [[ -x "$tick" ]] && { dirname "$tick"; return 0; }
  done
  return 1
}

install_cron() {
  local gcp
  gcp="$(engine_scripts)" || return 0
  say "cron"
  mkdir -p "$DIR/telemetry"
  local tick="47 */2 * * * $gcp/tick.sh >> $DIR/telemetry/cron.stdout.log 2>&1"
  # The babysitter every 90 minutes (cron has no 90-minute step: on the hour
  # every third hour, and at :30 of the hours between), merging what the
  # factory built and starting a tick if none runs. See contrib/gcp/babysit.sh.
  local sit1="0 */3 * * * $gcp/babysit.sh >> $DIR/telemetry/cron.stdout.log 2>&1"
  local sit2="30 1-23/3 * * * $gcp/babysit.sh >> $DIR/telemetry/cron.stdout.log 2>&1"
  # Hourly disk prune at :12 (off the tick and babysitter minutes) so Docker
  # images, anonymous volumes, build cache, finished workspaces, and /tmp
  # scratch never fill the 200 GB root disk. A host-wide lock keeps multiple
  # factories on the same VM from overlapping.
  local prune="12 * * * * $gcp/prune.sh >> $DIR/telemetry/cron.stdout.log 2>&1"
  # The status page: a report every 15 minutes and a health pass every two
  # hours. Both do nothing until factory.config.json names a status.repo, so
  # turning the page on needs no change here. See contrib/status/run.sh.
  local status="${gcp%/gcp}/status/run.sh"
  local beat="*/15 * * * * $status report >> $DIR/telemetry/cron.stdout.log 2>&1"
  local health="20 */2 * * * $status health >> $DIR/telemetry/cron.stdout.log 2>&1"
  # Only this checkout's entries are replaced: another factory's stay. Every
  # entry of this one logs to its own telemetry directory, wherever its
  # scripts are.
  { crontab -l 2>/dev/null | grep -vF ">> $DIR/telemetry/cron.stdout.log" || true; echo "$tick"; echo "$prune"; echo "$beat"; echo "$health"
    if [[ "${FACTORY_BABYSIT:-1}" != 0 ]]; then echo "$sit1"; echo "$sit2"; fi; } | crontab -
}

if [[ -z "$token" ]]; then
  install_cron
  say "versions: node $(node -v), $(claude --version), $(gh --version | head -1), $(docker --version)"
  echo "== setup: waiting for GH_TOKEN: append GH_TOKEN=<token> to $DIR/.env (see contrib/gcp/README.md), then re-run setup. Skipped: the checkout, npm install." >&2
  exit 3
fi
export GH_TOKEN="$token"

# The checkout. .env is already in $DIR, so it is initialised in place rather
# than cloned. git reads GH_TOKEN at fetch time through this helper (the same
# one the worker gives its clones), so the token is never written into git.
helper='!f() { echo username=x-access-token; echo "password=$GH_TOKEN"; }; f'
if [[ ! -d "$DIR/.git" ]]; then
  say "checkout of $REPO"
  git -C "$DIR" init -q -b main
  git -C "$DIR" remote add origin "https://github.com/$REPO"
fi
git -C "$DIR" config credential.helper "$helper"
git -C "$DIR" fetch -q origin
git -C "$DIR" remote set-head origin -a >/dev/null
# main, which update.sh then keeps on its newest green commit. FACTORY_BRANCH
# puts the host on another branch, e.g. to try a change to these scripts;
# update.sh leaves such a checkout alone, so re-run without it to go back.
branch="${FACTORY_BRANCH:-main}"
if [[ "$(git -C "$DIR" symbolic-ref -q --short HEAD)" != "$branch" ]] || ! git -C "$DIR" rev-parse -q --verify HEAD >/dev/null; then
  say "checking out $branch"
  if git -C "$DIR" rev-parse -q --verify "refs/heads/$branch" >/dev/null; then
    git -C "$DIR" checkout -q "$branch"
  else
    git -C "$DIR" checkout -q -f -b "$branch" --track "origin/$branch"
  fi
fi
# A checkout with a lockfile is installed exactly as locked; a deployment that
# tracks its engine keeps none, and gets the newest its package.json asks for.
if [[ -f "$DIR/package-lock.json" ]]; then install=ci; else install=install; fi
say "npm $install"
(cd "$DIR" && npm "$install" --silent)
install_cron

say "versions: node $(node -v), $(claude --version), $(gh --version | head -1), $(docker --version)"
say "ok"
