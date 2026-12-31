import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig, type FactoryConfig } from '../src/config.ts';
import { parseRecord, type HostRecord } from '../src/fleet.ts';
import { beginTick, checksOf, endTick, gatherRecord, healthPrompt, hostName, publish, recordHealth, withLock, type LocalState, type PageStore } from '../src/report.ts';

const work = async () => ({ open: 0, groomed: 0, epics: 0, needsWork: 0, ungroomed: 0, claimed: 0, held: 0, factoryPrs: [], otherPrs: 0 });
const NOW = Date.parse('2026-12-29T12:00:00Z');
const HOUR = 3_600_000;

function deployment(status: object = { repo: 'o/ops' }): FactoryConfig {
  const dir = mkdtempSync(resolve(tmpdir(), 'factory-status-'));
  writeFileSync(resolve(dir, 'factory.config.json'), JSON.stringify({
    repo: { owner: 'o', name: 'r', url: 'https://github.com/o/r' },
    worker: { kind: 'cursor', model: null, pollIntervalSeconds: 30, maxRunMinutes: 90 },
    labels: { factoryPr: 'factory', issueInProgress: 'factory:wip', groomed: 'factory:groomed', needsWork: 'factory:needs-work' },
    groom: { maxPerTick: 5, principlesFile: 'p.md' }, status,
  }));
  return loadConfig(dir);
}
const machine = (): LocalState => ({ dir: resolve(mkdtempSync(resolve(tmpdir(), 'factory-host-')), 'status') });

/** A page in memory, as GitHub would hold it. */
class FakePage implements PageStore {
  body: string | null = null;
  comments = new Map<number, string>();
  down = false;
  failWrites = false;
  async load() {
    if (this.down) throw new Error('HTTP 401');
    if (this.body === null) return null;
    return { url: 'https://github.com/o/ops/issues/1', issue: 1, records: [...this.comments].map(([id, c]) => ({ id, record: parseRecord(c)! })) };
  }
  async create(body: string) { this.body = body; return { url: 'https://github.com/o/ops/issues/1', issue: 1 }; }
  async saveRecord(_: number, id: number | null, body: string) {
    if (this.failWrites) throw new Error('HTTP 502');
    this.comments.set(id ?? this.comments.size + 1, body);
  }
  async saveBody(_: number, body: string) { this.body = body; }
  records(): HostRecord[] { return [...this.comments.values()].map((c) => parseRecord(c)!); }
}

const urgent = (scope: 'host' | 'fleet' = 'host') => ({
  at: new Date(NOW).toISOString(), summary: 's',
  findings: [{ key: 'burning', scope, severity: 'urgent' as const, title: 'Burning money', detail: 'd', action: 'stop it', since: new Date(NOW).toISOString() }],
});

describe('reporting', () => {
  let page: FakePage;
  let sent: string[];
  const config = deployment();
  const as = (name: string, s: LocalState, now = NOW, opts: { watch?: boolean; heartbeat?: boolean } = { heartbeat: true }, slack = async (t: string) => { sent.push(t); }) => {
    vi.stubEnv('FACTORY_HOST', name);
    return publish(config, s, { page, work, slack, log: () => {}, now }, opts);
  };
  beforeEach(() => { page = new FakePage(); sent = []; vi.stubEnv('FACTORY_SLACK_WEBHOOK_URL', 'https://hooks.slack.com/services/T/B/secret'); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('makes the page once, then each host edits its own comment and draws everyone', async () => {
    const [a, b] = [machine(), machine()];
    await as('a', a); await as('b', b); await as('a', a, NOW + 60_000);
    expect(page.records().map((r) => r.host)).toEqual(['a', 'b']);
    expect(page.body).toMatch(/\*\*a\*\*[\s\S]*\*\*b\*\*/);
    expect(sent).toEqual([]);
  });

  it('tells Slack of an urgent finding once, however many hosts see it and however often', async () => {
    const [a, b] = [machine(), machine()];
    recordHealth(a, urgent('fleet')); recordHealth(b, urgent('fleet'));
    for (const t of [0, 1, 2]) { await as('a', a, NOW + t * 60_000); await as('b', b, NOW + t * 60_000); }
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('Burning money');
    expect(sent[0]).toContain('https://github.com/o/ops/issues/1');
  });

  it('does not repeat itself when the page could not be written after sending', async () => {
    const a = machine();
    recordHealth(a, urgent());
    page.failWrites = true;
    await expect(as('a', a)).rejects.toThrow('502');
    page.failWrites = false;
    await as('a', a, NOW + 60_000);
    expect(sent).toHaveLength(1);
  });

  it('a refused message is tried again, and the page says Slack is failing', async () => {
    const a = machine();
    recordHealth(a, urgent());
    await as('a', a, NOW, {}, async () => { throw new Error('Slack answered 404'); });
    expect(page.records()[0]!.slack).toBe('failing');
    expect(page.body).toContain('cannot post to Slack');
    await as('a', a, NOW + 60_000);
    expect(sent).toHaveLength(1);
    expect(page.records()[0]!.slack).toBe('ok');
  });

  it('with GitHub out of reach it still sends what it knows of itself, and hours later that it is cut off', async () => {
    const a = machine();
    recordHealth(a, urgent());
    page.down = true;
    await expect(as('a', a)).rejects.toThrow('401');
    await expect(as('a', a, NOW + HOUR)).rejects.toThrow('401');
    expect(sent).toHaveLength(1);
    await expect(as('a', a, NOW + 7 * HOUR)).rejects.toThrow('401');
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain('cannot reach its status page');
  });

  it('the watch reports a fleet gone quiet, and remembers without a disk of its own', async () => {
    const a = machine();
    beginTick(a, new Date(NOW - HOUR)); endTick(a, null, new Date(NOW));
    await as('a', a);
    await as('x', machine(), NOW + 2 * HOUR, { watch: true });
    expect(sent).toEqual([]);
    await as('x', machine(), NOW + 8 * HOUR, { watch: true });
    await as('x', machine(), NOW + 9 * HOUR, { watch: true });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('The factory has stopped');
    expect(page.body).not.toContain('**watch**');
  });

  it('nothing secret reaches the page', async () => {
    vi.stubEnv('GH_TOKEN', 'not-a-known-shape');
    const a = machine();
    beginTick(a); endTick(a, 'push to https://x:not-a-known-shape@github.com failed');
    await as('a', a);
    expect(page.body! + [...page.comments.values()].join()).not.toMatch(/not-a-known-shape|hooks\.slack/);
  });
});

describe('a tick', () => {
  it('counts failures in a row, and one that died without saying so is one of them', () => {
    const s = machine();
    const state = () => gatherRecord(deployment(), s, { now: Date.now() }).tick!;
    beginTick(s); endTick(s, 'boom');
    expect(state()).toMatchObject({ ok: false, failures: 1, error: 'boom' });
    // A pid no process has.
    writeFileSync(resolve(s.dir, 'tick.json'), JSON.stringify({ startedAt: new Date().toISOString(), pid: 2 ** 30, failures: 1 }));
    expect(state()).toMatchObject({ ok: false, failures: 2 });
    beginTick(s);
    expect(state()).toMatchObject({ failures: 2 });
    expect(state().finishedAt).toBeUndefined();
    endTick(s, null);
    expect(state()).toMatchObject({ ok: true, failures: 0 });
  });
});

describe('a health pass that fails', () => {
  it('keeps the last assessment, counts, and tells a lost login from the rest', () => {
    const s = machine();
    const file = () => JSON.parse(readFileSync(resolve(s.dir, 'health.json'), 'utf8'));
    recordHealth(s, urgent());
    recordHealth(s, { failed: 'You have hit your weekly limit' });
    expect(file()).toMatchObject({ last: { summary: 's' }, failure: { count: 1, login: false } });
    recordHealth(s, { failed: 'Not logged in · Please run /login' });
    expect(file().failure).toMatchObject({ count: 2, login: true });
    recordHealth(s, urgent());
    expect(file().failure).toBeUndefined();
  });

  it('the prompt has a value for every blank in it', () => {
    const template = readFileSync(resolve(import.meta.dirname, '../contrib/status/prompt.md'), 'utf8');
    const fill = Object.fromEntries(['HOST', 'TARGET', 'TELEMETRY', 'NOW', 'FACTS', 'PREVIOUS', 'OTHERS'].map((k) => [k, 'x']));
    expect(healthPrompt(template, fill)).not.toContain('{{');
  });
});

describe('odds and ends', () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it('a lock is one holder at a time, and a dead holder does not keep it', async () => {
    const s = machine();
    const inner = await withLock(s, 'l', 0, () => withLock(s, 'l', 0, async () => 'in'));
    expect(inner).toBeNull();
    writeFileSync(resolve(s.dir, '.l.lock'), String(2 ** 30));
    expect(await withLock(s, 'l', 0, async () => 'in')).toBe('in');
  });

  it('names the host: as told, else Actions, else the machine without its domain', () => {
    expect(hostName({ FACTORY_HOST: 'x', GITHUB_ACTIONS: 'true' })).toBe('x');
    expect(hostName({ GITHUB_ACTIONS: 'true' })).toBe('github-actions');
    expect(hostName({})).not.toContain('.');
  });

  it('reads checks as GitHub rolls them up', () => {
    const run = (conclusion: string | null, status = 'COMPLETED') => ({ status, conclusion });
    expect(checksOf([])).toBe('none');
    expect(checksOf([run('SUCCESS'), run('SKIPPED'), { state: 'SUCCESS' }])).toBe('green');
    expect(checksOf([run('SUCCESS'), run('', 'IN_PROGRESS')])).toBe('running');
    expect(checksOf([run('FAILURE'), run('', 'QUEUED')])).toBe('red');
  });

  it('is off by default, and refuses a config that cannot work', () => {
    expect(deployment(undefined as never).status).toMatchObject({ public: false, stoppedHours: 6, renotifyHours: 24, health: { enabled: true, maxMinutes: 20 } });
    expect(() => deployment({ repo: 'https://github.com/o/ops' })).toThrow(/status\.repo/);
    expect(() => deployment({ repo: 'o/ops', stoppedHours: 0 })).toThrow(/stoppedHours/);
    expect(() => deployment({ repo: 'o/ops', health: { model: 'nope' } })).toThrow(/status\.health\.model/);
  });
});
