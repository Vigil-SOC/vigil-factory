# A GCP host for the claude-code worker

A VM in `prod-loglm` (us-west1-a) that runs a factory tick every two hours on the
`claude-code` worker, the same tick the Mac's launchd job runs
(`contrib/tick-claude-code.sh`), so scale-out work does not wait on a laptop being
awake. Ticks are idempotent and claim their work, so this host, the Mac and the
Actions backstop can all run at once.

What it is: an e2-standard-16 (16 vCPU, 64 GB, enough for four Claude Code sessions and their review containers at once), 200 GB pd-balanced disk, Ubuntu 24.04
LTS, network tag `factory`, OS Login on, **no service account** (the agents run with
`--dangerously-skip-permissions` and nothing here needs Google Cloud APIs). It has an
ephemeral external IP for egress only; the project firewall admits nothing inbound but
SSH from IAP. On it: Docker Engine (the review, deps and security runs use a
privileged container each), Node 24, `gh`, Claude Code pinned to the Mac's version in
`~/.local/bin/claude`, the checkout in `~/vigil-factory`, and a cron entry
(`47 */2 * * *`, off the Actions schedule `17 */2`) running `contrib/gcp/tick.sh`.

Cost: about $390/month on demand for the VM in us-west1 (e2-standard-16, ~$0.536/h
× 730 h), plus ~$20/month for the 200 GB pd-balanced disk and a few dollars for the
external IP: roughly **$415/month**. An e2-standard-8 (`FACTORY_MACHINE_TYPE=e2-standard-8`
at creation, `FACTORY_MAX_SESSIONS=2` in `.env`) is about half that. Stopping the VM
stops the compute charge; the disk is still billed.

## One host per person

Each person who runs the factory gets a host of their own, provisioned from their
own laptop so it carries their own `.env`: their Claude Code token (`claude setup-token`)
and their own `GH_TOKEN`. Never share a host, and never put someone else's Claude token
on one:

- The guard that keeps two agents from starting Vigil's stack at once (the live slot in
  `telemetry/machine/`) is per checkout. Two checkouts on one Docker daemon get past it,
  and the stack's fixed container names and ports collide: a live test fails, or one
  agent removes the other's containers.
- The Claude Code login is per host. A second person's agents on your host spend your
  subscription.
- Hosts need nothing from each other. Ticks coordinate through GitHub (claims on
  issues, `factory:reviewing` on PRs, stale-claim timeouts), the same way the Mac, the
  Actions backstop and `factory-host-1` already run at once. Babysitters likewise:
  merging a PR another host already merged is a no-op.

To get yours:

```bash
# from your own vigil-factory checkout, with your .env beside it
FACTORY_MACHINE_TYPE=e2-standard-8 contrib/gcp/provision.sh factory-host-<you>
```

Then append your `GH_TOKEN` on the VM (next section) and run the same command again.
The project roles in "Getting on it" cover any instance, so no further access is needed.
Name hosts `factory-host-<name>`; `factory-host-1` is the operator's.

## A host for another factory

A deployment for another target (a repo with its own `factory.config.json` and
`principles.md` that installs this engine as a package) gets its host the same way, from
its own checkout: `node_modules/vigil-factory/contrib/gcp/provision.sh <name>`.
`provision.sh` reads the factory repo from the checkout's `origin`, and the VM gets
`~/<repo name>` with that repo's `.env`, lock, logs and cron entries; wherever this page
says `~/vigil-factory`, that is the directory, and wherever it says `contrib/`, that is
`node_modules/vigil-factory/contrib/` there. `FACTORY_BABYSIT=0 contrib/gcp/provision.sh <name>` installs the
tick without the babysitter, for a deployment whose pull requests a person merges.

Two factories can share one VM, each in its own directory. Share one only when you would
let either target's agents read the other's `.env` and source: a review of an outside PR
runs a stranger's code in a privileged container on the same Docker daemon, and that is
not a boundary to keep a private repository's credentials behind. The live slot is per
checkout too, so two targets whose stacks bind the same ports will collide.

## Files

- `provision.sh <name>`: create the VM (or start it, if stopped), wait for SSH, push
  `.env`, run `setup.sh`. Re-running against an existing VM just re-runs those steps;
  it is how you rebuild or repair one.
- `setup.sh`: runs on the VM as the login user; installs everything above and the
  cron entry. Safe to re-run.
- `push-env.sh <name>`: copies this machine's `.env` to the VM's
  `~/vigil-factory/.env`, mode 600. **This is the only way secrets reach the VM**;
  they never go in git. It never sends `GH_TOKEN` and keeps the one already on the VM.
- `tick.sh`: one tick, for cron. Exports `.env`, runs `contrib/update.sh`, then
  `npm run factory -- run` with `FACTORY_WORKER=claude-code FACTORY_MODEL=opus
  FACTORY_MAX_JOBS=6`, as the Mac does. `FACTORY_MODEL`, `FACTORY_MAX_JOBS` and
  `FACTORY_MAX_SESSIONS` in the VM's `.env` change those.
- `prune.sh`: hourly disk prune (`12 * * * *`), for cron or by hand. Reclaims
  unused Docker images, anonymous volumes, build cache, finished workspaces, and
  stale `/tmp` scratch under a host-wide `flock`, logging to `telemetry/prune.log`.

## GitHub credentials

The VM authenticates to GitHub either as a dedicated **GitHub App** (preferred for public
repos) or with a fine-grained `GH_TOKEN` in `~/vigil-factory/.env`.

**GitHub App (recommended):** set `FACTORY_GH_APP_ID`, `FACTORY_GH_APP_PRIVATE_KEY_PATH`
(pointing to the `.pem` file on the VM, mode 600), and `FACTORY_OPERATOR=<your-login>`
in `~/vigil-factory/.env` (plus `FACTORY_GH_APP_INSTALLATION_ID` if you want to skip
auto-discovery). `tick.sh` and `babysit.sh` mint short-lived 1-hour installation tokens
via `factory token`, and the factory refreshes them automatically during long ticks
without exposing the private key to coding agents or containers. Install the App on the
target repo (and the factory repo if private) with:

- Repository permissions: **Contents** (read & write), **Issues** (read & write),
  **Pull requests** (read & write), **Checks** (read-only), and (if using the security
  phase) **Dependabot alerts**, **Code scanning alerts** (read & write), and
  **Repository security advisories** (read & write).
- Organization permissions: **Members** (read-only), so other org members' factory
  comments are trusted.

**Fine-grained PAT (`GH_TOKEN`):** scoped to `Vigil-SOC/vigil` and `Vigil-SOC/vigil-factory` with
contents, pull requests, issues and checks read/write, the organization permission
Members: read (without it the tick stops: other people's runners' comments would read as
human replies, and their epic grooms and this host's would void each other's), plus whatever the factory's
phases need on the target repo (Dependabot and code scanning alerts, security
advisories). Do **not** use anyone's personal `gh auth token`: everyone with OS Login
on this VM can read it (docs/threat-model.md already names the broad PAT as a risk).

Credentials are added on the VM by hand, never through git or `push-env.sh` (`push-env.sh`
preserves both `GH_TOKEN` and `FACTORY_GH_APP_*` already on the VM):

```bash
gcloud compute ssh factory-host-1 --zone us-west1-a --project prod-loglm --tunnel-through-iap
read -rs t && printf 'GH_TOKEN=%s\n' "$t" >> ~/vigil-factory/.env && unset t
```

Without either `GH_TOKEN` or `FACTORY_GH_APP_ID`, `setup.sh` installs everything but stops
before the checkout with "waiting for GH_TOKEN", and `tick.sh` stops at once. Nothing
falls back to another login.

## Getting on it

```bash
gcloud compute ssh factory-host-1 --zone us-west1-a --project prod-loglm --tunnel-through-iap
```

OS Login maps your Google identity to a Linux user (`sam@deeptempo.ai` is
`sam_deeptempo_ai`). You need `roles/compute.osLogin` (or `roles/compute.osAdminLogin`
for sudo) on the project or the instance, and `roles/iap.tunnelResourceAccessor` for
the tunnel. Anyone with OS Login can read the tokens in `.env`.

## The status page

Every host reports to one GitHub issue where `status.repo` is set in
`factory.config.json`, and that is the place to look first: it needs no access to the VM.
`setup.sh` installs its two cron entries, `contrib/status/run.sh report` every 15 minutes
and `contrib/status/run.sh health` every two hours; both log to
`telemetry/status/status.log`. A VM set up before they existed gets them from
`contrib/gcp/provision.sh <name>` again. For Slack, put `FACTORY_SLACK_WEBHOOK_URL` in your
`.env` before `push-env.sh`. `FACTORY_HOST` in the VM's `.env` changes its name on the page
from its hostname; `push-env.sh` leaves that one alone. See
[docs/how-it-works.md](../../docs/how-it-works.md#the-status-page).

## Reading the alerts and the journal from your laptop

The checkout lives in the operator's home on the host, readable to every OS Login user
(`.env` is not). One line prints the alerts:

```bash
gcloud compute ssh factory-host-1 --zone us-west1-a --project prod-loglm --tunnel-through-iap --command 'cat /home/sam_deeptempo_ai/vigil-factory/telemetry/babysit/ALERTS.md'
```

Swap `ALERTS.md` for `journal.md` to read what the babysitter saw, or `tail -n 30
/home/sam_deeptempo_ai/vigil-factory/telemetry/launchd.log` for tick and pass starts
and ends. To keep a copy locally:

```bash
gcloud compute scp factory-host-1:/home/sam_deeptempo_ai/vigil-factory/telemetry/babysit/ALERTS.md ./factory-ALERTS.md --zone us-west1-a --project prod-loglm --tunnel-through-iap
```

Access: `roles/compute.osLogin`, `roles/iap.tunnelResourceAccessor` and
`roles/compute.viewer` on the project (the last is what `gcloud compute ssh` needs to
find the instance). Running `docker` or a tick by hand as yourself also needs
`roles/compute.osAdminLogin`, for the `sudo` that adds you to the docker group; the
cron jobs run as the operator and need none of that.

## Operating it

- A tick by hand: `~/vigil-factory/contrib/gcp/tick.sh` (foreground), or
  `nohup ~/vigil-factory/contrib/gcp/tick.sh >/dev/null 2>&1 &` and watch the log.
  A tick already running makes another skip.
- Read-only state: `cd ~/vigil-factory && npm run factory -- status`.
- Logs: `telemetry/tick-gcp-<UTC timestamp>.log` per tick; `telemetry/launchd.log`
  (the name update.sh logs to on every host) for tick start/end, skips and updates;
  `telemetry/prune.log` for hourly disk-prune passes; `telemetry/cron.stdout.log`
  for anything cron itself caught.
- Updating: automatic. Each tick's `update.sh` fast-forwards the checkout to the
  newest green commit on main. A checkout on another branch is left alone, so a host
  provisioned with `FACTORY_BRANCH=<branch>` goes back to main with a plain
  `provision.sh <name>`.
- Rebuilding: `contrib/gcp/provision.sh <name>` again. For a fresh machine, delete the
  instance (`gcloud compute instances delete <name> --zone us-west1-a --project
  prod-loglm`), provision, and re-add `GH_TOKEN`.
- `update.sh`'s alerts (`contrib/babysit/alert.sh`) land in
  `telemetry/babysit/ALERTS.md` on the VM; the macOS notification does not exist here.

## The babysitter

`contrib/gcp/babysit.sh` runs every 90 minutes from cron (installed by `setup.sh`):
the same `contrib/babysit/prompt.md` the Mac's babysitter runs, with this host's tick
filled in. It merges the factory's PRs with the VM's `GH_TOKEN`, starts a tick through
`contrib/gcp/tick.sh` when none runs, and writes alerts to `telemetry/babysit/ALERTS.md`
(no notification here; read that file, or the journal in `telemetry/babysit/journal.md`).
Its pass logs are `telemetry/babysit/pass-gcp-*.log`. A Mac babysitter and this one may
run at once: merging an already-merged PR is a no-op, and each keeps its own journal.

## Disk pruning

`contrib/gcp/prune.sh` runs hourly at `:12` from cron (installed by `setup.sh`) so
the 200 GB root disk does not fill up with leaked Docker images, anonymous volumes,
build cache, old workspaces, or `/tmp` scratch. A host-wide lock
(`/tmp/factory-prune.lock`) keeps multiple factories on the same VM from overlapping
prune passes, and each pass appends a before/after summary to `telemetry/prune.log`.

- **Normal mode (root disk `< 85%`):** prunes stopped containers older than 48h,
  unused Docker images (dangling and tagged) older than 72h, unused anonymous Docker
  volumes (never `docker volume prune -a`, so named volumes stay intact), BuildKit
  cache older than 48h, `telemetry/workspaces/*` directories with no nested file
  modified in the last 24h, and user-owned `/tmp` scratch older than 24h (preserving
  `tmux-*`, `ssh-*`, `systemd-*`, and active sockets).
- **Pressure mode (root disk `>= 85%`, `--pressure`, or `FACTORY_PRUNE_PRESSURE=1`):**
  tightens retention to 24h for Docker images and 6h for build cache, workspaces, and
  `/tmp` scratch, and purges `uv`, `pip`, and `npm` caches.
- **Active-work guards:** never deletes any workspace referenced by a live session in
  `telemetry/machine/sessions/*.json`, `telemetry/current-runs.json`, the live slot
  holder, or any running process's `cwd`, open file descriptors, or command line in
  `/proc`.
- **Alerts:** if `/` remains `>= 90%` after pruning (or was `>= 80%` before), emits a
  rate-limited alert (at most once every 6 hours) via `contrib/babysit/alert.sh`.

## Sessions at once

A plain `npm run factory -- run` anywhere gets one Claude Code session at a time
(`worker.localMaxSessions`, default 1). `tick.sh` on this host asks for four through
`FACTORY_MAX_SESSIONS`; put `FACTORY_MAX_SESSIONS=<n>` in the VM's `.env` to change it
without editing the script. `FACTORY_MAX_JOBS` (6 here) bounds pipelines the same way.
