import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MuseCodeWorker, isMuseModel, museMachineNote, parseMuseUsage, reasoningEffortOf, turnDurationMsOf, turnStatus, turnTerminalOf, usageFromMuse,
  type MuseClientLike, type MuseRunResultLike, type MuseSessionLike,
} from '../src/museCodeWorker.ts';

const REPO_URL = 'https://github.com/o/r';

/** A canned turn result: completed, with a PR URL and token usage. */
function finishedResult(text: string): MuseRunResultLike {
  return {
    outcome: { kind: 'completed', params: { terminal: 'completed', durationMs: 1234 } },
    finalText: text,
    usage: { inputTokens: 10, outputTokens: 20, cacheReadTokens: 5 },
  };
}

describe('usageFromMuse', () => {
  it('maps the turn usage without double-counting the SDK cachedTokens', () => {
    expect(usageFromMuse({ inputTokens: 100, outputTokens: 50, cacheReadTokens: 10, cacheWriteTokens: 5 })).toEqual({
      inputTokens: 100, outputTokens: 50, cacheWriteTokens: 5, cacheReadTokens: 10, totalTokens: 165,
    });
    expect(usageFromMuse({ inputTokens: 7, outputTokens: 3 })).toEqual({
      inputTokens: 7, outputTokens: 3, cacheWriteTokens: 0, cacheReadTokens: 0, totalTokens: 10,
    });
  });
});

describe('turnStatus', () => {
  it('reads the terminal off a completed turn', () => {
    expect(turnStatus(finishedResult('done'))).toEqual({ status: 'FINISHED' });
    expect(turnStatus({ outcome: { kind: 'completed', params: { terminal: 'failed' } }, finalText: '' })).toEqual({ status: 'ERROR', reason: 'turn ended failed' });
    expect(turnStatus({ outcome: { kind: 'completed', params: { terminal: 'cancelled' } }, finalText: '' })).toEqual({ status: 'CANCELLED', reason: 'turn cancelled' });
  });

  it('an unqueued turn was cancelled; a terminal-less one is an error', () => {
    expect(turnStatus({ outcome: { kind: 'unqueued', params: {} }, finalText: undefined })).toEqual({ status: 'CANCELLED', reason: 'turn was unqueued before it ran' });
    expect(turnStatus({ outcome: { kind: 'terminalUnknown' }, finalText: undefined })).toEqual({ status: 'ERROR', reason: 'turn ended without a terminal (terminalUnknown)' });
  });

  it('turnTerminalOf and turnDurationMsOf read the params, or nothing', () => {
    expect(turnTerminalOf({ kind: 'completed', params: { terminal: 'failed' } })).toBe('failed');
    expect(turnTerminalOf({ kind: 'unqueued', params: {} })).toBeUndefined();
    expect(turnDurationMsOf({ kind: 'completed', params: { durationMs: 1234 } })).toBe(1234);
    expect(turnDurationMsOf({ kind: 'terminalUnknown' })).toBeUndefined();
  });
});

describe('reasoningEffortOf', () => {
  it('maps effort and reasoning_effort; drops what the SDK has no word for', () => {
    expect(reasoningEffortOf({ id: 'm', params: { effort: 'medium' } })).toBe('medium');
    expect(reasoningEffortOf({ id: 'm', params: { reasoning_effort: 'high' } })).toBe('high');
    expect(reasoningEffortOf({ id: 'm', params: { effort: 'turbo' } })).toBeUndefined();
    expect(reasoningEffortOf({ id: 'm', params: { thinking: 'true' } })).toBeUndefined();
    expect(reasoningEffortOf(null)).toBeUndefined();
  });
});

describe('isMuseModel', () => {
  it('knows Muse catalog ids from the models other runtimes run', () => {
    expect(isMuseModel({ id: 'muse-spark-1.3' })).toBe(true);
    expect(isMuseModel({ id: 'claude-opus-5-5', params: { effort: 'medium' } })).toBe(false);
    expect(isMuseModel({ id: 'grok-4.7' })).toBe(false);
    expect(isMuseModel(null)).toBe(false);
  });
});

describe('museMachineNote', () => {
  it('tells a PR run to push and open the PR with gh', () => {
    const note = museMachineNote({ repoUrl: REPO_URL, ref: 'abc123', branch: 'factory/123-fix-the-thing-abcdef01', pushOnly: false });
    expect(note).toContain('factory/123-fix-the-thing-abcdef01');
    expect(note).toContain('gh pr create');
  });

  it('tells a read-only session to change nothing', () => {
    const note = museMachineNote({ repoUrl: REPO_URL, ref: 'abc123', branch: null });
    expect(note).toContain('makes no changes to the repository');
    expect(note).not.toContain('gh pr create');
  });

  it('tells a handback to stay on the PR branch', () => {
    const note = museMachineNote({ repoUrl: REPO_URL, ref: null, branch: 'fix-branch', prUrl: 'https://github.com/o/r/pull/9' });
    expect(note).toContain('the head of https://github.com/o/r/pull/9');
    expect(note).toContain('Do not open another PR');
  });
});

describe('MuseCodeWorker with a fake SDK host', () => {
  // The worker clones the target repo; the clone source is a temp repo on
  // disk, reached through git's insteadOf so no network is involved.
  let source: string;
  let workRoot: string;
  let head: string;
  const envKeys = ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'GIT_CONFIG_KEY_1', 'GIT_CONFIG_VALUE_1', 'GIT_CONFIG_KEY_2', 'GIT_CONFIG_VALUE_2', 'META_API_KEY'];
  const savedEnv = new Map<string, string | undefined>();

  function git(args: string[], cwd: string): string {
    return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  }

  beforeEach(() => {
    for (const k of envKeys) savedEnv.set(k, process.env[k]);
    source = mkdtempSync(resolve(tmpdir(), 'factory-muse-source-'));
    workRoot = mkdtempSync(resolve(tmpdir(), 'factory-muse-work-'));
    git(['init', '-b', 'main'], source);
    writeFileSync(resolve(source, 'README.md'), '# r\n');
    git(['-c', 'user.name=Tester', '-c', 'user.email=t@example.com', 'add', '.'], source);
    git(['-c', 'user.name=Tester', '-c', 'user.email=t@example.com', 'commit', '-m', 'init'], source);
    head = git(['rev-parse', 'HEAD'], source);
    // Clone https://github.com/o/r from the temp repo, and answer the
    // worker's identity read without touching `gh`.
    process.env['GIT_CONFIG_COUNT'] = '3';
    process.env['GIT_CONFIG_KEY_0'] = `url.${source}.insteadOf`;
    process.env['GIT_CONFIG_VALUE_0'] = 'https://github.com/o/r';
    process.env['GIT_CONFIG_KEY_1'] = 'user.name';
    process.env['GIT_CONFIG_VALUE_1'] = 'Tester';
    process.env['GIT_CONFIG_KEY_2'] = 'user.email';
    process.env['GIT_CONFIG_VALUE_2'] = 't@example.com';
  });

  afterEach(() => {
    for (const k of envKeys) {
      const v = savedEnv.get(k);
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });

  /** A fake SDK host whose turns the test drives with deferreds. */
  function fakeHost(behaviors: ((input: string, signal?: AbortSignal) => Promise<MuseRunResultLike>)[]) {
    const runs: { input: string; signal: AbortSignal | undefined }[] = [];
    const queue = [...behaviors];
    const last = behaviors[behaviors.length - 1]!;
    let closes = 0;
    const session: MuseSessionLike = {
      sessionId: 'sess-1',
      run(input: string, options?: { signal?: AbortSignal }) {
        const behavior = queue.shift() ?? last;
        runs.push({ input, signal: options?.signal });
        return behavior(input, options?.signal);
      },
    };
    const client: MuseClientLike = {
      async startSession() { return session; },
      async close() { closes += 1; },
    };
    return { client, runs, closes: () => closes };
  }

  function worker(spawnClient: (bin: string) => Promise<MuseClientLike>, maxRunMinutes = 90) {
    return new MuseCodeWorker({
      bin: 'muse',
      repoUrl: REPO_URL,
      startingRef: head,
      model: null,
      maxRunMinutes,
      workRoot,
      ghToken: null,
      spawnClient,
    });
  }

  it('start kicks the first turn off without awaiting it; awaitResult reads the PR and the usage', async () => {
    let resolveTurn!: (r: MuseRunResultLike) => void;
    const turn = new Promise<MuseRunResultLike>((res) => { resolveTurn = res; });
    const host = fakeHost([() => turn]);
    const w = worker(async () => host.client);
    const handle = await w.start('Do the thing', { autoCreatePR: true, name: 'factory: #123 Fix the thing' });
    expect(host.runs).toHaveLength(1);
    expect(host.runs[0]!.input).toContain('Do the thing');
    expect(host.runs[0]!.input).toContain('local clone of https://github.com/o/r');
    const awaiting = w.awaitResult(handle);
    resolveTurn(finishedResult('Done. See https://github.com/o/r/pull/7'));
    const result = await awaiting;
    expect(result.status).toBe('FINISHED');
    expect(result.prUrl).toBe('https://github.com/o/r/pull/7');
    expect(result.branch).toMatch(/^factory\/123-fix-the-thing-[0-9a-f]{8}$/);
    expect(result.durationMs).toBe(1234);
    expect(await w.usage(handle.agentId)).toEqual({
      inputTokens: 10, outputTokens: 20, cacheWriteTokens: 0, cacheReadTokens: 5, totalTokens: 35,
    });
  });

  it('with GitHub App auth, keeps the token in a 0600 file the clone\'s credential helper reads', async () => {
    const machineRoot = mkdtempSync(resolve(tmpdir(), 'factory-muse-machine-'));
    let minted = 0;
    const host = fakeHost([async () => finishedResult('Done. See https://github.com/o/r/pull/8')]);
    const w = new MuseCodeWorker({
      bin: 'muse', repoUrl: REPO_URL, startingRef: head, model: null, maxRunMinutes: 90, workRoot, machineRoot,
      ghToken: 'ghs_first',
      resolveGhToken: async () => `ghs_fresh_${++minted}`,
      spawnClient: async () => host.client,
    });
    const handle = await w.start('Do the thing', { autoCreatePR: true, name: 'factory: #124 Token' });
    const tokenFile = resolve(machineRoot, 'gh-token');
    expect(readFileSync(tokenFile, 'utf8')).toBe('ghs_fresh_1');
    expect(statSync(tokenFile).mode & 0o777).toBe(0o600);
    const helper = git(['config', 'credential.helper'], resolve(workRoot, handle.agentId));
    expect(helper).toContain(tokenFile);
    expect((await w.awaitResult(handle)).prUrl).toBe('https://github.com/o/r/pull/8');
  });

  it('a run whose phase names a model Muse does not serve runs the worker\'s own', async () => {
    const host = fakeHost([async () => finishedResult('Reviewed.')]);
    const models: string[] = [];
    const client: MuseClientLike = {
      async startSession() {
        const s = await host.client.startSession({ workspaceRoot: workRoot });
        return { ...s, run: s.run.bind(s), async setModel(sel: { modelId: string }) { models.push(sel.modelId); } };
      },
      close: host.client.close,
    };
    const logs: string[] = [];
    const w = new MuseCodeWorker({
      bin: 'muse', repoUrl: REPO_URL, startingRef: head, model: { id: 'muse-spark-1.3', params: { effort: 'high' } },
      maxRunMinutes: 90, workRoot, ghToken: null, spawnClient: async () => client, log: (m) => logs.push(m),
    });
    await w.start('Review it', { name: 'review #9', model: { id: 'claude-opus-5-5', params: { effort: 'medium' } } });
    await w.start('Groom it', { name: 'groom #10', model: { id: 'muse-ember-1.1' } });
    expect(models).toEqual(['muse-spark-1.3', 'muse-ember-1.1']);
    expect(logs.some((l) => l.includes('review #9 names claude-opus-5-5') && l.includes('running muse-spark-1.3'))).toBe(true);
  });

  it('no session starts while the Meta account\'s usage window is full; it waits for the reset', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
    try {
      const host = fakeHost([async () => finishedResult('VERDICT: ready'), async () => finishedResult('VERDICT: ready')]);
      const now = Date.now();
      const reads: number[] = [];
      const usage = [
        [{ name: 'five-hour', utilization: 104, resetsAt: now + 60 * 60_000 }, { name: 'weekly', utilization: 34, resetsAt: now + 6 * 86_400_000 }],
        [{ name: 'five-hour', utilization: 0, resetsAt: now + 5 * 60 * 60_000 }, { name: 'weekly', utilization: 34, resetsAt: now + 6 * 86_400_000 }],
      ];
      const logs: string[] = [];
      delete process.env['META_API_KEY'];
      const w = new MuseCodeWorker({
        bin: 'muse', repoUrl: REPO_URL, startingRef: head, model: null, maxRunMinutes: 90, workRoot, ghToken: null,
        spawnClient: async () => host.client, log: (m) => logs.push(m), pauseAtUsagePercent: 90,
        readUsage: async () => { reads.push(Date.now()); return usage[Math.min(reads.length - 1, 1)]!; },
      });
      let started = false;
      const groom = w.start('Groom it', { name: 'factory-groom: #1' }).then((h) => { started = true; return h; });
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      expect(started).toBe(false);
      expect(logs.some((l) => /five-hour 104% \(pausing at 90%\): no session starts until/.test(l))).toBe(true);
      await vi.advanceTimersByTimeAsync(31 * 60_000);
      expect((await w.awaitResult(await groom)).status).toBe('FINISHED');
      expect(reads).toHaveLength(2);
      expect(reads[1]! - now).toBeGreaterThanOrEqual(61 * 60_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads muse usage --json as windows', () => {
    expect(parseMuseUsage({ schemaVersion: 1, allowance: { tier: 'Muse Code Everyday Usage', window: { usedPercent: 104, resetsAtMs: 1797848205000 }, weekly: { usedPercent: 34, resetsAtMs: 1798416000000 } } }))
      .toEqual([{ name: 'five-hour', utilization: 104, resetsAt: 1797848205000 }, { name: 'weekly', utilization: 34, resetsAt: 1798416000000 }]);
    expect(parseMuseUsage({ allowance: null, reason: 'not logged in' })).toBeNull();
    expect(parseMuseUsage({ allowance: { tier: 'x' } })).toBeNull();
  });

  it('a read-only session\'s host closes when its turn ends; close() ends any still open', async () => {
    const host = fakeHost([async () => finishedResult('VERDICT: ready')]);
    const w = worker(async () => host.client);
    const groom = await w.start('Groom it', { name: 'factory-groom: #1' });
    const result = await w.awaitResult(groom);
    expect(result.status).toBe('FINISHED');
    expect(host.closes()).toBe(1);
    expect(await w.usage(groom.agentId)).toBeDefined();
    await expect(w.continueRun(groom, 'more')).rejects.toThrow(/read-only/);
    await w.done(groom);
    expect(host.closes()).toBe(1);

    const build = await w.start('Build it', { autoCreatePR: true, name: 'factory: #2 Build' });
    await w.awaitResult(build);
    expect(host.closes()).toBe(1);
    await w.close();
    expect(host.closes()).toBe(2);
  });

  it('a run that never ends gets one wrap-up turn, then reports overBudget', async () => {
    const hanging = (_input: string, signal?: AbortSignal) => new Promise<MuseRunResultLike>((_res, rej) => {
      signal?.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')));
    });
    const host = fakeHost([
      hanging,
      async () => finishedResult('Wrapped up. See https://github.com/o/r/pull/8'),
    ]);
    const w = worker(async () => host.client, 0.001); // ~60ms budget
    const handle = await w.start('Do the thing', { autoCreatePR: true, name: 'factory: #123 Fix the thing' });
    const result = await w.awaitResult(handle);
    expect(result.status).toBe('FINISHED');
    expect(result.overBudget).toBe(true);
    expect(result.prUrl).toBe('https://github.com/o/r/pull/8');
    expect(host.runs).toHaveLength(2);
    expect(host.runs[1]!.input).toContain('Your time budget has run out');
  });

  it('cancel aborts the turn', async () => {
    const hanging = (_input: string, signal?: AbortSignal) => new Promise<MuseRunResultLike>((_res, rej) => {
      signal?.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')));
    });
    const host = fakeHost([hanging]);
    const w = worker(async () => host.client);
    const handle = await w.start('Do the thing', { autoCreatePR: false });
    await w.cancel(handle);
    await expect(w.awaitResult(handle)).rejects.toThrow();
  });

  it('check proves the host starts and says which auth pays', async () => {
    const host = fakeHost([async () => finishedResult('')]);
    process.env['META_API_KEY'] = 'test-key';
    const w = worker(async () => host.client);
    await expect(w.check()).resolves.toMatch(/META_API_KEY is set, so runs are billed to that API key's team/);
    expect(host.closes()).toBe(1);

    delete process.env['META_API_KEY'];
    const loggedOut = new MuseCodeWorker({
      bin: 'muse', repoUrl: REPO_URL, startingRef: head, model: null, maxRunMinutes: 90, workRoot, ghToken: null,
      spawnClient: async () => host.client, readAccount: async () => null,
    });
    await expect(loggedOut.check()).rejects.toThrow(/no Meta account is logged in/);

    const accounts: string[] = [];
    const loggedIn = new MuseCodeWorker({
      bin: 'muse', repoUrl: REPO_URL, startingRef: head, model: null, maxRunMinutes: 90, workRoot, ghToken: null,
      spawnClient: async () => host.client,
      readAccount: async (bin) => { accounts.push(bin); return 'Muse Pro: 61% of this month left'; },
    });
    await expect(loggedIn.check()).resolves.toMatch(/Meta account logged in, so runs spend its subscription \(Muse Pro: 61% of this month left\)/);
    expect(accounts).toEqual(['muse']);

    const broken = worker(async () => { throw new Error('spawn ENOENT'); });
    process.env['META_API_KEY'] = 'test-key';
    await expect(broken.check()).rejects.toThrow(/not runnable as "muse serve"/);
  });
});
