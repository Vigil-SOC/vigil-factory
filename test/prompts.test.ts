import { describe, expect, it } from 'vitest';
import { environmentPrompt, fixChecksPrompt, forkFixChecksPrompt, goalPrompt, groomEpicPrompt, groomPrompt, implementPrompt, reviewPrompt, securityPrompt, selectPrompt, simplifyPrompt, trackEpicPrompt } from '../src/prompts.ts';
import type { Task } from '../src/types.ts';

const task: Task = {
  id: 'o/r#699',
  issueNumber: 699,
  title: 'Generate API types',
  body: 'A long description that should never be excerpted into a prompt. '.repeat(50),
  comments: [{ body: '<!-- factory-groom sha=abc --> 🏭 groomed\n\n## Factory grooming notes\n\nOnly cases.py.' }],
  labels: ['factory:groomed'],
  assignees: [],
  url: 'https://github.com/o/r/issues/699',
};

// Agents read issues at their links. A prompt that pastes issue text is a
// second, staler, cut-off copy of the issue, so none of them do.
describe('prompts hand over links, not text', () => {
  it('selector gets number, title, and link only', () => {
    const p = selectPrompt([task]);
    expect(p).toContain('#699: Generate API types');
    expect(p).toContain(task.url);
    expect(p).not.toContain('A long description');
  });

  it('implementer gets the link and is pointed at the groom notes, not handed them', () => {
    const p = implementPrompt(task);
    expect(p).toContain(task.url);
    expect(p).toContain('Factory grooming notes');
    expect(p).not.toContain('Only cases.py.');
  });
});

describe('size is judged once', () => {
  it('selector has no veto', () => {
    const p = selectPrompt([task]);
    expect(p).toContain('always pick one');
    expect(p).not.toMatch(/SELECTED:\s*none/);
  });

  it('groomer is told the real run budget', () => {
    expect(groomPrompt(task, 'principles', { maxRunMinutes: 90 })).toContain('about 90 minutes');
  });

  // Reading and verifying dominate a run, so a slice that shares that ground
  // with the rest is a second agent re-learning it.
  it('groomer sizes by what the agent reads and runs, and keeps shared ground in one PR', () => {
    const p = groomPrompt(task, 'principles', { maxRunMinutes: 90 });
    expect(p).toContain('room to use, not only a limit');
    expect(p).toContain('not by the lines it will write');
  });
});

// Whether a change needs a live test is the implementer's call, but it has the
// tools for one, reports every check, and no groomer may scope one away.
describe('verification is the agent\'s call and always reported', () => {
  it('implementer may live-test with agent-browser and reports every check in the PR', () => {
    const p = implementPrompt(task);
    expect(p).toContain('Test the change live when it has behavior worth seeing work');
    expect(p).toContain('agent-browser');
    expect(p).toContain('**Verification** section');
    expect(p).toContain('**Did not run**');
    // Kept apart from "not applicable" so the environment agent gets a clean signal.
    expect(p).toContain('**Blocked by the machine**');
    expect(p).toMatch(/even if you then worked around it/);
  });

  it('implementer triages review findings, when it asks for a review: fix or dismiss with a reason, never a follow-up', () => {
    const p = implementPrompt(task);
    expect(p).toContain('When a change is large or subtle enough');
    expect(p).toContain('gets fixed now');
    expect(p).toContain('dismissed with a sentence saying why');
    expect(p).not.toMatch(/react to what it finds/);
  });

  it('groomer budgets for the live test and may not scope it out', () => {
    const p = groomPrompt(task, 'principles', { maxRunMinutes: 90 });
    expect(p).toContain('live test');
    expect(p).toContain('never tell the implementer to skip one');
  });

  // Unit tests never lay a page out: a screen change is the one case where the
  // live look is not the agent's call.
  it('a change to what a screen renders is always looked at, at two widths', () => {
    const p = implementPrompt(task);
    expect(p).toContain('A change to what a screen renders');
    expect(p).toContain('narrowest width the app supports and at 1920 pixels');
    expect(p).toContain('scrollWidth exceeds its clientWidth');
    expect(p).toContain('Name each screen and width you checked under **Ran**');
  });

  it('an image in the issue is spec for the groomer and the implementer, fetched even on a private repo', () => {
    for (const p of [implementPrompt(task), groomPrompt(task, 'principles', { maxRunMinutes: 90 }), groomEpicPrompt(task, 'principles', { maxRunMinutes: 90 })]) {
      expect(p).toContain('as binding as its text');
      expect(p).toContain('application/vnd.github.full+json');
    }
  });

  // The implementer compares its screen with an image its issue carries: one
  // sentence, no independent judge. The repo's own boards are no longer a target.
  it('implementer compares its screen with an image in the issue, not with a board in the repo', () => {
    const p = implementPrompt(task);
    expect(p).toContain('shows the screen it wants as an image');
    expect(p).toContain('"it lines up" is not a finding');
    expect(p).not.toMatch(/board in the repo/);
    expect(p).not.toMatch(/subagent that has not seen/);
  });
});

// An epic is groomed as direction: the agent settles the open decisions itself,
// asks a human only for the irreversible ones, and writes the children.
describe('epics', () => {
  const epic = { ...task, labels: ['type:epic'] };
  const p = groomEpicPrompt(epic, 'principles', { maxRunMinutes: 90 });

  it('gets the link, never the body', () => {
    expect(p).toContain(epic.url);
    expect(p).not.toContain('A long description');
  });

  it('settles decisions with defaults and reversal costs, and reserves needs-work for human-only decisions', () => {
    expect(p).toContain('reverse');
    expect(p).toContain('irreversible');
    expect(p).toMatch(/do not send back a list of questions/);
  });

  it('writes children in fenced child blocks, sized to the implementer budget', () => {
    expect(p).toContain('```child');
    expect(p).toContain('Make each child as large as that standard allows');
    expect(p).toContain('however many children that is');
    expect(p).toContain('WAITING: #<issue or PR number>');
    expect(p).toContain('Do not join unrelated work');
    expect(p).toContain('about 90 minutes');
    expect(p).toContain('Write no children for a needs-work or done epic');
    expect(p).toContain('VERDICT: done');
    expect(p).toContain('a child groomed needs-work');
    expect(p).toContain('CLOSE: #<issue number>');
    expect(p).toContain('yours to answer');
    expect(p).not.toContain('may do on its own');
  });

  it('ratchets on a re-review: settled decisions stand unless the reply names them', () => {
    expect(p).toContain('re-review');
    expect(p).toContain('ratchets');
    expect(p).toMatch(/which decisions changed and which stand/);
  });

  // The team keeps a design system, not screens to match, so no epic review
  // compares the running app with a mockup.
  it('never measures the screens against a design board', () => {
    for (const q of [p, trackEpicPrompt(epic, 'principles', { maxRunMinutes: 90 })]) {
      expect(q).not.toContain('open the design and the running app');
      expect(q).not.toMatch(/screens match the design/);
    }
  });

  // The factory's own bookkeeping brings a settled epic back once a slice
  // lands; that review tracks the record instead of settling it again.
  it('a tracking re-review starts from the record and writes the next slice', () => {
    const t = trackEpicPrompt(epic, 'principles', { maxRunMinutes: 90 });
    expect(t).toContain(epic.url);
    expect(t).toContain('it does not settle the direction again');
    expect(t).toContain('read their pull requests rather than the whole codebase again');
    expect(t).toContain('CLOSE: #<issue number>');
    expect(t).toContain('ratchets');
    expect(t).toContain('```child');
    expect(t).toContain('WAITING: #<issue or PR number>');
    expect(t).toContain('VERDICT: done');
    expect(t).toContain('principles');
  });

  it('the ordinary groom prompt knows about epics and blockers', () => {
    const g = groomPrompt(task, 'principles', { maxRunMinutes: 90 });
    expect(g).toContain('part of an epic');
    expect(g).toContain('BLOCKED: #<issue number>');
    expect(g).toContain('the record this issue was judged against has changed');
  });

  it('the ordinary groom may answer "epic" only when the repo has an epic label', () => {
    const with_ = groomPrompt(task, 'principles', { maxRunMinutes: 90 }, 'type:epic');
    expect(with_).toContain('Four verdicts');
    expect(with_).toContain('VERDICT: close');
    expect(with_).toContain('VERDICT: epic');
    expect(with_).toContain('`type:epic`');
    expect(with_).toContain('Size alone does not make an epic');
    const without = groomPrompt(task, 'principles', { maxRunMinutes: 90 });
    expect(without).toContain('Three verdicts');
    expect(without).toContain('yours to answer');
    expect(without).not.toContain('VERDICT: epic');
  });
});

// The simplifier is held to the implementer's standard, and told the one rule
// the controller will enforce on its PR.
describe('simplification', () => {
  const merged = 'https://github.com/o/r/pull/810';
  const declined = 'https://github.com/o/r/pull/811';
  const p = simplifyPrompt({ recentPrs: [merged], declinedPrs: [], budget: { maxRunMinutes: 90 } });

  it('shares the working rules with the implementer', () => {
    for (const rule of ['agent-browser', '**Verification** section', 'gets fixed now']) {
      expect(p).toContain(rule);
      expect(implementPrompt(task)).toContain(rule);
    }
  });

  it('a repo that keeps its tests says so to both, in place of the no-tests rule', () => {
    const kept = [implementPrompt(task, [], { keepTests: true }), simplifyPrompt({ recentPrs: [], declinedPrs: [], budget: { maxRunMinutes: 90 }, verification: { keepTests: true } })];
    for (const prompt of kept) {
      expect(prompt).toContain('This repo keeps its tests and CI runs them');
      expect(prompt).toContain('never weaken, skip, or delete a test to make a change pass');
      expect(prompt).not.toContain('Do not write unit or integration tests');
    }
    expect(p).toContain('Do not write unit or integration tests');
    expect(p).not.toContain('This repo keeps its tests');
  });

  it('states the line-count rule and names the ways agents cheat it', () => {
    expect(p).toContain('remove more lines than it adds');
    expect(p).toContain('no helper to replace three plain lines');
    expect(p).toContain('about 90 minutes');
  });

  it('gets links to merged factory PRs, and to declined ones only when there are any', () => {
    expect(p).toContain(merged);
    expect(p).not.toContain('already declined');
    expect(simplifyPrompt({ recentPrs: [], declinedPrs: [declined], budget: { maxRunMinutes: 90 } })).toContain(declined);
  });
});

// A goal's pass plans itself, so its prompt carries what the groomer's and the
// implementer's do between them, and the one opinion of its own: go large.
describe('a pass at a goal', () => {
  const goal = { issueNumber: 40, title: 'The CLI covers everything the API does', url: 'https://github.com/o/r/issues/40', body: 'A paragraph of context that must not be excerpted.' };
  const landed = 'https://github.com/o/r/pull/820';
  const closed = 'https://github.com/o/r/pull/821';
  const p = goalPrompt({ goal, merged: [landed], declined: [], principles: 'PRINCIPLES', budget: { maxRunMinutes: 90 } });

  it('hands over the goal and the earlier passes as links, with the principles it is bound by', () => {
    expect(p).toContain('## Goal #40: The CLI covers everything the API does');
    expect(p).toContain(goal.url);
    expect(p).not.toContain('A paragraph of context');
    expect(p).toContain(landed);
    expect(p).toContain('## Principles\n\nPRINCIPLES');
    expect(p).toContain('bind you as they bind the factory\'s groomer');
  });

  it('asks for as much as one run can build and verify, and names what does not count', () => {
    expect(p).toContain('Make the pass large');
    expect(p).toContain('about 90 minutes');
    expect(p).toContain('no scaffolding with nothing behind it');
  });

  it('never closes the goal from a PR, and states the closing line the controller reads', () => {
    expect(p).toContain('`Part of #40`, never a closing keyword');
    expect(p).not.toMatch(/Closes #40/);
    for (const line of ['GOAL: advanced', 'GOAL: reached', 'GOAL: blocked']) expect(p).toContain(line);
  });

  it('shares the working rules with the implementer, and is told what the implementers are about credentials', () => {
    for (const rule of ['agent-browser', '**Verification** section', 'gets fixed now']) expect(p).toContain(rule);
    const withKey = goalPrompt({ goal, merged: [], declined: [], principles: 'P', budget: { maxRunMinutes: 90 }, credentials: [{ name: 'MODEL_API_KEY', description: 'the model provider' }], verification: { keepTests: true } });
    expect(withKey).toContain('`MODEL_API_KEY`: the model provider');
    expect(withKey).toContain('This repo keeps its tests and CI runs them');
  });

  it('says so on a first pass, and lists what was closed unmerged only when something was', () => {
    const first = goalPrompt({ goal, merged: [], declined: [], principles: 'P', budget: { maxRunMinutes: 90 } });
    expect(first).toContain('this is the first pass to land anything');
    expect(p).not.toContain('Passes closed unmerged');
    const after = goalPrompt({ goal, merged: [], declined: [closed], principles: 'P', budget: { maxRunMinutes: 90 } });
    expect(after).toContain(closed);
    expect(after).toContain('Do not propose the same change again');
  });

  it('its PR is reviewed as the factory\'s own unjudged work, not as a stranger\'s', () => {
    const pr = { number: 820, url: landed, isCrossRepository: false, authorMayChangeGithub: true };
    expect(reviewPrompt({ ...pr, goalPass: true }, 'PRINCIPLES')).toContain('as a pass toward the goal its description names');
    expect(reviewPrompt({ ...pr, goalPass: true }, 'PRINCIPLES')).not.toContain('Someone outside the factory opened it');
    expect(reviewPrompt(pr, 'PRINCIPLES')).toContain('Someone outside the factory opened it');
  });
});

// The environment agent once called "installed the deps myself" an inconvenience
// and declined, PR after PR, to add the project's toolchain. CI is now its
// reference, and it is shown its own past verdicts so the pattern is visible.
describe('environment agent judges against CI and sees its own history', () => {
  const prs = ['https://github.com/o/r/pull/850'];

  it('names CI as the reference machine and counts self-setup as a gap', () => {
    const p = environmentPrompt(prs);
    expect(p).toContain('.github/workflows');
    expect(p).toMatch(/ran only after setting the machine up themselves/);
    expect(p).toMatch(/services:/);
    expect(p).toContain(prs[0]);
  });

  it('links its recent verdicts when there are any, and says nothing about them otherwise', () => {
    const verdicts = ['https://github.com/o/r/pull/840#issuecomment-1'];
    expect(environmentPrompt(prs, verdicts)).toContain('## Your recent verdicts');
    expect(environmentPrompt(prs, verdicts)).toContain(verdicts[0]);
    expect(environmentPrompt(prs)).not.toContain('recent verdicts');
  });

  it('a defect in the repo is filed as an issue block, not fixed in the image or left as prose', () => {
    const p = environmentPrompt(prs);
    expect(p).toContain('Some gaps are the repo\'s, and those you file.');
    expect(p).toContain('```issue');
    expect(p).toMatch(/check the repo's open issues for the same defect/);
    expect(p).toMatch(/do not put it in the environment file/);
  });

  it('is told the factory boots an agent on its branch before a human sees the PR', () => {
    expect(environmentPrompt(prs)).toContain('an environment that builds is not one that boots');
  });

  it('the implementer files a shipped config that would not start under the same heading', () => {
    expect(implementPrompt(task)).toMatch(/a shipped config or script of this repo that would not start until you changed it/);
  });
});

// CI is the repo's own verdict. The factory relays a red check to the agent
// that wrote the code rather than to a human, and the agent judges whose it is.
describe('red checks go back to the implementer', () => {
  it('working rules ask for no unit or integration tests and leave the checks to CI, which hands a red check back', () => {
    const p = implementPrompt(task);
    expect(p).toContain('Do not write unit or integration tests');
    expect(p).toContain('hands a red check back to you');
  });

  it('fix prompt says only to fix the failing checks, with links to their jobs', () => {
    const p = fixChecksPrompt('https://github.com/o/r/pull/959', [
      { name: 'Unit Tests - Backend', link: 'https://github.com/o/r/actions/runs/1/job/2' },
    ]);
    expect(p).toBe('Fix the failing CI checks on https://github.com/o/r/pull/959:\n\n- Unit Tests - Backend: https://github.com/o/r/actions/runs/1/job/2');
  });

  // Nothing here pushes to a fork: its fix goes on the reviewer's session branch.
  it('fork fix prompt sends the fix to the session branch, not the fork', () => {
    const p = forkFixChecksPrompt('https://github.com/o/r/pull/959', 959, [
      { name: 'Unit Tests - Backend', link: 'https://github.com/o/r/actions/runs/1/job/2' },
    ]);
    expect(p).toContain('- Unit Tests - Backend: https://github.com/o/r/actions/runs/1/job/2');
    expect(p).toContain('git fetch origin pull/959/head && git checkout -B <the branch you started on> FETCH_HEAD');
    expect(p).toContain('git push -u origin HEAD');
    expect(p).toContain('push nothing');
  });
});

// A credential is handed over by name and purpose only. The value is in the
// agent's shell; the prompt says what it is for, so the live test that needs
// the real service gets run instead of reported as blocked.
describe('credentials reach agents as names, never values', () => {
  const creds = [{ name: 'MODEL_API_KEY', description: 'API key for the model provider the app calls.' }];

  it('implementer is told what is in its environment and what it is for', () => {
    const p = implementPrompt(task, creds);
    expect(p).toContain('## Credentials in your environment');
    expect(p).toContain('`MODEL_API_KEY`: API key for the model provider the app calls.');
    expect(p).toContain('Never print, commit, or paste a value');
  });

  it('no section when the factory holds nothing', () => {
    expect(implementPrompt(task)).not.toContain('Credentials in your environment');
  });

  it('environment agent knows which credentials the factory holds', () => {
    const prs = ['https://github.com/o/r/pull/1'];
    expect(environmentPrompt(prs, [], creds)).toContain('`MODEL_API_KEY`');
    expect(environmentPrompt(prs, [], creds)).toContain('skipped by the implementer, not the machine');
    expect(environmentPrompt(prs)).not.toContain('The factory does hold');
  });
});

// A repo proved some other way than by starting an app says how in a file of
// its own, and every agent that vouches for a change is handed that instead.
describe('a deployment\'s own verification text', () => {
  const live = 'Run `terraform validate`, then plan against empty local state. Never apply.';
  const verification = { keepTests: true, live };
  const budget = { maxRunMinutes: 90 };
  const pr = { number: 12, url: 'https://github.com/o/r/pull/12', isCrossRepository: false, authorMayChangeGithub: false };
  const vouching = {
    implementer: implementPrompt(task, [], verification),
    simplifier: simplifyPrompt({ recentPrs: [], declinedPrs: [], budget, verification }),
    security: securityPrompt({ alerts: ['dependabot#1 lodash'], openPrs: [], budget, verification }),
    reviewer: reviewPrompt(pr, 'PRINCIPLES', verification),
  };

  it.each(Object.entries(vouching))('replaces the built-in live test for the %s', (_who, prompt) => {
    expect(prompt).toContain(`## Verifying a change in this repo\n\n${live}`);
    expect(prompt).toContain('"Verifying a change in this repo" below says how');
    expect(prompt).not.toContain('agent-browser');
    expect(prompt).not.toContain('1920 pixels');
  });

  it('tells the environment agent what the machine must carry', () => {
    const p = environmentPrompt(['https://github.com/o/r/pull/801'], [], [], verification);
    expect(p).toContain('every tool the implementers\' verification instructions name');
    expect(p).toContain(`## Verifying a change in this repo\n\n${live}`);
    expect(p).not.toContain('agent-browser');
  });

  it('is absent where a deployment wrote none: the built-in stands, under no heading', () => {
    for (const prompt of [implementPrompt(task), reviewPrompt(pr, 'PRINCIPLES'), environmentPrompt(['https://github.com/o/r/pull/801'])]) {
      expect(prompt).toContain('agent-browser');
      expect(prompt).not.toContain('Verifying a change in this repo');
    }
  });
});

describe('a deployment\'s release line and sibling repos', () => {
  const budget = { maxRunMinutes: 90 };

  it('grooming asks about neither unless the deployment set them', () => {
    const plain = groomPrompt(task, 'principles', budget, 'type:epic');
    expect(groomPrompt(task, 'principles', budget, 'type:epic', {})).toBe(plain);
    expect(groomPrompt(task, 'principles', budget, 'type:epic', { refileRepos: [] })).toBe(plain);
    expect(plain).not.toContain('BACKPORT');
    expect(plain).not.toContain('REFILE');
  });

  it('with a release line, a bug\'s groom checks the code is there and answers on one line', () => {
    const p = groomPrompt(task, 'principles', budget, undefined, { backport: { label: 'backport', branch: 'release/0.6.x' } });
    expect(p).toContain('git show origin/release/0.6.x:<path>');
    expect(p).toContain('BACKPORT: yes — <one-line reason>');
    expect(p).toContain('`backport` label');
    expect(p).not.toContain('REFILE');
  });

  it('with repos to refile in, a close may name one of them and no other', () => {
    const p = groomPrompt(task, 'principles', budget, undefined, { refileRepos: ['o/private', 'o/docs'] });
    expect(p).toContain('REFILE: <owner/repo>');
    expect(p).toContain('- o/private\n- o/docs');
    expect(p).toContain('Name no repo outside this list');
  });

  it('what a backport holds the fix to rides the groom notes, and the implement prompt never mentions it', () => {
    const p = groomPrompt(task, 'principles', budget, undefined, { backport: { label: 'backport', branch: 'release/0.6.x' } });
    expect(p).toContain('with a yes your notes block must carry the limit');
    expect(p).toContain('whatever the backport rule keeps off that branch');
    expect(p).not.toMatch(/migration|schema/);
    expect(implementPrompt({ ...task, labels: ['backport'] })).toBe(implementPrompt(task));
    expect(implementPrompt(task)).not.toMatch(/backport/i);
  });

  const rule = 'A fix goes there when it fixes a crash.\n\nAnything with a migration waits.';

  it('with a rule file, the groom carries the rule in its backport section and moves nothing else', () => {
    const backport = { label: 'backport', branch: 'release/0.6.x' };
    const plain = groomPrompt(task, 'principles', budget, undefined, { backport });
    const p = groomPrompt(task, 'principles', budget, undefined, { backport: { ...backport, rule } });
    expect(p).toContain('judge the fix against the backport rule below.');
    expect(p).not.toContain('the backport rule in the principles below');
    expect(p).toContain('The backport rule:\n\n> A fix goes there when it fixes a crash.\n>\n> Anything with a migration waits.\n');
    // The rule sits in the backport section, ahead of the principles.
    expect(p.indexOf('> Anything with a migration waits.')).toBeLessThan(p.indexOf('## Principles'));
    expect(p.replace('the backport rule below', 'the backport rule in the principles below')
      .replace('\nThe backport rule:\n\n> A fix goes there when it fixes a crash.\n>\n> Anything with a migration waits.\n', '')).toBe(plain);
  });

  /** What `b` adds to `a`, when it adds one stretch and changes nothing else; null otherwise. */
  const added = (a: string, b: string): string | null => {
    let i = 0;
    while (i < a.length && a[i] === b[i]) i++;
    let j = 0;
    while (j < a.length - i && a[a.length - 1 - j] === b[b.length - 1 - j]) j++;
    return a.slice(0, i) + a.slice(a.length - j) === a && b.length - j >= i ? b.slice(i, b.length - j) : null;
  };

  it('the security fixer asks nothing of the release line unless given a rule and a branch', () => {
    const opts = { alerts: ['dependabot#1 lodash'], openPrs: [], budget };
    const plain = securityPrompt(opts);
    expect(plain).not.toMatch(/backport/i);
  });

  it('given a rule and a branch, the security fixer is asked the backport question against the rule alone', () => {
    const opts = { alerts: ['dependabot#1 lodash'], advisories: ['### advisory#GHSA-aaaa-bbbb-cccc — x'], openPrs: [], budget };
    const plain = securityPrompt(opts);
    const p = securityPrompt({ ...opts, backport: { label: 'backport', branch: 'release/1.3.x', rule } });
    // One section added, and nothing else in the prompt moves.
    const section = added(plain, p)!;
    expect(section).not.toBeNull();
    expect(section).toContain('git show origin/release/1.3.x:<path>');
    expect(section).toContain('lockfile or manifest still resolves a vulnerable version');
    expect(section).toContain('BACKPORT: yes — <one-line reason>');
    expect(section).toContain('beside your ALERTS line, before or after it');
    expect(section).toContain('`backport` label on the PR');
    expect(section).toContain('your SEVERITY line');
    expect(section).toContain('Never weaken or hold back a correct fix');
    expect(section).toContain('without describing how to exploit');
    expect(section).toContain('The backport rule:\n\n> A fix goes there when it fixes a crash.\n>\n> Anything with a migration waits.');
    // The rule, and nothing of the principles.
    expect(p).not.toMatch(/principles/i);
  });
});

describe('attribution trailers in prompts', () => {
  it('omits the attribution section when no trailers are given, and includes exact lines when given', () => {
    expect(implementPrompt(task)).not.toContain('Attribution trailers');
    const trailers = [
      'Requested-by: Jane Doe <42+janedoe@users.noreply.github.com>',
      'Epic: #5421',
      'Closes: #12',
      'Operator: alice',
    ];
    const impl = implementPrompt(task, [], undefined, trailers);
    expect(impl).toContain('## Attribution trailers');
    expect(impl).toContain(trailers.join('\n'));
    expect(impl).toContain('partial slice');

    const goal = goalPrompt({
      goal: { issueNumber: 9, title: 'Ship v2', url: 'https://github.com/o/r/issues/9' },
      merged: [],
      declined: [],
      principles: 'Be good.',
      budget: { maxRunMinutes: 90 },
      trailers: ['Requested-by: @janedoe', 'Operator: alice'],
    });
    expect(goal).toContain('## Attribution trailers');
    expect(goal).toContain('Requested-by: @janedoe\nOperator: alice');
  });
});
