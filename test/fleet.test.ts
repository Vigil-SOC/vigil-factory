import { describe, expect, it } from 'vitest';
import {
  allFindings, currentRecords, fleetFindings, hostFindings, md, parseRecord, readAssessment, recentAlerts, recentWork, recordComment, redact, renderPage, secretValues, sender, slackMessage, toSend,
  type Finding, type HostRecord, type WorkView,
} from '../src/fleet.ts';
import type { TelemetryRecord } from '../src/types.ts';

const NOW = Date.parse('2026-12-29T12:00:00Z');
const ago = (hours: number) => new Date(NOW - hours * 3_600_000).toISOString();
const policy = { stoppedHours: 6, renotifyHours: 24 };

function host(name: string, over: Partial<HostRecord> = {}): HostRecord {
  return {
    v: 1, host: name, kind: 'host', at: ago(0.1), heartbeat: true, slack: 'ok', running: [], recent: [], alerts: [], notified: {},
    tick: { startedAt: ago(1.5), finishedAt: ago(1), ok: true, failures: 0, lastOkAt: ago(1) }, ...over,
  };
}
const finding = (over: Partial<Finding> = {}): Finding => ({ key: 'k', scope: 'host', severity: 'urgent', title: 'T', detail: 'D', action: 'A', since: ago(1), ...over });
const assessed = (...findings: Finding[]) => ({ at: ago(1), summary: 'Fine.', findings });
const ids = (records: HostRecord[], me: string) => toSend(allFindings(records, NOW, policy), records, me, NOW, policy).map((f) => f.id);
const work: WorkView = { open: 3, groomed: 1, epics: 0, needsWork: 1, ungroomed: 1, claimed: 0, held: 0, factoryPrs: [], otherPrs: 0 };
const page = (records: HostRecord[], w: WorkView | string = work) =>
  renderPage({ target: 'o/r', targetUrl: 'https://github.com/o/r', records, findings: allFindings(records, NOW, policy), work: w, by: 'a', now: NOW });

describe('what is wrong with a host', () => {
  const keys = (r: HostRecord) => hostFindings(r, NOW).map((f) => `${f.key}:${f.severity}`);

  it('a healthy one has nothing', () => expect(keys(host('a'))).toEqual([]));

  it('a silent one is a warning, and nothing else it last said is repeated', () => {
    expect(keys(host('a', { at: ago(2), diskFreePercent: 1 }))).toEqual(['silent:warning']);
  });

  it('one that only reports around its ticks is not expected in between', () => {
    expect(keys(host('github-actions', { at: ago(9), heartbeat: false }))).toEqual([]);
  });

  it('a full disk is urgent, a filling one is not', () => {
    expect(keys(host('a', { diskFreePercent: 2 }))).toEqual(['disk:urgent']);
    expect(keys(host('a', { diskFreePercent: 8 }))).toEqual(['disk:warning']);
  });

  it('a lost Claude login is urgent once it repeats; other failed passes are not', () => {
    const hf = { count: 2, since: ago(3), reason: 'Not logged in', login: true };
    expect(keys(host('a', { healthFailure: { ...hf, count: 1 } }))).toEqual([]);
    expect(keys(host('a', { healthFailure: hf }))).toEqual(['claude-login:urgent']);
    expect(keys(host('a', { healthFailure: { ...hf, count: 9, login: false } }))).toEqual(['health-failing:warning']);
  });

  it('a long tick is not overdue; no tick for hours is', () => {
    expect(keys(host('a', { tick: { startedAt: ago(8), failures: 0 } }))).toEqual([]);
    expect(keys(host('a', { tick: { startedAt: ago(8), finishedAt: ago(7), ok: true, failures: 0 } }))).toEqual(['tick-overdue:warning']);
  });
});

describe('the factory has stopped', () => {
  const stopped = (...records: HostRecord[]) => fleetFindings(records, NOW, policy).length > 0;
  const failing = { startedAt: ago(1), finishedAt: ago(1), ok: false, failures: 5, lastOkAt: ago(20) };

  it('only when no host anywhere has a working tick', () => {
    const dead = host('b', { at: ago(30), tick: { startedAt: ago(31), finishedAt: ago(30), ok: true, failures: 0, lastOkAt: ago(30) } });
    expect(stopped(host('a'), dead)).toBe(false);
    expect(stopped(dead)).toBe(true);
    expect(stopped(host('a', { tick: failing }), dead)).toBe(true);
  });

  it('a tick under way counts, unless the ones before it kept failing', () => {
    expect(stopped(host('a', { tick: { startedAt: ago(9), failures: 0, lastOkAt: ago(12) } }))).toBe(false);
    expect(stopped(host('a', { tick: { startedAt: ago(0.1), failures: 4, lastOkAt: ago(12) } }))).toBe(true);
  });

  it('a runner that died mid-tick stops counting once its start is old', () => {
    expect(stopped(host('github-actions', { heartbeat: false, at: ago(9), tick: { startedAt: ago(9), failures: 0 } }))).toBe(true);
  });

  it('a fleet that never had a tick is being set up', () => {
    const { tick: _, ...fresh } = host('a');
    expect(stopped(fresh)).toBe(false);
  });
});

describe('what Slack hears', () => {
  it('urgent findings with something to do, and nothing else', () => {
    const { action: _, ...idle } = finding({ key: 'idle' });
    expect(ids([host('a', { health: assessed(finding(), finding({ key: 'w', severity: 'warning' }), finding({ key: 'n', severity: 'note' }), idle) })], 'a')).toEqual(['a:k']);
  });

  it('once per problem across the fleet, until it has stood for renotifyHours', () => {
    const fleet = (told: number) => [host('a', { health: assessed(finding({ scope: 'fleet' })) }), host('b', { notified: { 'fleet:k': ago(told) } })];
    expect(ids(fleet(2), 'a')).toEqual([]);
    expect(ids(fleet(25), 'a')).toEqual(['fleet:k']);
  });

  it('from exactly one host, whichever of them reports', () => {
    const records = [host('a'), host('b', { health: assessed(finding()) }), host('c'), host('watch', { kind: 'watch' })];
    expect(records.map((r) => r.host).filter((h) => ids(records, h).length > 0)).toEqual(['b']);
  });

  it('from another host when its own has no working webhook, and from the watch when all are silent', () => {
    const f = allFindings([host('b', { health: assessed(finding()) })], NOW, policy)[0]!;
    expect(sender(f, [host('a'), host('b', { slack: 'none' })], NOW)).toBe('a');
    expect(sender(f, [host('a', { slack: 'failing' }), host('b', { slack: 'none' })], NOW)).toBe('a');
    expect(sender(f, [host('a', { slack: 'none' })], NOW)).toBeNull();
    const quiet = [host('a', { at: ago(10), tick: { startedAt: ago(11), finishedAt: ago(10), ok: true, failures: 0, lastOkAt: ago(10) } }), host('watch', { kind: 'watch' })];
    expect(ids(quiet, 'watch')).toEqual(['fleet:stopped']);
  });

  it('nothing from an assessment gone stale or a host gone silent', () => {
    expect(ids([host('a', { health: { ...assessed(finding()), at: ago(7) } })], 'a')).toEqual([]);
    expect(ids([host('a'), host('b', { at: ago(2), health: assessed(finding()) })], 'a')).toEqual([]);
  });

  it('escapes what Slack would read as markup', () => {
    const f = { ...finding({ title: '<!channel> & co' }), id: 'a:k', host: 'a', asOf: ago(0) };
    expect(slackMessage('o/r', [f], 'https://x/1')).toContain('&lt;!channel&gt; &amp; co');
  });
});

describe('an assessment', () => {
  const raw = (f: object) => ({ summary: 's', findings: [{ key: 'GH auth!', scope: 'host', severity: 'urgent', title: 't', detail: 'd', ...f }] });

  it('urgent with nothing to do is a warning', () => {
    expect(readAssessment(raw({}), ago(0))!.findings[0]).toMatchObject({ key: 'gh-auth', severity: 'warning' });
    expect(readAssessment(raw({ action: 'log in' }), ago(0))!.findings[0]!.severity).toBe('urgent');
  });

  it('a problem that is still there keeps the time it was first seen', () => {
    const first = readAssessment(raw({}), ago(4))!;
    expect(readAssessment(raw({}), ago(2), first)!.findings[0]!.since).toBe(ago(4));
  });

  it('anything else is no assessment', () => {
    for (const bad of [null, undefined, 'fine', {}, { summary: 's' }, { findings: [] }]) expect(readAssessment(bad, ago(0))).toBeNull();
  });
});

describe('secrets', () => {
  it('neither a known value nor the shape of one survives, however deep', () => {
    const secrets = secretValues({ GH_TOKEN: 'plain-looking-value', MY_CRED: 'another-value', FACTORY_GH_APP_PRIVATE_KEY_PATH: '/home/me/app.pem', PATH: '/usr/bin:/bin' }, ['MY_CRED']);
    expect(secrets).toEqual(['plain-looking-value', 'another-value']);
    const out = JSON.stringify(redact({ a: ['x plain-looking-value y'], b: { c: 'ghs_abcdefghijklmnopqrstuvwxyz and https://hooks.slack.com/services/T/B/x' }, n: 3 }, secrets));
    expect(out).toBe('{"a":["x [redacted] y"],"b":{"c":"[redacted] and [redacted]"},"n":3}');
  });
});

describe('the page', () => {
  it('a record comes back from its comment as it went in, whatever is in it', () => {
    const r = host('a', { health: assessed(finding({ detail: 'ends --> here <!-- and "there"' })) });
    expect(recordComment(r).match(/-->/g)).toHaveLength(1);
    expect(parseRecord(recordComment(r))).toEqual(r);
  });

  it('a record from an older engine still renders; a broken one is ignored', () => {
    const old = parseRecord(`<!-- factory-status:host {"v":1,"host":"a","at":"${ago(0)}"} -->`)!;
    expect(page([old])).toContain('**a**');
    expect(parseRecord('<!-- factory-status:host {"v":1,"host":} -->')).toBeNull();
    expect(parseRecord('nice page!')).toBeNull();
  });

  it('text from logs cannot notify, back-link, or break a table', () => {
    const s = md('ask @sam about #12 | see https://github.com/o/r/pull/3\n<img src=x>');
    expect(s).not.toMatch(/@sam|#12|\/\/github\.com|\n|<img|[^\\]\|/);
    const p = page([host('a', { recent: [{ at: ago(1), text: 'PR 3 merged', url: 'https://github.com/o/r/pull/3' }] })]);
    expect(p).not.toContain('](https://github.com/');
  });

  it('leads with what needs a person, and says when nothing does', () => {
    expect(page([host('a')])).toContain('🟢 **Working**');
    const { tick: _, ...fresh } = host('a');
    expect(page([host('a', { at: ago(3) })])).toContain('No host is reporting');
    expect(page([fresh])).toContain('No host has run a tick yet');
    expect(page([host('a'), host('b', { at: ago(3) })])).toContain('🟡');
    const p = page([host('a', { health: assessed(finding({ title: 'Down' })) })]);
    expect(p).toContain('🔴 **1 thing(s) need a person now**');
    expect(p.indexOf('Down')).toBeLessThan(p.indexOf('## Hosts'));
  });

  it('a backlog that cannot be read costs that section only', () => {
    expect(page([host('a')], 'HTTP 502')).toMatch(/## Hosts[\s\S]*Could not be read: HTTP 502/);
  });

  it('stays inside what GitHub holds', () => {
    const long = Array.from({ length: 12 }, (_, i) => finding({ key: `k${i}`, detail: 'x'.repeat(800) }));
    const many = Array.from({ length: 20 }, (_, i) => host(`h${i}`, { health: assessed(...long) }));
    expect(page(many).length).toBeLessThan(65_536);
  });

  it('two runners recording one merge show it once, and a retired host drops off', () => {
    const recent = [{ at: ago(1), text: 'PR 3 merged', url: 'https://github.com/o/r/pull/3' }];
    expect(page([host('a', { recent }), host('b', { recent })]).match(/PR 3 merged/g)).toHaveLength(1);
    expect(currentRecords([host('a'), host('old', { at: ago(24 * 15) })], NOW).map((r) => r.host)).toEqual(['a']);
  });
});

describe('what a host did lately', () => {
  it('a line for each run and one for all the grooms, the last day only', () => {
    const base = { worker: 'w', model: null, agentId: 'x', usage: null, durationMs: 1, startedAt: ago(3) };
    const rows = [
      { ...base, type: 'groom', taskId: 't', issueNumber: 1, issueTitle: '', verdict: 'groomed', regroom: false, hadNotes: false, finishedAt: ago(2) },
      { ...base, type: 'groom', taskId: 't', issueNumber: 2, issueTitle: '', verdict: 'needs-work', regroom: false, hadNotes: false, finishedAt: ago(2) },
      { ...base, type: 'run', taskId: 't', issueNumber: 3, issueTitle: 'Fix it', outcome: 'pr-opened', prUrl: 'https://github.com/o/r/pull/9', finishedAt: ago(1) },
      { ...base, type: 'run', taskId: 't', issueNumber: 4, issueTitle: 'Old', outcome: 'no-pr', prUrl: null, finishedAt: ago(30) },
    ] as TelemetryRecord[];
    expect(recentWork(rows, NOW).map((r) => r.text)).toEqual(['Built issue 3, Fix it: PR 9', 'Groomed 2 issue(s): 1 groomed, 1 needs-work']);
  });

  it('reads the file alert.sh writes', () => {
    const alerts = recentAlerts(`\n## ${ago(30)} — Factory: old\nx\n\n## ${ago(2)} — Factory: Factory: gh auth\nIt broke.\nTwice.\n`, NOW);
    expect(alerts).toEqual([{ at: ago(2), title: 'gh auth', detail: 'It broke. Twice.' }]);
  });
});
