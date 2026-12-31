// The status page's rules, with no I/O: what one host says about itself, what
// is wrong given what every host said, which of that is worth a Slack message
// and whose job it is to send it, and the page all of it renders to.
// Gathering, publishing and sending are report.ts.

import type { TelemetryRecord } from './types.ts';

/**
 * `urgent` is the only severity that reaches Slack: the factory is stopped or
 * doing harm, and a person has to act. `warning` is a fault that can wait for
 * someone to look at the page; `note` is worth knowing and nothing more.
 */
export type Severity = 'urgent' | 'warning' | 'note';

export interface Finding {
  /** Stable while the problem lasts, so it is one problem from pass to pass. */
  key: string;
  /** A `fleet` finding is one problem however many hosts report it. */
  scope: 'host' | 'fleet';
  severity: Severity;
  title: string;
  detail: string;
  /** What a person should do. A finding without one is never urgent. */
  action?: string;
  since: string;
}

export interface TickState {
  startedAt: string;
  pid?: number;
  /** Absent while it runs. */
  finishedAt?: string;
  ok?: boolean;
  error?: string;
  /** Failed ticks in a row, this one included once it has ended. */
  failures: number;
  lastOkAt?: string;
}

export interface Assessment { at: string; summary: string; findings: Finding[] }
export interface HealthFailure { count: number; since: string; reason: string; login: boolean }
export interface RecentItem { at: string; text: string; url?: string }
export interface RunningItem { issue: number; startedAt: string; prUrl?: string }

/** What one host publishes. Every host renders every other's, and hosts update
 *  at different times: read a field added later as possibly absent. */
export interface HostRecord {
  v: 1;
  host: string;
  /** `watch` runs no factory: it looks at the page from outside the fleet. */
  kind: 'host' | 'watch';
  at: string;
  operator?: string;
  engine?: string;
  worker?: string;
  /** It reports on a schedule, so its silence means something. Without it a
   *  host reports only around its ticks: Actions, or a tick run by hand. */
  heartbeat: boolean;
  slack: 'ok' | 'failing' | 'none';
  diskFreePercent?: number;
  tick?: TickState;
  running: RunningItem[];
  recent: RecentItem[];
  alerts: { at: string; title: string; detail: string }[];
  health?: Assessment;
  healthFailure?: HealthFailure;
  /** Finding id → when Slack was last told. */
  notified: Record<string, string>;
}

export interface FleetPolicy { stoppedHours: number; renotifyHours: number }

export interface Placed extends Finding { id: string; host: string; asOf: string }

/** The target repo's queue, read live by whichever host renders the page. */
export interface WorkView {
  open: number; groomed: number; epics: number; needsWork: number; ungroomed: number; claimed: number; held: number;
  factoryPrs: { number: number; title: string; url: string; createdAt: string; checks: 'green' | 'red' | 'running' | 'none'; draft: boolean; conflict: boolean }[];
  otherPrs: number;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** Four missed reports. */
const SILENT_MS = 60 * MINUTE;
/** A tick is due every two hours, and a babysitter starts one in between. */
const TICK_OVERDUE_MS = 5 * HOUR;
/** Three missed health passes: past this its findings are history, not news. */
export const ASSESSMENT_FRESH_MS = 6 * HOUR;
/** A host silent this long was retired. */
const FORGET_MS = 14 * 24 * HOUR;

const age = (iso: string | undefined, now: number): number => (iso === undefined ? Infinity : now - Date.parse(iso));
const later = (a: string | undefined, b: string | undefined): string | undefined =>
  a === undefined ? b : b === undefined || Date.parse(a) >= Date.parse(b) ? a : b;

export function isLive(r: HostRecord, now: number): boolean {
  return age(r.at, now) < SILENT_MS;
}

/** The records still worth showing, one per host, by name. */
export function currentRecords(records: HostRecord[], now: number): HostRecord[] {
  const newest = new Map<string, HostRecord>();
  for (const r of records) {
    if (age(r.at, now) > FORGET_MS) continue;
    const seen = newest.get(r.host);
    if (!seen || Date.parse(r.at) > Date.parse(seen.at)) newest.set(r.host, r);
  }
  return [...newest.values()].sort((a, b) => a.host.localeCompare(b.host));
}

/** What the engine can tell about one host without an agent: only what needs
 *  no judgment. Everything subtler is the health pass's. */
export function hostFindings(r: HostRecord, now: number): Finding[] {
  if (r.kind === 'watch') return [];
  if (!isLive(r, now)) {
    // Nothing else a silent host last said can be trusted to still hold.
    return r.heartbeat
      ? [{ key: 'silent', scope: 'host', severity: 'warning', since: r.at, title: `${r.host} has stopped reporting`, detail: `Last heard from ${when(r.at)}. It is off, asleep, offline, or cannot reach GitHub.` }]
      : [];
  }
  const out: Finding[] = [];
  const add = (f: Omit<Finding, 'scope'>) => out.push({ scope: 'host', ...f });
  const { tick, diskFreePercent: disk, healthFailure: hf } = r;
  if (disk !== undefined && disk < 10) {
    add({
      key: 'disk', since: r.at, severity: disk < 3 ? 'urgent' : 'warning',
      title: `${r.host} is ${disk < 3 ? 'out of' : 'low on'} disk`, detail: `${disk.toFixed(1)}% free. Runs on a full disk die and retract their issues.`,
      action: `Free space on ${r.host}: old Docker images and telemetry/workspaces are the usual cause.`,
    });
  }
  if (tick?.finishedAt && tick.failures >= 2) {
    add({ key: 'ticks-failing', since: tick.lastOkAt ?? tick.startedAt, severity: 'warning', title: `The last ${tick.failures} ticks on ${r.host} failed`, detail: tick.error ?? 'No error was recorded.' });
  }
  if (r.heartbeat && tick?.finishedAt && age(tick.startedAt, now) > TICK_OVERDUE_MS) {
    add({ key: 'tick-overdue', since: tick.startedAt, severity: 'warning', title: `${r.host} has stopped starting ticks`, detail: `The last one started ${when(tick.startedAt)}, and one is due every two hours.` });
  }
  if (hf?.login && hf.count >= 2) {
    add({
      key: 'claude-login', since: hf.since, severity: 'urgent', title: `${r.host} has lost its Claude login`, detail: `Every agent on this host fails until it is renewed. ${hf.reason}`,
      action: `Run \`claude setup-token\` and put the new token in ${r.host}'s .env as CLAUDE_CODE_OAUTH_TOKEN.`,
    });
  } else if (hf && hf.count >= 3) {
    add({ key: 'health-failing', since: hf.since, severity: 'warning', title: `The health pass on ${r.host} keeps failing`, detail: `${hf.count} in a row, so only the engine's own checks are watching this host. ${hf.reason}` });
  }
  if (r.slack === 'failing') {
    add({ key: 'slack-failing', since: r.at, severity: 'warning', title: `${r.host} cannot post to Slack`, detail: 'Its last message was refused. Check FACTORY_SLACK_WEBHOOK_URL in its .env.' });
  }
  return out;
}

/**
 * Whether anybody's factory is running. One host down is a warning, since the
 * others carry on; no tick finishing cleanly anywhere is the factory stopped,
 * whatever the cause: hosts silent, ticks failing, or cron gone. A running
 * tick counts, unless the ones before it on that host kept failing. A fleet
 * that has never had a tick is being set up, not stopped.
 */
export function fleetFindings(records: HostRecord[], now: number, policy: FleetPolicy): Finding[] {
  let last: string | undefined;
  for (const r of records) {
    if (r.kind !== 'host' || !r.tick) continue;
    const { tick } = r;
    last = later(last, tick.lastOkAt);
    if (!tick.finishedAt && tick.failures < 2) last = later(last, r.heartbeat ? r.at : tick.startedAt);
  }
  if (last === undefined || age(last, now) <= policy.stoppedHours * HOUR) return [];
  return [{
    key: 'stopped', scope: 'fleet', severity: 'urgent', since: last, title: 'The factory has stopped',
    detail: `No host has had a working tick since ${when(last)}.`,
    action: 'Get one host running: the Hosts table says when each last reported and how its last tick ended.',
  }];
}

const RANK: Record<Severity, number> = { urgent: 0, warning: 1, note: 2 };

/** Everything wrong across the fleet, one entry per problem, worst first. */
export function allFindings(records: HostRecord[], now: number, policy: FleetPolicy): Placed[] {
  const byId = new Map<string, Placed>();
  const place = (f: Finding, host: string, asOf: string) => {
    const id = f.scope === 'fleet' ? `fleet:${f.key}` : `${host}:${f.key}`;
    const seen = byId.get(id);
    if (!seen || RANK[f.severity] < RANK[seen.severity]) byId.set(id, { ...f, id, host, asOf });
  };
  for (const f of fleetFindings(records, now, policy)) place(f, '', new Date(now).toISOString());
  for (const r of records) {
    for (const f of hostFindings(r, now)) place(f, r.host, r.at);
    if (isLive(r, now) && r.health) for (const f of r.health.findings) place(f, r.host, r.health.at);
  }
  return [...byId.values()].sort((a, b) => RANK[a.severity] - RANK[b.severity] || Date.parse(a.since) - Date.parse(b.since));
}

/**
 * Who tells Slack about a finding. Every host sees the whole page and most
 * report on the same minute of the clock, so without one answer they would all
 * send it. The host it happened on, else the first live one by name, else the
 * watch; one whose webhook works before one whose last post failed.
 */
export function sender(f: Placed, records: HostRecord[], now: number): string | null {
  const live = records.filter((r) => isLive(r, now));
  const order = [
    ...live.filter((r) => r.host === f.host),
    ...live.filter((r) => r.host !== f.host && r.kind === 'host' && r.heartbeat),
    ...live.filter((r) => r.host !== f.host && r.kind === 'host' && !r.heartbeat),
    ...live.filter((r) => r.kind === 'watch'),
  ];
  return (order.find((r) => r.slack === 'ok') ?? order.find((r) => r.slack === 'failing'))?.host ?? null;
}

/** The findings `me` should send to Slack now. */
export function toSend(findings: Placed[], records: HostRecord[], me: string, now: number, policy: FleetPolicy): Placed[] {
  return findings.filter((f) => {
    if (f.severity !== 'urgent' || !f.action) return false;
    if (age(f.asOf, now) > ASSESSMENT_FRESH_MS) return false;
    if (records.some((r) => age(r.notified[f.id], now) < policy.renotifyHours * HOUR)) return false;
    return sender(f, records, now) === me;
  });
}

// --- What a health pass hands back ---

export const ASSESSMENT_SCHEMA = {
  type: 'object',
  required: ['summary', 'findings'],
  properties: {
    summary: { type: 'string' },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        required: ['key', 'scope', 'severity', 'title', 'detail'],
        properties: {
          key: { type: 'string' },
          scope: { enum: ['host', 'fleet'] },
          severity: { enum: ['urgent', 'warning', 'note'] },
          title: { type: 'string' },
          detail: { type: 'string' },
          action: { type: 'string' },
        },
      },
    },
  },
} as const;

const clip = (s: string, n: number): string => (s.length <= n ? s : `${s.slice(0, n - 1).trimEnd()}…`);
const text = (v: unknown, n: number): string => (typeof v === 'string' ? clip(v.trim(), n) : '');

/**
 * An agent's answer as the page will hold it, or null when it is not one. The
 * answer is the whole current list, so a finding it leaves out is resolved; one
 * it repeats keeps the time it was first seen. Urgent with nothing for a person
 * to do is not urgent, whatever the agent called it.
 */
export function readAssessment(raw: unknown, at: string, previous?: Assessment): Assessment | null {
  const o = raw as { summary?: unknown; findings?: unknown } | null;
  if (!o || typeof o !== 'object' || typeof o.summary !== 'string' || !Array.isArray(o.findings)) return null;
  const before = new Map((previous?.findings ?? []).map((f) => [`${f.scope}:${f.key}`, f.since]));
  const findings: Finding[] = [];
  for (const f of o.findings.slice(0, 12) as Record<string, unknown>[]) {
    const key = text(f?.['key'], 60).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    const title = text(f?.['title'], 140);
    if (!key || !title) continue;
    const scope = f['scope'] === 'fleet' ? 'fleet' : 'host';
    const action = text(f['action'], 400);
    const severity: Severity = f['severity'] === 'urgent' ? (action ? 'urgent' : 'warning') : f['severity'] === 'note' ? 'note' : 'warning';
    findings.push({ key, scope, severity, title, detail: text(f['detail'], 800), ...(action ? { action } : {}), since: before.get(`${scope}:${key}`) ?? at });
  }
  return { at, summary: text(o.summary, 1000), findings };
}

// --- What the host has done lately, from its telemetry ---

const prNumber = (url: string | null | undefined): string => url?.match(/\/pull\/(\d+)/)?.[1] ?? '?';

/** The last day's work, newest first. Grooms are many and small, so one line. */
export function recentWork(rows: TelemetryRecord[], now: number): RecentItem[] {
  const at = (r: TelemetryRecord): string => (r.type === 'outcome' ? r.closedAt : r.finishedAt);
  const items: RecentItem[] = [];
  const grooms: { at: string; verdict: string }[] = [];
  for (const r of rows) {
    if (!(age(at(r), now) < 24 * HOUR)) continue;
    const pr = r.type === 'groom' ? null : r.prUrl;
    const add = (what: string) => items.push({ at: at(r), text: clip(what, 200), ...(pr ? { url: pr } : {}) });
    const opened = pr ? `PR ${prNumber(pr)}` : 'no PR';
    switch (r.type) {
      case 'groom': grooms.push({ at: r.finishedAt, verdict: r.verdict }); break;
      case 'run': add(`Built issue ${r.issueNumber}, ${r.issueTitle || 'untitled'}: ${r.outcome === 'pr-opened' ? opened : r.outcome}${r.checks === 'red' ? ', checks red' : ''}`); break;
      case 'outcome': add(`PR ${prNumber(pr)} ${r.merged ? 'merged' : 'closed unmerged'}`); break;
      case 'review': add(`Reviewed PR ${r.prNumber} by ${r.author}: ${r.outcome}`); break;
      case 'deps': add(`Dependency batch: ${r.outcome}`); break;
      // What was offered may name a report nobody has disclosed.
      case 'security': add(`Security fix: ${r.outcome === 'pr-opened' ? opened : r.outcome}`); break;
      case 'goal': add(`Pass at goal ${r.issueNumber}, ${r.issueTitle}: ${r.outcome === 'pr-opened' ? opened : r.outcome}`); break;
      case 'env': if (r.outcome !== 'no-gap') add(`Environment pass: ${r.outcome === 'pr-opened' ? opened : r.outcome}`); break;
      case 'simplify': if (r.outcome !== 'no-change') add(`Simplification: ${r.outcome === 'pr-opened' ? opened : r.outcome}`); break;
    }
  }
  if (grooms.length > 0) {
    const counts = new Map<string, number>();
    for (const g of grooms) counts.set(g.verdict, (counts.get(g.verdict) ?? 0) + 1);
    items.push({ at: grooms.map((g) => g.at).sort().at(-1)!, text: `Groomed ${grooms.length} issue(s): ${[...counts].map(([v, n]) => `${n} ${v}`).join(', ')}` });
  }
  return items.sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, 15);
}

/** The last day of a babysitter's ALERTS.md (contrib/babysit/alert.sh), newest first. */
export function recentAlerts(md: string, now: number): HostRecord['alerts'] {
  return md.split(/^## (?=\d{4}-\d\d-\d\dT)/m).slice(1)
    .map((entry) => {
      const [head = '', ...rest] = entry.split('\n');
      const m = head.match(/^(\S+) — (?:Factory: )*(.*)$/);
      return m ? { at: m[1]!, title: clip(m[2]!, 140), detail: clip(rest.join(' ').trim(), 500) } : null;
    })
    .filter((a) => a !== null && age(a.at, now) < 24 * HOUR)
    .map((a) => a!)
    .reverse().slice(0, 5);
}

// --- Keeping secrets off the page ---

const SECRET_SHAPES = [
  /\bgh[a-z]_[A-Za-z0-9]{20,}/g, /\bgithub_pat_\w{20,}/g, /\bsk-[A-Za-z0-9_-]{16,}/g, /\bxox[a-z]-[A-Za-z0-9-]{10,}/g,
  /\bAIza[\w-]{30,}/g, /\bAKIA[A-Z0-9]{16}\b/g, /https:\/\/hooks\.slack\.com\/\S+/g, /\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]+/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
];

/** The values this process must not repeat: anything its environment names like a secret, and the agents' credentials. */
export function secretValues(env: NodeJS.ProcessEnv, names: string[] = []): string[] {
  return Object.entries(env)
    .filter(([k, v]) => v !== undefined && v.length >= 8 && !/_PATH$/.test(k) && (names.includes(k) || /TOKEN|SECRET|PASSWORD|WEBHOOK|(?:^|_)KEY(?:$|_)/.test(k)))
    .map(([, v]) => v!);
}

/** The same value with every string in it cleared of secrets: log text and
 *  agent text are what the page is made of, and either can quote one. */
export function redact<T>(value: T, secrets: string[]): T {
  if (typeof value === 'string') {
    let s: string = value;
    for (const v of secrets) s = s.replaceAll(v, '[redacted]');
    for (const re of SECRET_SHAPES) s = s.replace(re, '[redacted]');
    return s as T;
  }
  if (Array.isArray(value)) return value.map((v) => redact(v, secrets)) as T;
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redact(v, secrets)])) as T;
  return value;
}

// --- The records and the page, as GitHub holds them ---

const RECORD_RE = /<!-- factory-status:host (\{.*\}) -->/;
export const pageMarker = (target: string): string => `<!-- factory-status:page ${target} -->`;

/** GitHub takes 65,536 characters in a body or a comment. */
const MAX_BODY = 60_000;

/** A host's comment. The record is JSON in an HTML comment, with angle
 *  brackets escaped so nothing in it can end the comment early. */
export function recordComment(r: HostRecord): string {
  const write = (x: HostRecord) => {
    const json = JSON.stringify(x).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
    return `**${md(x.host)}** last reported ${when(x.at)}. The page above is drawn from this comment, which the host edits in place; delete it to forget the host.\n\n<!-- factory-status:host ${json} -->`;
  };
  const full = write(r);
  return full.length <= MAX_BODY ? full : write({ ...r, recent: [], alerts: [], running: r.running.slice(0, 20) });
}

export function parseRecord(body: string): HostRecord | null {
  const json = body.match(RECORD_RE)?.[1];
  if (!json) return null;
  try {
    const r = JSON.parse(json) as HostRecord;
    if (r.v !== 1 || typeof r.host !== 'string' || !r.host || !Number.isFinite(Date.parse(r.at))) return null;
    return {
      ...r, kind: r.kind === 'watch' ? 'watch' : 'host', heartbeat: r.heartbeat === true, slack: r.slack ?? 'none',
      running: r.running ?? [], recent: r.recent ?? [], alerts: r.alerts ?? [], notified: r.notified ?? {},
    };
  } catch {
    return null;
  }
}

/** "Dec 29 14:32 UTC". Never "2h ago": the page does not redraw while it is read. */
export function when(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'at an unknown time';
  const day = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  return `${day} ${d.toISOString().slice(11, 16)} UTC`;
}

/** GitHub writes "mentioned this" on every issue a page links to. Its redirect
 *  host is a link it does not follow. */
const quiet = (url: string): string => url.replace(/^https:\/\/github\.com\//, 'https://redirect.github.com/');

/** Free text made safe to put in the page: one line, no markup of its own, and
 *  nothing that notifies a person or back-links an issue. */
export function md(s: string): string {
  return s.replace(/\s+/g, ' ').trim()
    .replace(/</g, '&lt;').replace(/\|/g, '\\|').replace(/!\[/g, '!\\[')
    .replace(/https:\/\/github\.com\//g, 'https://redirect.github.com/')
    .replace(/@(?=\w)/g, '@\u200b').replace(/#(?=\d)/g, '#\u200b');
}

const link = (label: string, url: string): string => `[${md(label).replace(/[[\]]/g, '\\$&')}](${quiet(url)})`;

function tickCell(r: HostRecord, now: number): string {
  const t = r.tick;
  if (!t) return 'none yet';
  if (t.finishedAt) return `${t.ok ? 'ok' : '**failed**'}, ended ${when(t.finishedAt)}`;
  return isLive(r, now) ? `running since ${when(t.startedAt)}` : `started ${when(t.startedAt)}, no end reported`;
}

function findingLine(f: Placed): string {
  const where = f.scope === 'fleet' ? 'fleet' : f.host;
  return `- **${md(f.title)}** (${md(where)}, since ${when(f.since)}). ${md(f.detail)}${f.action ? `\n  **Do:** ${md(f.action)}` : ''}`;
}

export interface PageInput {
  target: string;
  targetUrl: string;
  records: HostRecord[];
  findings: Placed[];
  /** A string is why it could not be read. */
  work: WorkView | string;
  by: string;
  now: number;
}

export function renderPage({ target, targetUrl, records, findings, work, by, now }: PageInput): string {
  const hosts = records.filter((r) => r.kind === 'host');
  const of = (s: Severity) => findings.filter((f) => f.severity === s);
  const [urgent, warnings, notes] = [of('urgent'), of('warning'), of('note')];
  const headline = urgent.length > 0 ? `🔴 **${urgent.length} thing(s) need a person now**`
    : !hosts.some((r) => isLive(r, now) || !r.heartbeat) ? '⚪ **No host is reporting**'
      : warnings.length > 0 ? `🟡 **Working, with ${warnings.length} thing(s) to look at**`
        : hosts.some((r) => r.tick) ? '🟢 **Working**' : '⚪ **No host has run a tick yet**';
  const out: string[] = [
    pageMarker(target),
    `${headline} · ${link(target, targetUrl)} · updated ${when(new Date(now).toISOString())} by ${md(by)}`,
    '',
    '_Hosts report every 15 minutes. If the time above is more than an hour old, nothing is reporting and the rest of this page is history._',
  ];
  const section = (title: string, lines: string[]) => { if (lines.length > 0) out.push('', `## ${title}`, '', ...lines); };

  section('Needs a person now', urgent.map(findingLine));

  section('Hosts', hosts.length === 0 ? [] : [
    '| Host | Reported | Last tick | Jobs | Disk free | Health pass | Runs |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    ...hosts.map((r) => {
      const mine = findings.filter((f) => f.host === r.host && f.scope === 'host');
      const dot = mine.some((f) => f.severity === 'urgent') ? '🔴' : mine.some((f) => f.severity === 'warning') ? '🟡' : isLive(r, now) ? '🟢' : '⚪';
      return `| ${[
        `${dot} **${md(r.host)}**${r.operator ? ` (${md(r.operator)})` : ''}`, when(r.at), tickCell(r, now),
        isLive(r, now) ? String(r.running.length) : '–',
        r.diskFreePercent === undefined ? '–' : `${Math.round(r.diskFreePercent)}%`,
        r.health ? when(r.health.at) : 'none yet',
        [r.worker, r.engine].filter((x) => x !== undefined).map(md).join(' @ ') || '–',
      ].join(' | ')} |`;
    }),
  ]);

  section('Worth a look', warnings.map(findingLine));

  const running = hosts.filter((r) => isLive(r, now)).flatMap((r) => r.running.map((j) => ({ ...j, host: r.host })));
  section('Being built now', running.map((j) =>
    `- ${link(`Issue ${j.issue}`, `${targetUrl}/issues/${j.issue}`)} on ${md(j.host)} since ${when(j.startedAt)}${j.prUrl ? `, ${link(`PR ${prNumber(j.prUrl)}`, j.prUrl)}` : ''}`));

  if (typeof work === 'string') {
    section('Backlog and pull requests', [`Could not be read: ${md(work)}`]);
  } else {
    section('Backlog and pull requests', [
      `${work.open} open issue(s): **${work.groomed} ready to build**, ${work.claimed} being built, ${work.needsWork} need work, ${work.ungroomed} not groomed, ${work.epics} groomed epic(s), ${work.held} draft(s) or goal(s). ${work.factoryPrs.length} factory PR(s) and ${work.otherPrs} other(s) open.`,
      ...(work.factoryPrs.length > 0 ? ['', '| Factory PR | Checks | Opened |', '| --- | --- | --- |'] : []),
      ...work.factoryPrs.slice(0, 25).map((p) =>
        `| ${link(`${p.number}: ${clip(p.title, 100)}`, p.url)} | ${p.conflict ? 'conflict' : { green: '✅ green', red: '❌ red', running: 'running', none: 'none' }[p.checks]}${p.draft ? ', draft' : ''} | ${when(p.createdAt)} |`),
    ]);
  }

  const seen = new Set<string>();
  const recent = hosts.flatMap((r) => r.recent.map((i) => ({ ...i, host: r.host })))
    .filter((i) => age(i.at, now) < 24 * HOUR)
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    // Two runners can each record the same PR closing.
    .filter((i) => { const k = i.url ? `${i.text} ${i.url}` : `${i.text} ${i.host} ${i.at}`; return !seen.has(k) && seen.add(k); })
    .slice(0, 25);
  section('Last 24 hours', recent.map((i) => `- ${when(i.at)}, ${md(i.host)}: ${i.url ? link(i.text, i.url) : md(i.text)}`));

  section('Good to know', notes.map(findingLine));

  section('What each host\'s health pass said', hosts.filter((r) => r.health?.summary)
    .map((r) => `- **${md(r.host)}**, ${when(r.health!.at)}: ${md(r.health!.summary)}`));

  section('Babysitter alerts, last 24 hours', hosts.flatMap((r) => r.alerts.filter((a) => age(a.at, now) < 24 * HOUR).map((a) => ({ ...a, host: r.host })))
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, 15)
    .map((a) => `- ${when(a.at)}, ${md(a.host)}: **${md(a.title)}** ${md(a.detail)}`));

  const slack = records.some((r) => isLive(r, now) && r.slack === 'ok');
  out.push('', '---', '', `_Only what is under "Needs a person now" goes to Slack${slack ? '' : ', and **no reporting host has a working Slack webhook**'}. This page is drawn from the comments below, one per host._`);

  const page = out.join('\n');
  if (page.length <= MAX_BODY) return page;
  return `${page.slice(0, page.lastIndexOf('\n', MAX_BODY))}\n\n_Cut short: the page outgrew what GitHub holds._`;
}

/** One message for everything new, in Slack's own markup. */
export function slackMessage(target: string, findings: Placed[], pageUrl: string | null): string {
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return [
    `:rotating_light: *The factory for ${esc(target)} needs a person*`,
    ...findings.map((f) => `• *${esc(f.title)}* (${esc(f.scope === 'fleet' ? 'fleet' : f.host)})\n${esc(f.detail)}\n*Do:* ${esc(f.action ?? '')}`),
    ...(pageUrl ? [`<${pageUrl}|Status page>`] : []),
  ].join('\n\n');
}
