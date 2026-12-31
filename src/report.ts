// The status page's I/O: what this host knows about itself, the GitHub issue
// every host shares, the Slack webhook, and the health pass. What any of it
// means is fleet.ts.
//
// The page is one issue in `status.repo`. A host only ever writes its own
// comment there, so hosts never overwrite each other; the issue's body is drawn
// from all the comments by whoever reported last, so losing a race to write it
// loses nothing.

import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SLACK_WEBHOOK_ENV, claudeBin, loadConfig, loadDotEnv, operatorLogin, projectRoot, repoSlug, type FactoryConfig } from './config.ts';
import { lostLogin, modelArgs, parseResultJson } from './claudeCodeWorker.ts';
import {
  ASSESSMENT_SCHEMA, allFindings, currentRecords, pageMarker, parseRecord, readAssessment, recentAlerts, recentWork, recordComment, redact, renderPage, secretValues, slackMessage, toSend,
  type Assessment, type HealthFailure, type HostRecord, type Placed, type TickState, type WorkView,
} from './fleet.ts';
import { configureGitHub, createIssue, ensureLabel, freshGitHubToken, gh, ghJson, ghLogin, ghStdin, trustedAuthors } from './github.ts';
import { GITHUB_APP_SECRET_ENV_VARS } from './githubApp.ts';
import { processAlive } from './state.ts';
import { Telemetry } from './telemetry.ts';
import type { CurrentRun } from './types.ts';

const engineRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HOUR = 3_600_000;

type Log = (msg: string) => void;

// --- This host's own memory, in telemetry/status/ ---
// One file per writer, because a tick, a report and a health pass overlap.

export interface LocalState { dir: string }

const localState = (config: FactoryConfig): LocalState => ({ dir: resolve(projectRoot, config.telemetryDir, 'status') });

function readLocal<T>(s: LocalState, name: string): T | undefined {
  try {
    return JSON.parse(readFileSync(resolve(s.dir, name), 'utf8')) as T;
  } catch {
    return undefined;
  }
}

function writeLocal(s: LocalState, name: string, value: unknown): void {
  mkdirSync(s.dir, { recursive: true });
  const file = resolve(s.dir, name);
  // Renamed into place, so a reader never sees half of it.
  writeFileSync(`${file}.${process.pid}`, JSON.stringify(value, null, 2));
  renameSync(`${file}.${process.pid}`, file);
}

interface HealthFile { last?: Assessment; failure?: HealthFailure }
interface ReportFile { notified?: Record<string, string>; heartbeatAt?: string; slackFailed?: boolean; unpublishedSince?: string | undefined }

/** A tick that never wrote its end, because it was killed or the machine went
 *  down, is a failed one. */
function settle(t: TickState | undefined): TickState | undefined {
  if (!t || t.finishedAt || t.pid === undefined || processAlive(t.pid)) return t;
  return { ...t, finishedAt: t.startedAt, ok: false, error: 'It ended without finishing: killed, or the machine went down.', failures: t.failures + 1 };
}

export function beginTick(s: LocalState, now = new Date()): void {
  const last = settle(readLocal<TickState>(s, 'tick.json'));
  writeLocal(s, 'tick.json', {
    startedAt: now.toISOString(), pid: process.pid, failures: last?.failures ?? 0, ...(last?.lastOkAt ? { lastOkAt: last.lastOkAt } : {}),
  } satisfies TickState);
}

export function endTick(s: LocalState, error: string | null, now = new Date()): void {
  const t = readLocal<TickState>(s, 'tick.json');
  // Another tick has started since: the file is its to finish.
  if (!t || t.pid !== process.pid) return;
  const at = now.toISOString();
  writeLocal(s, 'tick.json', {
    ...t, finishedAt: at, ok: error === null, failures: error === null ? 0 : t.failures + 1, ...(error === null ? { lastOkAt: at } : { error: error.slice(0, 500) }),
  } satisfies TickState);
}

/** Runs `fn` while holding a lock no other process here holds, or returns null
 *  when it stayed held for `waitMs`. A dead holder's lock is taken over. */
export async function withLock<T>(s: LocalState, name: string, waitMs: number, fn: () => Promise<T>): Promise<T | null> {
  mkdirSync(s.dir, { recursive: true });
  const file = resolve(s.dir, `.${name}.lock`);
  const until = Date.now() + waitMs;
  for (;;) {
    try {
      writeFileSync(file, String(process.pid), { flag: 'wx' });
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      let holder = NaN;
      try { holder = Number(readFileSync(file, 'utf8')); } catch { continue; }
      if (holder > 0 && !processAlive(holder)) { rmSync(file, { force: true }); continue; }
      if (Date.now() >= until) return null;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  try {
    return await fn();
  } finally {
    rmSync(file, { force: true });
  }
}

// --- What this host says about itself ---

export function hostName(env: NodeJS.ProcessEnv = process.env): string {
  const name = env['FACTORY_HOST']?.trim() || (env['GITHUB_ACTIONS'] === 'true' ? 'github-actions' : hostname().split('.')[0]!);
  return name.slice(0, 60);
}

/** The commit this host runs: the deployment's, and the engine's where that is a package in it. */
function engineVersion(): string | undefined {
  const head = (dir: string): string | undefined => {
    try {
      return execFileSync('git', ['-C', dir, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || undefined;
    } catch {
      return undefined;
    }
  };
  const at = engineRoot.lastIndexOf('/node_modules/');
  if (at < 0) return head(engineRoot);
  try {
    const lock = JSON.parse(readFileSync(resolve(engineRoot.slice(0, at), 'node_modules/.package-lock.json'), 'utf8')) as { packages: Record<string, { resolved?: string; version?: string }> };
    const p = lock.packages[engineRoot.slice(at + 1)];
    return p?.resolved?.match(/#([0-9a-f]{7})/)?.[1] ?? p?.version;
  } catch {
    return undefined;
  }
}

/** This host's record from its own files. `previous` is what it last published:
 *  a runner whose disk does not outlive the job knows its past only from there. */
export function gatherRecord(config: FactoryConfig, s: LocalState, opts: { now: number; watch?: boolean; operator?: string | null; previous?: HostRecord | undefined }): HostRecord {
  const { now, previous } = opts;
  const dir = dirname(s.dir);
  const report = readLocal<ReportFile>(s, 'report.json') ?? {};
  const webhook = process.env[SLACK_WEBHOOK_ENV]?.trim();
  const base: HostRecord = {
    v: 1, host: opts.watch ? 'watch' : hostName(), kind: opts.watch ? 'watch' : 'host', at: new Date(now).toISOString(),
    heartbeat: report.heartbeatAt !== undefined && now - Date.parse(report.heartbeatAt) < 24 * HOUR,
    slack: !webhook ? 'none' : report.slackFailed ? 'failing' : 'ok',
    running: [], recent: [], alerts: [],
    notified: Object.fromEntries(Object.entries({ ...previous?.notified, ...report.notified }).filter(([, at]) => now - Date.parse(at) < config.status.renotifyHours * HOUR)),
  };
  if (opts.watch) return base;

  // Each of these is worth having without the others: a line another process
  // is halfway through writing must not cost the host its whole report.
  const attempt = <T>(fn: () => T, otherwise: T): T => { try { return fn(); } catch { return otherwise; } };
  const health = readLocal<HealthFile>(s, 'health.json');
  const local = settle(readLocal<TickState>(s, 'tick.json'));
  const lastOkAt = local?.lastOkAt ?? previous?.tick?.lastOkAt;
  const tick = local ? { ...local, ...(lastOkAt ? { lastOkAt } : {}) } : previous?.tick;
  const disk = attempt(() => { const d = statfsSync(projectRoot); return (100 * d.bavail) / d.blocks; }, undefined);
  const runs = attempt(() => JSON.parse(readFileSync(resolve(dir, 'current-runs.json'), 'utf8')) as CurrentRun[], []);
  const engine = engineVersion();
  const assessment = health?.last ?? previous?.health;
  return {
    ...base,
    ...(opts.operator ? { operator: opts.operator } : {}),
    ...(engine ? { engine } : {}),
    worker: config.worker.kind,
    ...(disk !== undefined ? { diskFreePercent: disk } : {}),
    ...(tick ? { tick } : {}),
    running: runs.filter((r) => r.pid === undefined || processAlive(r.pid)).map((r) => ({ issue: r.issueNumber, startedAt: r.startedAt, ...(r.prUrl ? { prUrl: r.prUrl } : {}) })),
    recent: attempt(() => recentWork(new Telemetry(dir).readAll(), now), []),
    alerts: attempt(() => recentAlerts(readFileSync(resolve(dir, 'babysit/ALERTS.md'), 'utf8'), now), []),
    ...(assessment ? { health: assessment } : {}),
    ...(health?.failure ? { healthFailure: health.failure } : {}),
  };
}

// --- The page on GitHub ---

/** Where the page lives. An interface so a test can hold one in memory. */
export interface PageStore {
  /** The page and every trusted host's record on it, or null when there is no page yet. */
  load(): Promise<{ url: string; issue: number; records: { id: number; record: HostRecord }[] } | null>;
  create(body: string): Promise<{ url: string; issue: number }>;
  saveRecord(issue: number, id: number | null, body: string): Promise<void>;
  saveBody(issue: number, body: string): Promise<void>;
}

const jsonLines = <T>(out: string): T[] => out.split('\n').filter(Boolean).map((l) => JSON.parse(l) as T);

/** Refuses a repo strangers can read, unless the deployment says it means that. */
export async function assertStatusRepo(config: FactoryConfig): Promise<void> {
  const { repo, public: allowed } = config.status;
  const found = await ghJson<{ private: boolean; has_issues: boolean }>(['api', `repos/${repo}`]).catch((err: Error) => {
    throw new Error(`status.repo: cannot reach ${repo} with this GitHub login: ${err.message}`);
  });
  if (!found.has_issues) throw new Error(`status.repo: ${repo} has issues turned off, and the page is an issue`);
  if (!found.private && !allowed) {
    throw new Error(`status.repo: ${repo} is public, and the page names hosts and quotes their logs. Point it at a private repo, or set status.public to true if that is meant.`);
  }
}

export function githubPage(config: FactoryConfig): PageStore {
  const repo = config.status.repo!;
  const target = repoSlug(config);
  const label = config.labels.status;
  const patch = (path: string, body: string) => ghStdin(['api', '-X', 'PATCH', path, '--input', '-'], JSON.stringify({ body }));
  return {
    async load() {
      await assertStatusRepo(config);
      // Any state: closing the page does not move it, so the bookmark holds.
      // Only someone who can triage the repo can label an issue, so a stranger
      // cannot plant one. The oldest wins, should two hosts have made one each.
      const pages = jsonLines<{ number: number; url: string; body: string | null }>(await gh([
        'api', '--paginate', `repos/${repo}/issues?labels=${encodeURIComponent(label)}&state=all&per_page=100`, '--jq', '.[] | {number, url: .html_url, body}',
      ])).filter((i) => i.body?.includes(pageMarker(target))).sort((a, b) => a.number - b.number);
      const page = pages[0];
      if (!page) return null;
      const [comments, trusted] = await Promise.all([
        gh(['api', '--paginate', `repos/${repo}/issues/${page.number}/comments?per_page=100`, '--jq', '.[] | {id, login: .user.login, body}'])
          .then((out) => jsonLines<{ id: number; login: string | null; body: string }>(out)),
        trustedAuthors(target),
      ]);
      const records = comments.flatMap((c) => {
        const record = c.login && trusted.has(c.login) ? parseRecord(c.body) : null;
        return record ? [{ id: c.id, record }] : [];
      });
      return { url: page.url, issue: page.number, records };
    },
    async create(body) {
      await ensureLabel(repo, label, 'BFD4F2', 'The software factory\'s status page');
      const { number, url } = await createIssue(repo, `Factory status: ${target}`, body, [label]);
      return { url, issue: number };
    },
    async saveRecord(issue, id, body) {
      if (id === null) await ghStdin(['api', '-X', 'POST', `repos/${repo}/issues/${issue}/comments`, '--input', '-'], JSON.stringify({ body }));
      else await patch(`repos/${repo}/issues/comments/${id}`, body);
    },
    saveBody: async (issue, body) => { await patch(`repos/${repo}/issues/${issue}`, body); },
  };
}

type Check = { status?: string; conclusion?: string | null; state?: string };

/** How a PR's checks stand, from what GitHub rolls up for it. */
export function checksOf(rollup: Check[] | null | undefined): 'green' | 'red' | 'running' | 'none' {
  if (!rollup || rollup.length === 0) return 'none';
  // A check run has a status and then a conclusion; a commit status has only a state.
  const states = rollup.map((c) => c.state ?? (c.status === 'COMPLETED' ? c.conclusion ?? '' : 'PENDING'));
  if (states.some((s) => ['FAILURE', 'ERROR', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE'].includes(s))) return 'red';
  return states.some((s) => ['PENDING', 'EXPECTED'].includes(s)) ? 'running' : 'green';
}

/** The target repo's queue. Labels only: grooming's own reading of it needs every comment. */
export async function readWork(config: FactoryConfig): Promise<WorkView> {
  const repo = repoSlug(config);
  const { labels } = config;
  type Labelled = { number: number; labels: { name: string }[] };
  const [issues, prs] = await Promise.all([
    ghJson<Labelled[]>(['issue', 'list', '-R', repo, '--state', 'open', '--limit', '10000', '--json', 'number,labels']),
    ghJson<(Labelled & { title: string; url: string; createdAt: string; isDraft: boolean; mergeable: string; statusCheckRollup: Check[] | null })[]>([
      'pr', 'list', '-R', repo, '--state', 'open', '--limit', '100', '--json', 'number,title,url,createdAt,isDraft,mergeable,labels,statusCheckRollup']),
  ]);
  const has = (i: Labelled, ...names: string[]) => i.labels.some((l) => names.includes(l.name));
  const backlog = issues.filter((i) => !has(i, labels.status));
  const free = backlog.filter((i) => !has(i, labels.issueInProgress, labels.goal, labels.draft));
  const factoryPrs = prs.filter((p) => has(p, labels.factoryPr, labels.environmentPr, labels.simplifyPr, labels.reviewPr, labels.depsPr, labels.securityPr, labels.goal));
  return {
    open: backlog.length,
    claimed: backlog.filter((i) => has(i, labels.issueInProgress)).length,
    held: backlog.filter((i) => has(i, labels.goal, labels.draft) && !has(i, labels.issueInProgress)).length,
    // A groomed epic is a direction settled, not a thing to build.
    groomed: free.filter((i) => has(i, labels.groomed) && !has(i, labels.epic)).length,
    epics: free.filter((i) => has(i, labels.groomed) && has(i, labels.epic)).length,
    needsWork: free.filter((i) => has(i, labels.needsWork)).length,
    ungroomed: free.filter((i) => !has(i, labels.groomed, labels.needsWork)).length,
    factoryPrs: factoryPrs.sort((a, b) => a.number - b.number)
      .map((p) => ({ number: p.number, title: p.title, url: p.url, createdAt: p.createdAt, draft: p.isDraft, conflict: p.mergeable === 'CONFLICTING', checks: checksOf(p.statusCheckRollup) })),
    otherPrs: prs.length - factoryPrs.length,
  };
}

/** Posts to the webhook. The error never carries the URL, which is the secret. */
async function postSlack(text: string): Promise<void> {
  const url = process.env[SLACK_WEBHOOK_ENV]?.trim();
  if (!url) throw new Error(`${SLACK_WEBHOOK_ENV} is not set`);
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }), signal: AbortSignal.timeout(20_000) })
    .catch(() => { throw new Error('Slack could not be reached'); });
  if (!res.ok) throw new Error(`Slack answered ${res.status}`);
}

// --- Reporting ---

export interface PublishDeps {
  page: PageStore;
  work: () => Promise<WorkView>;
  slack: (text: string) => Promise<void>;
  log: Log;
  now?: number;
}

/**
 * One report: read what every host last said, add what this one says now, send
 * Slack what is newly urgent, and write both back. Slack goes before the page
 * is written, so what was sent is on record for the other hosts at once; it is
 * kept on disk too, so a write that fails does not send it again in fifteen
 * minutes. When GitHub cannot be reached at all, this host still speaks for itself.
 */
export async function publish(config: FactoryConfig, s: LocalState, deps: PublishDeps, opts: { watch?: boolean; heartbeat?: boolean; operator?: string | null } = {}): Promise<string | null> {
  const now = deps.now ?? Date.now();
  const target = repoSlug(config);
  const secrets = secretValues(process.env, config.worker.agentEnv.map((c) => c.name));
  const remember = (change: Partial<ReportFile>) => writeLocal(s, 'report.json', { ...readLocal<ReportFile>(s, 'report.json'), ...change });
  if (opts.heartbeat) remember({ heartbeatAt: new Date(now).toISOString() });
  const gather = (previous?: HostRecord) => redact(gatherRecord(config, s, { now, watch: opts.watch ?? false, operator: opts.operator ?? null, previous }), secrets);

  const tell = async (findings: Placed[], me: HostRecord, url: string | null): Promise<HostRecord> => {
    if (findings.length === 0) return me;
    try {
      await deps.slack(slackMessage(target, findings, url));
    } catch (err) {
      deps.log(`status: Slack was not told of ${findings.map((f) => f.id).join(', ')}: ${(err as Error).message}`);
      remember({ slackFailed: true });
      return { ...me, slack: 'failing' };
    }
    const notified = { ...me.notified, ...Object.fromEntries(findings.map((f) => [f.id, new Date(now).toISOString()])) };
    remember({ notified, slackFailed: false });
    deps.log(`status: told Slack of ${findings.map((f) => f.id).join(', ')}`);
    return { ...me, slack: 'ok', notified };
  };

  let loaded: Awaited<ReturnType<PageStore['load']>>;
  try {
    loaded = await deps.page.load();
  } catch (err) {
    const since = readLocal<ReportFile>(s, 'report.json')?.unpublishedSince ?? new Date(now).toISOString();
    remember({ unpublishedSince: since });
    const me = gather();
    // Only what this host knows of itself: without the page, whether the rest
    // of the fleet is working is not something it can say.
    const own = allFindings([me], now, config.status).filter((f) => f.scope === 'host');
    if (!opts.watch && now - Date.parse(since) > config.status.stoppedHours * HOUR) {
      own.push({
        id: `${me.host}:unpublished`, key: 'unpublished', scope: 'host', host: me.host, asOf: me.at, severity: 'urgent', since,
        title: `${me.host} cannot reach its status page`, detail: redact((err as Error).message, secrets).slice(0, 300),
        action: `Check ${me.host}'s GitHub credentials and that they can write issues in ${config.status.repo}. The factory uses the same ones.`,
      });
    }
    await tell(toSend(own, [me], me.host, now, config.status), me, null);
    throw err;
  }

  const mine = (r: HostRecord) => r.host === (opts.watch ? 'watch' : hostName());
  const own = (loaded?.records ?? []).filter(({ record }) => mine(record)).sort((a, b) => a.id - b.id)[0];
  let me = gather(own?.record);
  const others = (loaded?.records ?? []).map(({ record }) => record).filter((r) => !mine(r));
  const work = await deps.work().catch((err: Error) => redact(err.message, secrets).slice(0, 300));
  const draw = () => {
    const records = currentRecords([...others, me], now);
    return { records, findings: allFindings(records, now, config.status) };
  };
  const body = () => renderPage({ target, targetUrl: config.repo.url, ...draw(), work, by: me.host, now });

  // The page before the message, so the message can link to it.
  const page = loaded ?? await deps.page.create(body());
  const { records, findings } = draw();
  me = await tell(toSend(findings, records, me.host, now, config.status), me, page.url);
  await deps.page.saveRecord(page.issue, own?.id ?? null, recordComment(me));
  await deps.page.saveBody(page.issue, body());
  remember({ unpublishedSince: undefined });
  return page.url;
}

function open(): FactoryConfig {
  loadDotEnv();
  const config = loadConfig();
  configureGitHub({ repo: repoSlug(config), appSlug: config.identity.app });
  return config;
}

const operatorOf = async (config: FactoryConfig): Promise<string | null> => operatorLogin(config) ?? operatorLogin(config, await ghLogin().catch(() => null));

async function publishHere(config: FactoryConfig, log: Log, opts: { watch?: boolean; heartbeat?: boolean } = {}): Promise<void> {
  const s = localState(config);
  const operator = opts.watch ? null : await operatorOf(config);
  const url = await withLock(s, 'report', 90_000, () => publish(config, s, { page: githubPage(config), work: () => readWork(config), slack: postSlack, log }, { ...opts, operator }));
  log(url ? `status: reported to ${url}` : 'status: another report here is still running; skipped');
}

/** `factory report`. Does nothing where no page is configured, so a host's
 *  cron entry can be there before the deployment turns the page on. */
export async function report(log: Log, opts: { watch: boolean; heartbeat: boolean; dryRun: boolean }): Promise<void> {
  const config = open();
  if (!config.status.repo) return log('status: no status.repo in factory.config.json; nothing to report to.');
  if (!opts.dryRun) return publishHere(config, log, opts);
  const loaded = await githubPage(config).load();
  const now = Date.now();
  const me = redact(gatherRecord(config, localState(config), { now, watch: opts.watch, operator: await operatorOf(config) }), secretValues(process.env, config.worker.agentEnv.map((c) => c.name)));
  const records = currentRecords([...(loaded?.records ?? []).map((r) => r.record).filter((r) => r.host !== me.host), me], now);
  const findings = allFindings(records, now, config.status);
  const work = await readWork(config).catch((err: Error) => err.message);
  console.log(renderPage({ target: repoSlug(config), targetUrl: config.repo.url, records, findings, work, by: me.host, now }));
  log(`dry run: nothing written. ${loaded ? `The page is ${loaded.url}` : `The page would be created in ${config.status.repo}`}; Slack would hear of ${toSend(findings, records, me.host, now, config.status).map((f) => f.id).join(', ') || 'nothing'}.`);
}

/** Runs a tick and says on the page when it started and how it ended. The page
 *  is never the tick's problem: a report that fails is a log line. */
export async function reportedTick(log: Log, tick: () => Promise<void>): Promise<void> {
  loadDotEnv();
  const config = loadConfig();
  if (!config.status.repo) return tick();
  const s = localState(config);
  const say = () => {
    const bounded = new Promise<never>((_, rej) => { setTimeout(() => rej(new Error('timed out')), 3 * 60_000).unref(); });
    return Promise.race([publishHere(config, log), bounded]).catch((err: Error) => log(`status: not reported: ${err.message}`));
  };
  beginTick(s);
  configureGitHub({ repo: repoSlug(config), appSlug: config.identity.app });
  const started = say();
  let error: string | null = null;
  try {
    await tick();
  } catch (err) {
    error = (err as Error).message;
    throw err;
  } finally {
    endTick(s, error);
    await started;
    await say();
  }
}

// --- The health pass ---

/** What the health agent may run beyond reading files under the deployment.
 *  It reads text strangers wrote, so it is given nothing that writes. */
const HEALTH_COMMANDS = [
  'gh pr view:*', 'gh pr list:*', 'gh pr checks:*', 'gh issue view:*', 'gh issue list:*', 'gh run list:*', 'gh run view:*',
  'df:*', 'ps aux', 'uptime', 'date:*', 'docker ps:*', 'docker system df', 'crontab -l', 'launchctl list',
];

export function healthPrompt(template: string, fill: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (whole, name: string) => fill[name] ?? whole);
}

/** Records how a pass went. A failure keeps the last assessment, which ages on the page. */
export function recordHealth(s: LocalState, result: Assessment | { failed: string }, now = new Date()): void {
  const was = readLocal<HealthFile>(s, 'health.json');
  if (!('failed' in result)) return writeLocal(s, 'health.json', { last: result } satisfies HealthFile);
  const login = lostLogin(result.failed) || /authentication_error|invalid (?:api key|bearer token)|failed to authenticate/i.test(result.failed);
  writeLocal(s, 'health.json', {
    ...(was?.last ? { last: was.last } : {}),
    failure: { count: (was?.failure?.count ?? 0) + 1, since: was?.failure?.since ?? now.toISOString(), reason: result.failed.slice(0, 300), login },
  } satisfies HealthFile);
}

/** `factory health`: a read-only Claude session over this host's own logs,
 *  whose answer goes on the page. The engine, not the agent, decides what of it
 *  Slack hears. */
export async function health(log: Log, opts: { dryRun: boolean }): Promise<void> {
  const config = open();
  if (!config.status.repo) return log('status: no status.repo in factory.config.json; no health pass.');
  if (!config.status.health.enabled) return log('status: status.health.enabled is off; no health pass.');
  const s = localState(config);
  await withLock(s, 'health', 0, async () => {
    const secrets = secretValues(process.env, config.worker.agentEnv.map((c) => c.name));
    const token = await freshGitHubToken(repoSlug(config)).catch(() => null);
    if (token) secrets.push(token);
    const loaded = await githubPage(config).load().catch((err: Error) => { log(`status: health pass runs without the page: ${err.message}`); return null; });
    const now = Date.now();
    const me = redact(gatherRecord(config, s, { now }), secrets);
    const previous = me.health;
    const others = currentRecords((loaded?.records ?? []).map((r) => r.record).filter((r) => r.host !== me.host && r.kind === 'host'), now);
    const { notified: _n, health: _h, recent: _r, ...facts } = me;
    const prompt = healthPrompt(readFileSync(resolve(engineRoot, 'contrib/status/prompt.md'), 'utf8'), {
      HOST: me.host,
      TARGET: repoSlug(config),
      TELEMETRY: config.telemetryDir,
      NOW: me.at,
      FACTS: JSON.stringify(facts, null, 2),
      PREVIOUS: previous ? JSON.stringify(previous, null, 2) : 'None: this is the first pass here.',
      OTHERS: others.length === 0 ? 'No other host is on the page.' : JSON.stringify(others.map((r) => ({ host: r.host, at: r.at, tick: r.tick, findings: r.health?.findings.map(({ key, scope, severity, title }) => ({ key, scope, severity, title })) ?? [] })), null, 2),
    });
    const outcome = await runHealthAgent(config, prompt, token);
    const answer = 'answer' in outcome ? readAssessment(redact(outcome.answer, secrets), new Date().toISOString(), previous) : null;
    const result = answer ?? { failed: redact('failed' in outcome ? outcome.failed : 'The agent gave no usable answer.', secrets) };
    if (opts.dryRun) return void console.log(JSON.stringify(result, null, 2));
    recordHealth(s, result);
    log('failed' in result ? `status: health pass failed: ${result.failed}` : `status: health pass found ${result.findings.length} thing(s): ${result.summary}`);
    // The page hears of a failed pass too: that is how a lost login gets noticed.
    await publishHere(config, log);
  });
}

async function runHealthAgent(config: FactoryConfig, prompt: string, token: string | null): Promise<{ answer: unknown } | { failed: string }> {
  const { model, maxMinutes } = config.status.health;
  const env: NodeJS.ProcessEnv = { ...process.env, ...(token ? { GH_TOKEN: token } : {}) };
  for (const name of [...GITHUB_APP_SECRET_ENV_VARS, SLACK_WEBHOOK_ENV, 'CURSOR_API_KEY', ...config.worker.agentEnv.map((c) => c.name)]) delete env[name];
  const child = spawn(claudeBin(), [
    '-p', '--output-format', 'json', '--json-schema', JSON.stringify(ASSESSMENT_SCHEMA),
    ...(model ? modelArgs(config.worker.models[model]!) : ['--model', 'sonnet']),
    // Anything not listed is refused, and the operator's own settings, which
    // may allow more, are not read.
    '--permission-mode', 'dontAsk', '--setting-sources', 'project', '--strict-mcp-config', '--no-session-persistence',
    '--tools', 'Read,Grep,Glob,Bash',
    '--allowedTools', ...HEALTH_COMMANDS.map((c) => `Bash(${c})`),
    '--disallowedTools', 'Read(./.env)', 'Read(./.env.*)',
  ], { cwd: projectRoot, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  let timedOut = false;
  child.stdout.setEncoding('utf8').on('data', (d: string) => { out += d; });
  child.stderr.setEncoding('utf8').on('data', (d: string) => { err += d; });
  child.stdin.on('error', () => {});
  child.stdin.end(prompt);
  const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, maxMinutes * 60_000);
  const code = await new Promise<number | null>((res) => {
    child.once('error', (e) => { err += e.message; res(null); });
    child.once('close', res);
  });
  clearTimeout(timer);
  if (timedOut) return { failed: `It was still going after ${maxMinutes} minutes.` };
  const json = parseResultJson(out) as (ReturnType<typeof parseResultJson> & { structured_output?: unknown }) | null;
  if (code !== 0 || !json || json.is_error) return { failed: (json?.result || json?.errors?.join('; ') || err.trim() || `claude exited ${code}`).slice(-500) };
  return { answer: json.structured_output };
}
