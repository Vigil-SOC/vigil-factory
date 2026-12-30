import { beforeEach, describe, expect, it, vi } from 'vitest';

// `gh` as a script: each call is recorded and answered by the first rule its
// arguments match. promisify() resolves with the callback's second argument.
const calls: string[][] = [];
let answer: (args: string[]) => string | Error = () => '';
vi.mock('node:child_process', () => ({
  spawn: () => { throw new Error('not used here'); },
  execFile: (_cmd: string, args: string[], _opts: unknown, cb: (err: unknown, out?: { stdout: string }) => void) => {
    calls.push(args);
    const out = answer(args);
    if (out instanceof Error) cb(Object.assign(out, { stderr: out.message }));
    else cb(null, { stdout: out });
  },
}));

const { configureGitHub, ghCommitIdentity, ghLogin, labelHistory, linkedIssueNumber, matchingBranch, mergePr, newestMatch, trustedAuthors } = await import('../src/github.ts');

const REFUSED = 'X Pull request o/r#7 is not mergeable: the base branch policy prohibits the merge.';
const verbs = () => calls.map((a) => a.slice(0, 2).join(' '));

describe('labelHistory', () => {
  it('asks about at most ten issues a query, and returns every one', async () => {
    calls.length = 0;
    answer = (args) => {
      const asked = [...args.at(-1)!.matchAll(/i(\d+): issue/g)].map((m) => m[1]);
      return JSON.stringify({ data: { repository: Object.fromEntries(asked.map((n) => [`i${n}`, { state: 'OPEN', labels: { nodes: [] }, timelineItems: { nodes: [] } }])) } });
    };
    const issues = Array.from({ length: 44 }, (_, i) => i + 1);
    expect([...(await labelHistory('o/r', issues)).keys()]).toEqual(issues);
    expect(calls).toHaveLength(5);
  });
});

describe('merging where the base branch requires an approving review', () => {
  beforeEach(() => { calls.length = 0; });

  it('approves as the runner and merges: the merge verdict is the review', async () => {
    let merges = 0;
    answer = (args) => {
      if (args[1] === 'merge') return ++merges === 1 ? new Error(REFUSED) : '';
      if (args[1] === 'view') return JSON.stringify({ reviewDecision: 'REVIEW_REQUIRED' });
      return '';
    };
    await mergePr('o/r', 'https://github.com/o/r/pull/7', 'abcdef1234567890');
    expect(verbs()).toEqual(['pr merge', 'pr view', 'pr review', 'pr merge']);
    expect(calls[2]).toContain('--approve');
    expect(calls[3]).toEqual(expect.arrayContaining(['--match-head-commit', 'abcdef1234567890']));
  });

  it('a PR the runner opened itself cannot be approved by it, and the refusal stands', async () => {
    answer = (args) => {
      if (args[1] === 'merge') return new Error(REFUSED);
      if (args[1] === 'view') return JSON.stringify({ reviewDecision: 'REVIEW_REQUIRED' });
      return new Error('Can not approve your own pull request');
    };
    await expect(mergePr('o/r', 'https://github.com/o/r/pull/7', 'abc')).rejects.toThrow(/base branch policy prohibits/);
    expect(verbs()).toEqual(['pr merge', 'pr view', 'pr review']);
  });

  it('a refusal that is not about a review approves nothing', async () => {
    answer = (args) => {
      if (args[1] === 'merge') return new Error(REFUSED);
      return JSON.stringify({ reviewDecision: 'APPROVED' });
    };
    await expect(mergePr('o/r', 'https://github.com/o/r/pull/7', 'abc')).rejects.toThrow(/base branch policy prohibits/);
    expect(verbs()).toEqual(['pr merge', 'pr view']);
  });

  it('approves at most once, however often GitHub refuses', async () => {
    answer = (args) => {
      if (args[1] === 'merge') return new Error(REFUSED);
      if (args[1] === 'view') return JSON.stringify({ reviewDecision: 'REVIEW_REQUIRED' });
      return '';
    };
    await expect(mergePr('o/r', 'https://github.com/o/r/pull/7', 'abc')).rejects.toThrow(/base branch policy prohibits/);
    expect(verbs().filter((v) => v === 'pr review')).toHaveLength(1);
  });
});

// `--admin` passes anything, so the factory checks for itself that an approval
// is the only thing missing before it uses it.
describe('merge.bypassApproval', () => {
  beforeEach(() => { calls.length = 0; });
  const OWN = new Error('Can not approve your own pull request');
  const world = (over: { view?: object; checks?: object[]; required?: string[] } = {}) => (args: string[]): string | Error => {
    if (args[1] === 'merge') return args.includes('--admin') ? '' : new Error(REFUSED);
    if (args[1] === 'review') return OWN;
    if (args[1] === 'checks') return JSON.stringify(over.checks ?? [{ name: 'ci', bucket: 'pass', link: '' }]);
    if (args[0] === 'api') return JSON.stringify(over.required ?? []);
    return JSON.stringify({ reviewDecision: 'REVIEW_REQUIRED', mergeable: 'MERGEABLE', baseRefName: 'main', ...over.view });
  };
  const url = 'https://github.com/o/r/pull/7';
  const usedAdmin = () => calls.some((a) => a[1] === 'merge' && a.includes('--admin'));

  it('is off unless a deployment asks for it', async () => {
    answer = world();
    await expect(mergePr('o/r', url, 'abc')).rejects.toThrow(/base branch policy prohibits/);
    expect(usedAdmin()).toBe(false);
  });

  it('merges the runner\'s own PR with --admin when an approval is all that is missing', async () => {
    answer = world({ required: ['ci'] });
    await mergePr('o/r', url, 'abc123', undefined, { bypassApproval: true });
    const merge = calls.filter((a) => a[1] === 'merge').at(-1)!;
    expect(merge).toEqual(expect.arrayContaining(['--admin', '--squash', '--match-head-commit', 'abc123']));
  });

  it('approves instead, with no bypass, when the PR is someone else\'s', async () => {
    let merges = 0;
    answer = (args) => {
      if (args[1] === 'merge') return ++merges === 1 ? new Error(REFUSED) : '';
      if (args[1] === 'view') return JSON.stringify({ reviewDecision: 'REVIEW_REQUIRED' });
      return '';
    };
    await mergePr('o/r', url, 'abc', undefined, { bypassApproval: true });
    expect(usedAdmin()).toBe(false);
  });

  it.each([
    ['a red check', { checks: [{ name: 'ci', bucket: 'pass', link: '' }, { name: 'lint', bucket: 'fail', link: '' }] }],
    ['a check still running', { checks: [{ name: 'ci', bucket: 'pending', link: '' }] }],
    ['a required check that never reported', { required: ['ci', 'build'] }],
    ['a conflict', { view: { mergeable: 'CONFLICTING' } }],
    ['changes requested', { view: { reviewDecision: 'CHANGES_REQUESTED' } }],
  ])('never passes %s', async (_what, over) => {
    answer = world(over);
    await expect(mergePr('o/r', url, 'abc', undefined, { bypassApproval: true })).rejects.toThrow(/base branch policy prohibits/);
    expect(usedAdmin()).toBe(false);
  });
});


describe('the release line a backport goes to', () => {
  beforeEach(() => { calls.length = 0; });

  it('is the newest branch the glob matches, by version rather than by spelling', () => {
    expect(newestMatch(['main', 'release/0.9.x', 'release/0.10.x', 'release/0.6.x'], 'release/*')).toBe('release/0.10.x');
  });

  it('a star stays inside one path segment, and the rest is literal', () => {
    expect(newestMatch(['release/0.6.x/hotfix', 'prerelease/0.6.x', 'releasex0.6.x'], 'release/*')).toBeNull();
    expect(newestMatch(['release/0.6.x', 'release/0x6xx'], 'release/0.6.x')).toBe('release/0.6.x');
  });

  it('is read from the repo\'s branches, and is nothing when none matches', async () => {
    answer = () => 'main\nrelease/0.6.x\nfeature/x\n';
    expect(await matchingBranch('o/r', 'release/*')).toBe('release/0.6.x');
    expect(calls[0]).toEqual(expect.arrayContaining(['api', 'repos/o/r/git/matching-refs/heads/release/']));
    answer = () => 'main\n';
    expect(await matchingBranch('o/r', 'release/*')).toBeNull();
  });
});

describe('linkedIssueNumber with attribution trailers', () => {
  it('parses Closes: #N (with colon), Closes #N, and Part of #N, and ignores Epic: #N', () => {
    expect(linkedIssueNumber('Summary.\n\nRequested-by: @evan\nEpic: #5421\nCloses: #5422\nOperator: alice')).toBe(5422);
    expect(linkedIssueNumber('Closes #42')).toBe(42);
    expect(linkedIssueNumber('Part of #5422\n\nEpic: #5421\nOperator: alice')).toBe(5422);
    expect(linkedIssueNumber('See #99 for context.\n\nEpic: #5421')).toBe(99);
    expect(linkedIssueNumber('Summary.\n\nEpic: #5421\nOperator: alice')).toBeNull();
  });
});

describe('GitHub App identity and trustedAuthors', () => {
  beforeEach(() => {
    calls.length = 0;
    configureGitHub({ repo: 'acme/app', appSlug: undefined, appAuth: null });
  });

  it('uses GitHubAppAuth bot identity for ghLogin and ghCommitIdentity', async () => {
    const fakeAuth = {
      botIdentity: vi.fn(async () => ({ login: 'acme-factory[bot]', id: 777 })),
      token: vi.fn(async () => 'ghs_test'),
    };
    configureGitHub({ repo: 'acme/app', appAuth: fakeAuth as never });
    expect(await ghLogin()).toBe('acme-factory[bot]');
    expect(await ghCommitIdentity()).toEqual({
      name: 'acme-factory[bot]',
      email: '777+acme-factory[bot]@users.noreply.github.com',
    });
  });

  it('falls back to configured appSlug when GET /user returns 403 for an external App token', async () => {
    configureGitHub({ repo: 'acme/app', appSlug: 'acme-factory', appAuth: null });
    answer = (args) => {
      if (args[1] === 'user') return new Error('HTTP 403: Resource not accessible by integration');
      if (args[1] === 'users/acme-factory%5Bbot%5D') return JSON.stringify({ login: 'acme-factory[bot]', id: 555 });
      return '';
    };
    expect(await ghLogin()).toBe('acme-factory[bot]');
    expect(await ghCommitIdentity()).toEqual({
      name: 'acme-factory[bot]',
      email: '555+acme-factory[bot]@users.noreply.github.com',
    });
  });

  it('trusts bot aliases without requiring the bot to appear in org members', async () => {
    const fakeAuth = {
      botIdentity: vi.fn(async () => ({ login: 'acme-factory[bot]', id: 777 })),
      token: vi.fn(async () => 'ghs_test'),
    };
    configureGitHub({ repo: 'acme/app', appAuth: fakeAuth as never });
    answer = (args) => {
      if (args.includes('orgs/acme/members')) return 'alice\nbob\n';
      return '';
    };
    const who = await trustedAuthors('acme/app');
    expect(who.has('acme-factory[bot]')).toBe(true);
    expect(who.has('app/acme-factory')).toBe(true);
    expect(who.has('alice')).toBe(true);
  });
});
