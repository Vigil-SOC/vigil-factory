import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClaimComment } from '../src/claims.ts';
import type { LabelHistory } from '../src/github.ts';
import type { Task } from '../src/types.ts';

// GitHub as the claim sees it: one issue's labels and its comments, numbered as
// posted. Every call yields first, so two claims at once interleave.
const WIP = 'factory:wip';
const GROOMING = 'factory:grooming';
let labels: Set<string>;
let labelledAt: Record<string, string>;
let comments: ClaimComment[];
let open: boolean;
let nextId: number;
let labelFails: boolean;
const tick = () => new Promise((r) => setImmediate(r));

vi.mock('../src/github.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/github.ts')>()),
  ensureLabel: async () => {},
  trustedAuthors: async () => new Set(['bot[bot]']),
  labelHistory: async (_repo: string, issues: number[]) => {
    await tick();
    return new Map<number, LabelHistory>(issues.map((n) => [n, { open, labels: [...labels], labelledAt: { ...labelledAt } }]));
  },
  addIssueLabels: async (_repo: string, _n: number, add: string[]) => {
    await tick();
    if (labelFails) throw new Error('HTTP 502');
    for (const l of add) labels.add(l);
  },
  removeIssueLabels: async (_repo: string, _n: number, remove: string[]) => { for (const l of remove) labels.delete(l); },
  postClaim: async (_repo: string, _n: number, body: string) => {
    await tick();
    comments.push({ id: nextId++, login: 'bot[bot]', body, createdAt: new Date().toISOString() });
    return nextId - 1;
  },
  commentsSince: async () => { await tick(); return [...comments]; },
  deleteComment: async (_repo: string, id: number) => { comments = comments.filter((c) => c.id !== id); },
}));

const { GitHubIssueSource } = await import('../src/workSource.ts');
const { claimBody } = await import('../src/claims.ts');

const config = { repo: { owner: 'o', name: 'r', url: '' }, labels: { issueInProgress: WIP, grooming: GROOMING }, identity: { operator: 'alice' }, staleRunHours: 24 };
const runner = () => new GitHubIssueSource(config as never);
const task = (over: Partial<Task> = {}): Task => ({ id: 'o/r#42', issueNumber: 42, title: 't', body: '', comments: [], labels: [], assignees: [], url: '', ...over });
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

beforeEach(() => { labels = new Set(); labelledAt = {}; comments = []; open = true; nextId = 1; labelFails = false; });

describe('claiming an issue', () => {
  it('two runners claiming at once: exactly one gets it, and the loser leaves nothing behind', async () => {
    const [a, b] = [runner(), runner()];
    const won = await Promise.all([a.claim(task()), b.claim(task())]);
    expect(won.filter(Boolean)).toHaveLength(1);
    expect(comments).toHaveLength(1);
    expect(labels).toEqual(new Set([WIP]));
    expect([a.claimId(task()), b.claimId(task())].filter((id) => id !== undefined)).toEqual([comments[0]!.id]);
  });

  it('holds with its label stripped mid-build', async () => {
    const a = runner();
    expect(await a.claim(task())).toBe(true);
    labels.delete(WIP);
    expect(await runner().claim(task())).toBe(false);
    expect(comments).toHaveLength(1);
  });

  it('refuses an issue labelled since the snapshot, and one that has closed, without a comment', async () => {
    labels.add(WIP);
    expect(await runner().claim(task())).toBe(false);
    labels.clear();
    open = false;
    expect(await runner().claim(task())).toBe(false);
    expect(nextId).toBe(1);
  });

  it('is free again once released, and once a dead runner\'s claim is past staleRunHours', async () => {
    const a = runner();
    await a.claim(task());
    await a.markFinished(task());
    expect(comments).toEqual([]);
    expect(labels.size).toBe(0);
    comments.push({ id: nextId++, login: 'bot[bot]', body: claimBody(null), createdAt: ago(25 * 3_600_000) });
    expect(await runner().claim(task())).toBe(true);
  });

  it('ignores a claim from someone untrusted, and one only quoted in a comment', async () => {
    comments.push({ id: nextId++, login: 'stranger', body: claimBody(null), createdAt: ago(1000) });
    comments.push({ id: nextId++, login: 'bot[bot]', body: `> ${claimBody(null)}`, createdAt: ago(1000) });
    expect(await runner().claim(task())).toBe(true);
  });

  it('handed to its PR, drops the comment and keeps the label', async () => {
    const a = runner();
    await a.claim(task());
    await a.handToPr(task());
    expect(comments).toEqual([]);
    expect(labels).toEqual(new Set([WIP]));
  });

  it('takes its comment down when the label cannot be added', async () => {
    labelFails = true;
    await expect(runner().claim(task())).rejects.toThrow('502');
    expect(comments).toEqual([]);
  });
});

describe('freeToGroom', () => {
  const free = async (t: Task, readAt: number) => (await runner().freeToGroom([t], 3_600_000, readAt)).length === 1;

  it('leaves an issue another runner finished grooming since the snapshot', async () => {
    labelledAt[GROOMING] = ago(80_000);
    expect(await free(task(), Date.now() - 100_000)).toBe(false);
    // Read while that groom ran: the snapshot shows its label, not its verdict.
    expect(await free(task({ labels: [GROOMING] }), Date.now() - 50_000)).toBe(false);
  });

  it('takes one whose last groom the snapshot already shows, or whose groomer died', async () => {
    labelledAt[GROOMING] = ago(80_000);
    expect(await free(task(), Date.now() - 1000)).toBe(true);
    labels.add(GROOMING);
    expect(await free(task(), Date.now() - 1000)).toBe(false);
    labelledAt[GROOMING] = ago(2 * 3_600_000);
    expect(await free(task({ labels: [GROOMING] }), Date.now() - 1000)).toBe(true);
  });
});
