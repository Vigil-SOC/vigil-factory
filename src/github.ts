// Thin wrapper around the `gh` CLI. Uses gh's own auth (or GH_TOKEN when set,
// or installation tokens minted by GitHubAppAuth when configured), which keeps
// token plumbing out of the rest of the factory for both local and CI runs.

import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import type { ReviewPr } from './review.ts';
import type { DepsPr } from './deps.ts';
import type { ClaimComment } from './claims.ts';
import type { AdvisoryReport, CodeScanningAlert, DependabotAlert, Severity } from './security.ts';
import { isBotLogin, loginAliases } from './attribution.ts';
import { GitHubAppAuth, loadGitHubAppConfig } from './githubApp.ts';
import { distrustMarkers } from './groom.ts';

const execFileAsync = promisify(execFile);

let defaultRepo: string | undefined;
let configuredAppSlug: string | undefined;
let appAuth: GitHubAppAuth | null | undefined;
let trusted: Promise<Set<string>> | undefined;
let user: Promise<{ login: string; id: number }> | undefined;
const profileCache = new Map<string, Promise<UserProfile>>();

/**
 * Configures GitHub App auth and repo/slug defaults for this process.
 * Safe to call at startup; if never called, env vars are read lazily on first use.
 */
export function configureGitHub(opts: {
  repo?: string | undefined;
  appSlug?: string | undefined;
  appAuth?: GitHubAppAuth | null | undefined;
} = {}): void {
  if (opts.repo !== undefined) defaultRepo = opts.repo;
  if (opts.appSlug !== undefined) configuredAppSlug = opts.appSlug;
  if ('appAuth' in opts) appAuth = opts.appAuth;
  trusted = undefined;
  user = undefined;
}

function resolveAppAuth(): GitHubAppAuth | null {
  if (appAuth !== undefined) return appAuth;
  const cfg = loadGitHubAppConfig();
  appAuth = cfg ? new GitHubAppAuth(cfg) : null;
  return appAuth;
}

/** True when GitHub App credentials are configured for this process. */
export function hasGitHubAppAuth(): boolean {
  return resolveAppAuth() !== null;
}

/**
 * A fresh GitHub token for git pushes, containers, or external scripts:
 * mints/refreshes an installation token when GitHub App auth is configured,
 * otherwise returns `GH_TOKEN` / `GITHUB_TOKEN` (or null when using `gh` login).
 */
export async function freshGitHubToken(repo?: string): Promise<string | null> {
  const auth = resolveAppAuth();
  if (auth) return auth.token(repo ?? defaultRepo);
  return process.env['GH_TOKEN'] ?? process.env['GITHUB_TOKEN'] ?? null;
}

async function ghEnv(): Promise<NodeJS.ProcessEnv | undefined> {
  const auth = resolveAppAuth();
  if (!auth) return undefined;
  return { ...process.env, GH_TOKEN: await auth.token(defaultRepo) };
}

/** Same as `gh`, but feeds `input` on stdin — for bodies too long for argv. */
export async function ghStdin(args: string[], input: string): Promise<string> {
  const env = await ghEnv();
  return new Promise((res, rej) => {
    const child = spawn('gh', args, env ? { env } : undefined);
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', rej);
    child.on('close', (code) => {
      if (code === 0) res(out);
      else rej(new Error(`gh ${args.slice(0, 3).join(' ')} failed: ${err || `exit ${code}`}`));
    });
    child.stdin.end(input);
  });
}

export async function gh(args: string[]): Promise<string> {
  try {
    const env = await ghEnv();
    const { stdout } = await execFileAsync('gh', args, {
      maxBuffer: 32 * 1024 * 1024,
      ...(env ? { env } : {}),
    });
    return stdout;
  } catch (err) {
    const e = err as { stderr?: string; message: string };
    throw new Error(`gh ${args.slice(0, 3).join(' ')} failed: ${e.stderr || e.message}`);
  }
}

export async function ghJson<T>(args: string[]): Promise<T> {
  const out = await gh(args);
  return JSON.parse(out) as T;
}

export interface IssueData {
  number: number;
  title: string;
  body: string;
  url: string;
  labels: { name: string }[];
  comments: { author: { login: string } | null; body: string }[];
  assignees: { login: string }[];
  author?: { login: string } | null;
}

/**
 * Past any backlog the factory will meet. `gh` pages through the open issues
 * until it has this many, and it lists newest first: a cap the backlog
 * outgrows hides the oldest issues, which are the ones every queue takes first.
 * 156 open issues with bodies and comments come back in about four seconds.
 */
const ALL_OPEN_ISSUES = 10_000;

/**
 * Who may write a factory marker: this runner's own account, any configured
 * factory App identity, and every member of the org that owns the repo.
 * Membership is read with the runner's token, so private members count. A repo
 * a user owns has no org, and trusts only the runner.
 *
 * A human token that reaches the org but cannot see its private members (a
 * fine-grained PAT without the org's Members: read) gets back a list without
 * the runner in it. Trusting only itself then is not safe, it is a loop: every
 * other runner's groom comment reads as a human reply, so each runner's groom
 * voids the others' and the same epics are groomed on every tick. So that
 * stops the tick, saying what the token is missing. A GitHub App bot is never
 * listed in `orgs/{owner}/members`, so the membership self-check is skipped
 * for bot logins.
 *
 * The set is matched against logins as `gh` spells them, and for an App's
 * comments that is the bare slug, which is in no alias here: a runner knows
 * its own comments by `viewerDidAuthor` instead (see `distrustMarkers`).
 */
export function trustedAuthors(repo: string): Promise<Set<string>> {
  return (trusted ??= (async () => {
    const owner = repo.split('/')[0]!;
    const [me, members] = await Promise.all([
      ghLogin(),
      gh(['api', '--paginate', `orgs/${owner}/members`, '--jq', '.[].login'])
        .then((out) => out.split('\n').filter(Boolean), () => null),
    ]);
    if (members && !isBotLogin(me) && !members.includes(me)) {
      throw new Error(`${me}'s token cannot see ${owner}'s members, so other runners' factory comments would read as human replies and their grooms would void each other's. Give the token the organization permission Members: read (or read:org), or run as a member of ${owner}.`);
    }
    const app = configuredAppSlug ?? process.env['FACTORY_GH_APP_SLUG']?.trim();
    const appAliases = app ? loginAliases(`${app.replace(/^app\//i, '').replace(/\[bot\]$/i, '')}[bot]`) : [];
    return new Set([...loginAliases(me), ...appAliases, ...(members ?? [])]);
  })());
}

/** `ghJson` for items carrying comments, with markers only from the trusted left standing. */
async function ghJsonWithComments<T extends { comments: { author?: { login: string } | null; viewerDidAuthor?: boolean; body: string }[] }>(repo: string, args: string[]): Promise<T[]> {
  const [items, who] = await Promise.all([ghJson<T[]>(args), trustedAuthors(repo)]);
  return items.map((i) => ({ ...i, comments: distrustMarkers(i.comments ?? [], who) }));
}

/** Every open issue, which is the set grooming, picking and blocked verdicts all read. */
export async function listOpenIssues(repo: string): Promise<IssueData[]> {
  return ghJsonWithComments<IssueData>(repo, [
    'issue', 'list', '-R', repo, '--state', 'open',
    '--limit', String(ALL_OPEN_ISSUES), '--json', 'number,title,body,url,labels,comments,assignees,author',
  ]);
}

/**
 * Whether an issue or pull request is still open. `repos/…/issues/N` answers
 * for both, which is the point: a groom verdict may be blocked on a PR, and the
 * issue list never sees one. `unknown` when GitHub could not say — deleted,
 * transferred, or the call failed.
 */
export async function referenceState(repo: string, number: number): Promise<'open' | 'closed' | 'unknown'> {
  try {
    const { state } = await ghJson<{ state: string }>(['api', `repos/${repo}/issues/${number}`]);
    return state === 'open' ? 'open' : state === 'closed' ? 'closed' : 'unknown';
  } catch {
    return 'unknown';
  }
}

/** Open issues carrying a label — the in-progress label, for reconciliation. */
export async function listIssuesByLabel(repo: string, label: string, limit = 100): Promise<IssueData[]> {
  return ghJsonWithComments<IssueData>(repo, [
    'issue', 'list', '-R', repo, '--state', 'open', '--label', label,
    '--limit', String(limit), '--json', 'number,title,body,url,labels,comments,assignees,author',
  ]);
}

/** Issues of any state carrying a label, with why the closed ones closed. */
export async function listAllIssuesByLabel(repo: string, label: string, limit = 200): Promise<{ number: number; url: string; state: 'OPEN' | 'CLOSED'; stateReason: string; body: string }[]> {
  return ghJson(['issue', 'list', '-R', repo, '--state', 'all', '--label', label, '--limit', String(limit), '--json', 'number,url,state,stateReason,body']);
}

/** An issue's labels as they stand, and when each was last put on. */
export interface LabelHistory {
  open: boolean;
  labels: string[];
  /** Label name → when it was last applied, from the issue's timeline. */
  labelledAt: Record<string, string>;
}

/**
 * How many issues one timeline query asks about. On Dec 30 a query for 44 gave
 * a GitHub App timelines hours out of date, the same four issues every time,
 * with no error: labels that were on, and no event putting them there. Queries
 * for 20 and fewer were right every time.
 */
const HISTORY_BATCH = 10;

/**
 * The label history of each issue named, a few to a GraphQL call. A number
 * GitHub cannot resolve as an issue — a pull request, a deleted issue — is
 * left out, and so is every number in a batch whose call failed outright:
 * what a caller cannot see, it holds rather than acts on. With `pullRequest`,
 * the same for pull requests, and an issue is what is left out.
 */
export async function labelHistory(repo: string, issues: number[], kind: 'issue' | 'pullRequest' = 'issue'): Promise<Map<number, LabelHistory>> {
  const [owner, name] = repo.split('/');
  const unique = [...new Set(issues)];
  const history = new Map<number, LabelHistory>();
  for (let i = 0; i < unique.length; i += HISTORY_BATCH) {
    const batch = unique.slice(i, i + HISTORY_BATCH);
    const fields = batch.map((n) =>
      `i${n}: ${kind}(number: ${n}) { state labels(first: 50) { nodes { name } } timelineItems(itemTypes: [LABELED_EVENT], last: 100) { nodes { ... on LabeledEvent { createdAt label { name } } } } }`);
    const query = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields.join(' ')} } }`;
    // GitHub answers what it can resolve and errors on the rest, and gh then
    // exits non-zero with the partial answer on stdout.
    const env = await ghEnv();
    const stdout = await execFileAsync('gh', ['api', 'graphql', '-f', `owner=${owner}`, '-f', `name=${name}`, '-f', `query=${query}`], {
      maxBuffer: 32 * 1024 * 1024,
      ...(env ? { env } : {}),
    }).then((r) => r.stdout, (err: { stdout?: string }) => err.stdout ?? '');
    type Node = { state: string; labels: { nodes: { name: string }[] }; timelineItems: { nodes: { createdAt?: string; label?: { name: string } }[] } } | null;
    let found: Record<string, Node> | undefined;
    try {
      found = (JSON.parse(stdout) as { data?: { repository?: Record<string, Node> } }).data?.repository;
    } catch {
      continue;
    }
    for (const n of batch) {
      const issue = found?.[`i${n}`];
      if (!issue) continue;
      const labelledAt: Record<string, string> = {};
      // Oldest first, so the last event for a label is the one that stands.
      for (const e of issue.timelineItems.nodes) if (e.label && e.createdAt) labelledAt[e.label.name] = e.createdAt;
      history.set(n, { open: issue.state === 'OPEN', labels: issue.labels.nodes.map((l) => l.name), labelledAt });
    }
  }
  return history;
}

export interface PrData {
  number: number;
  url: string;
  title: string;
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  isDraft: boolean;
  createdAt: string;
  mergedAt: string | null;
  closedAt: string | null;
  body: string;
  reviews: { state: string }[];
  comments: { author: { login: string }; body: string; url: string }[];
  headRefName: string;
  additions: number;
  deletions: number;
  author: { login: string };
}

const PR_FIELDS = 'number,url,title,state,isDraft,createdAt,mergedAt,closedAt,body,reviews,comments,headRefName,additions,deletions,author';

async function resolveGhUser(): Promise<{ login: string; id: number }> {
  const auth = resolveAppAuth();
  if (auth) return auth.botIdentity(defaultRepo);
  try {
    return await ghJson<{ login: string; id: number }>(['api', 'user']);
  } catch (err) {
    // An externally-minted GitHub App installation token gets 403 from GET /user.
    const slug = (configuredAppSlug ?? process.env['FACTORY_GH_APP_SLUG']?.trim())
      ?.replace(/^app\//i, '')
      .replace(/\[bot\]$/i, '');
    if (slug) {
      const bot = await ghJson<{ login: string; id: number }>(['api', `users/${encodeURIComponent(`${slug}[bot]`)}`]);
      return { login: bot.login || `${slug}[bot]`, id: bot.id };
    }
    try {
      const gql = await ghJson<{ data?: { viewer?: { login: string; databaseId: number } } }>([
        'api', 'graphql', '-f', 'query={ viewer { login databaseId } }',
      ]);
      if (gql.data?.viewer?.login && gql.data.viewer.databaseId) {
        return { login: gql.data.viewer.login, id: gql.data.viewer.databaseId };
      }
    } catch {
      // fall through to original error
    }
    throw err;
  }
}

/** The account this runner acts as on GitHub, and so the author of every PR it opens. */
export function ghLogin(): Promise<string> {
  return (user ??= resolveGhUser()).then((u) => u.login);
}

/**
 * The author of the commits an agent makes: the runner's own GitHub account
 * (or GitHub App bot) by its noreply address, so GitHub attributes each commit
 * to the account that pushed it without leaking personal addresses from local
 * git config. An address that maps to no account makes a commit "unattributed",
 * and the target repo's ruleset then holds any PR carrying one for an extra
 * approval: the factory's fixes on someone else's PR could never merge.
 */
export async function ghCommitIdentity(): Promise<{ name: string; email: string }> {
  const u = await (user ??= resolveGhUser());
  return { name: u.login, email: `${u.id}+${u.login}@users.noreply.github.com` };
}

export async function listPrsByLabel(repo: string, label: string, state: 'open' | 'closed' | 'merged' | 'all', limit = 50): Promise<PrData[]> {
  return ghJsonWithComments<PrData>(repo, [
    'pr', 'list', '-R', repo, '--label', label, '--state', state,
    '--limit', String(limit), '--json', PR_FIELDS,
  ]);
}

/** Every open PR, whoever opened it, with its labels. */
export async function listOpenPrs(repo: string): Promise<(PrData & { labels: { name: string }[] })[]> {
  return ghJsonWithComments(repo, ['pr', 'list', '-R', repo, '--state', 'open', '--limit', '100', '--json', `${PR_FIELDS},labels`]);
}

export async function findPrByBranch(repo: string, branch: string): Promise<PrData | null> {
  const prs = await ghJsonWithComments<PrData>(repo, [
    'pr', 'list', '-R', repo, '--head', branch, '--state', 'all',
    '--limit', '1', '--json', PR_FIELDS,
  ]);
  return prs[0] ?? null;
}

/** Open a PR from `branch` onto the default branch; returns its URL. */
export async function createPr(repo: string, branch: string, title: string, body: string): Promise<string> {
  const out = await ghStdin(['pr', 'create', '-R', repo, '--head', branch, '--title', title, '--body-file', '-'], body);
  return out.trim().split('\n').pop()!;
}

export async function viewPr(repo: string, prUrl: string): Promise<PrData> {
  const [pr, who] = await Promise.all([ghJson<PrData>(['pr', 'view', prUrl, '-R', repo, '--json', PR_FIELDS]), trustedAuthors(repo)]);
  return { ...pr, comments: distrustMarkers(pr.comments, who) };
}

/**
 * The target's default branch and the commit it currently points at. Agents are
 * launched pinned to that sha rather than letting the worker resolve "the
 * default branch" itself — see `CursorWorkerOptions.startingRef`.
 */
export async function defaultBranchHead(repo: string): Promise<{ branch: string; sha: string }> {
  const { default_branch: branch } = await ghJson<{ default_branch: string }>(['api', `repos/${repo}`]);
  const { sha } = await ghJson<{ sha: string }>(['api', `repos/${repo}/commits/${branch}`]);
  return { branch, sha };
}

/** A branch glob as a pattern: `*` is any run of characters within one path segment. */
export function branchGlob(glob: string): RegExp {
  return new RegExp(`^${glob.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')}$`);
}

/** Of these branch names, the newest that matches the glob: `release/0.10.x` over `release/0.9.x`. */
export function newestMatch(branches: string[], glob: string): string | null {
  const re = branchGlob(glob);
  return branches.filter((b) => re.test(b)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).at(-1) ?? null;
}

/**
 * The target's newest branch matching a glob, or null when it has none. Only
 * the branches under the glob's fixed prefix are listed: one call, where
 * paging through every branch of a busy repo took nine.
 */
export async function matchingBranch(repo: string, glob: string): Promise<string | null> {
  const prefix = glob.split('*')[0]!;
  const out = await gh(['api', `repos/${repo}/git/matching-refs/heads/${prefix}`, '--jq', '.[].ref | ltrimstr("refs/heads/")']);
  return newestMatch(out.split('\n').map((l) => l.trim()).filter(Boolean), glob);
}

/** Whether issues can be filed in a repo, as far as reading it tells: it is reachable and has issues on. */
export async function acceptsIssues(repo: string): Promise<boolean> {
  const { has_issues } = await ghJson<{ has_issues: boolean }>(['api', `repos/${repo}`]);
  return has_issues;
}

/** Whether a repo has a label by this name. GitHub matches label names in any case. */
export async function hasLabel(repo: string, label: string): Promise<boolean> {
  const found = await ghJson<{ name: string }[]>(['label', 'list', '-R', repo, '--search', label, '--limit', '100', '--json', 'name']);
  return found.some((l) => l.name.toLowerCase() === label.toLowerCase());
}

/**
 * An issue in `repo` whose body opens with the given text, by URL: how a copy
 * filed on a run that died before recording it is found again. Any trusted
 * author's, not only this login's: each person's host runs under its own
 * login, so the copy may be another runner's. Only the trusted, so nobody
 * else can plant the issue a copy is taken for.
 */
export async function findFiledCopy(targetRepo: string, repo: string, opening: string): Promise<string | null> {
  const [found, who] = await Promise.all([
    ghJson<{ url: string; body: string; author: { login: string } | null }[]>([
      'issue', 'list', '-R', repo, '--state', 'all',
      '--search', `"${opening}" in:body`, '--limit', '20', '--json', 'url,body,author',
    ]),
    trustedAuthors(targetRepo),
  ]);
  return found.find((i) => i.author && who.has(i.author.login) && i.body.startsWith(opening) && !/^\d/.test(i.body.slice(opening.length)))?.url ?? null;
}

/** The labels an issue carries now. */
export async function issueLabels(repo: string, issue: number): Promise<string[]> {
  const out = await gh(['api', `repos/${repo}/issues/${issue}`, '--jq', '.labels[].name']);
  return out.split('\n').map((l) => l.trim()).filter(Boolean);
}

export async function ensureLabel(repo: string, name: string, color: string, description: string): Promise<void> {
  // `--force` makes creation idempotent (updates if it exists).
  await gh(['label', 'create', name, '-R', repo, '--color', color, '--description', description, '--force']);
}

export async function addIssueLabels(repo: string, issue: number, labels: string[]): Promise<void> {
  await gh(['issue', 'edit', String(issue), '-R', repo, ...labels.flatMap((l) => ['--add-label', l])]);
}

export async function removeIssueLabels(repo: string, issue: number, labels: string[]): Promise<void> {
  await gh(['issue', 'edit', String(issue), '-R', repo, ...labels.flatMap((l) => ['--remove-label', l])]);
}

export async function editIssueBody(repo: string, issue: number, body: string): Promise<void> {
  await ghStdin(['issue', 'edit', String(issue), '-R', repo, '--body-file', '-'], body);
}

export async function addPrLabels(repo: string, prUrl: string, labels: string[]): Promise<void> {
  // REST rather than `gh pr edit`: the latter's GraphQL query touches the
  // deprecated Projects-classic field and fails on repos where that's sunset.
  const prNumber = prUrl.match(/\/pull\/(\d+)/)?.[1];
  if (!prNumber) throw new Error(`cannot parse PR number from ${prUrl}`);
  await gh([
    'api', `repos/${repo}/issues/${prNumber}/labels`,
    ...labels.flatMap((l) => ['-f', `labels[]=${l}`]),
  ]);
}

/** Replace a PR's description via REST (avoids `gh pr edit`'s deprecated Projects-classic GraphQL query). */
export async function editPrBody(repo: string, prUrl: string, body: string): Promise<void> {
  const prNumber = prUrl.match(/\/pull\/(\d+)/)?.[1];
  if (!prNumber) throw new Error(`cannot parse PR number from ${prUrl}`);
  await ghStdin(['api', '-X', 'PATCH', `repos/${repo}/pulls/${prNumber}`, '--input', '-'], JSON.stringify({ body }));
}

export async function createIssue(
  repo: string,
  title: string,
  body: string,
  labels: string[],
): Promise<{ number: number; url: string }> {
  const out = await ghStdin(
    ['issue', 'create', '-R', repo, '--title', title, '--body-file', '-', ...labels.flatMap((l) => ['--label', l])],
    body,
  );
  const url = out.trim().split('\n').find((l) => /\/issues\/\d+$/.test(l));
  const number = url?.match(/\/issues\/(\d+)$/)?.[1];
  if (!url || !number) throw new Error(`gh issue create returned no issue URL: ${out.slice(0, 200)}`);
  return { number: Number(number), url };
}

export async function closeIssue(repo: string, issue: number, reason: 'completed' | 'not planned'): Promise<void> {
  await gh(['issue', 'close', String(issue), '-R', repo, '--reason', reason]);
}

export async function commentOnIssue(repo: string, issue: number, body: string): Promise<void> {
  // Via stdin: groom rationales are longer than argv is worth trusting.
  await ghStdin(['issue', 'comment', String(issue), '-R', repo, '--body-file', '-'], body);
}

/** Post a claim (see claims.ts) and return its id, which orders it and takes it down. */
export async function postClaim(repo: string, issue: number, body: string): Promise<number> {
  const out = await ghStdin(['api', `repos/${repo}/issues/${issue}/comments`, '--input', '-', '--jq', '.id'], JSON.stringify({ body }));
  return Number(out.trim());
}

/** The issue's comments since `sinceMs`, by REST: its ids are the order they were posted in. */
export async function commentsSince(repo: string, issue: number, sinceMs: number): Promise<ClaimComment[]> {
  const out = await gh(['api', '--paginate', `repos/${repo}/issues/${issue}/comments?per_page=100&since=${new Date(sinceMs).toISOString()}`,
    '--jq', '.[] | {id, login: (.user.login // ""), body: (.body // ""), createdAt: .created_at} | tojson']);
  return out.split('\n').filter(Boolean).map((l) => JSON.parse(l) as ClaimComment);
}

export async function deleteComment(repo: string, id: number): Promise<void> {
  await gh(['api', '-X', 'DELETE', `repos/${repo}/issues/comments/${id}`]);
}

export async function commentOnPr(repo: string, prUrl: string, body: string): Promise<void> {
  await ghStdin(['pr', 'comment', prUrl, '-R', repo, '--body-file', '-'], body);
}

/**
 * Take a PR out of draft. Cursor opens the implementer's PR itself, and whether
 * it comes out as a draft varies run to run with nothing in the factory's
 * control (four runs in a row stayed drafts; the runs before them did not).
 * A draft waits on nobody, so the factory clears it the moment it labels the PR.
 */
export async function markPrReady(repo: string, prUrl: string): Promise<void> {
  const { isDraft } = await viewPr(repo, prUrl);
  if (isDraft) await gh(['pr', 'ready', prUrl, '-R', repo]);
}

export interface PrCheck {
  name: string;
  /** gh's rollup of a check's state; `cancel` is what gh calls a cancelled run. */
  bucket: 'pass' | 'fail' | 'pending' | 'skipping' | 'cancel';
  link: string;
}

/**
 * The PR's checks as they stand right now. Exit code is 0 even when checks
 * are red because of `--json`; without it gh signals red with a nonzero exit
 * and the wrapper would throw. A PR with no checks at all — a repo without CI,
 * or a fork's first run waiting on a maintainer's approval — makes gh exit
 * nonzero even with `--json`; that is an empty list, not an error.
 */
export async function prChecks(repo: string, prUrl: string): Promise<PrCheck[]> {
  try {
    return await ghJson<PrCheck[]>(['pr', 'checks', prUrl, '-R', repo, '--json', 'name,bucket,link']);
  } catch (err) {
    if (/no checks reported/i.test((err as Error).message)) return [];
    throw err;
  }
}

/** The status checks a branch's rulesets require before anything merges into it. */
export async function requiredChecks(repo: string, branch: string): Promise<string[]> {
  return ghJson<string[]>(['api', `repos/${repo}/rules/branches/${branch}`, '--jq',
    '[.[] | select(.type == "required_status_checks") | .parameters.required_status_checks[].context]']);
}

/**
 * Approve the workflow runs a commit is held on. GitHub holds a fork PR's runs
 * (`action_required`) until a maintainer approves them — a first-time
 * contributor's, by default — and until then the PR has no checks at all.
 * Returns how many runs were approved.
 */
export async function approveHeldRuns(repo: string, sha: string): Promise<number> {
  const ids = await ghJson<number[]>(['api', `repos/${repo}/actions/runs?head_sha=${sha}&status=action_required&per_page=100`, '--jq', '[.workflow_runs[].id]']);
  for (const id of ids) await gh(['api', '-X', 'POST', `repos/${repo}/actions/runs/${id}/approve`]);
  return ids.length;
}

/**
 * Wait for a PR's checks to settle, and return the failing ones. A repo with no
 * checks settles once `graceMs` has passed with none appearing — GitHub
 * registers a fresh push's check runs some seconds after the push, so a PR read
 * the moment it opens shows none even where CI is about to run (one PR was
 * reported "checks none" and its red lint never went back). With
 * `expectChecks`, runs were just approved and an empty list waits until
 * `maxWaitMs`. Gives up after `maxWaitMs` and treats whatever is still pending
 * as not failing: a slow CI is not the implementer's fault, and the human sees
 * the real state on the PR either way.
 */
export async function awaitPrChecks(
  repo: string,
  prUrl: string,
  opts: { maxWaitMs: number; pollMs: number; expectChecks?: boolean; graceMs?: number; log?: (msg: string) => void },
): Promise<{ failed: PrCheck[]; settled: boolean }> {
  const started = Date.now();
  const deadline = started + opts.maxWaitMs;
  for (;;) {
    const checks = await prChecks(repo, prUrl);
    const pending = checks.filter((c) => c.bucket === 'pending');
    const unregistered = checks.length === 0 && (opts.expectChecks === true || Date.now() - started < (opts.graceMs ?? 0));
    const waiting = pending.length > 0 || unregistered;
    if (!waiting) return { failed: checks.filter((c) => c.bucket === 'fail'), settled: true };
    if (Date.now() > deadline) return { failed: checks.filter((c) => c.bucket === 'fail'), settled: false };
    opts.log?.(`${prUrl}: ${pending.length > 0 ? `${pending.length} check(s) still running` : 'waiting for its checks to register'}`);
    await new Promise((r) => setTimeout(r, opts.pollMs));
  }
}

export async function closePr(repo: string, prUrl: string, comment: string): Promise<void> {
  await gh(['pr', 'close', prUrl, '-R', repo, '--comment', comment]);
}

const REVIEW_PR_FIELDS = 'number,url,title,state,isDraft,body,author,headRefOid,baseRefName,isCrossRepository,labels,comments';

/**
 * PRs in one state, whoever opened them: the review phase's candidates. Closed
 * ones are the unmerged, most recently updated first — an author replying to a
 * close updates the PR, however old its number.
 */
export async function listPrsForReview(repo: string, state: 'open' | 'closed', limit: number): Promise<ReviewPr[]> {
  const recent = state === 'closed' ? ['--search', 'is:unmerged sort:updated-desc'] : [];
  return ghJsonWithComments<ReviewPr>(repo, ['pr', 'list', '-R', repo, '--state', state, ...recent, '--limit', String(limit), '--json', REVIEW_PR_FIELDS]);
}

export async function viewPrForReview(repo: string, prUrl: string): Promise<ReviewPr & { files: { path: string }[] }> {
  const [pr, who] = await Promise.all([ghJson<ReviewPr & { files: { path: string }[] }>(['pr', 'view', prUrl, '-R', repo, '--json', `${REVIEW_PR_FIELDS},files`]), trustedAuthors(repo)]);
  return { ...pr, comments: distrustMarkers(pr.comments, who) };
}

/** Dependabot's open PRs: the dependency phase's candidates. */
export async function listDependabotPrs(repo: string): Promise<DepsPr[]> {
  return ghJsonWithComments<DepsPr>(repo, ['pr', 'list', '-R', repo, '--author', 'app/dependabot', '--state', 'open', '--limit', '50',
    '--json', 'number,url,title,isDraft,headRefName,headRefOid,files,comments']);
}

/** Every page of a list endpoint, one `jq`-shaped object per item. */
async function ghApiList<T>(path: string, jq: string): Promise<T[]> {
  const out = await gh(['api', '--paginate', path, '--jq', jq]);
  return out.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l) as T);
}

/** The repo's open Dependabot alerts. Throws when the token cannot read them or they are off. */
export async function listDependabotAlerts(repo: string): Promise<DependabotAlert[]> {
  return ghApiList(`repos/${repo}/dependabot/alerts?state=open&per_page=100`, `.[] | {
    kind: "dependabot", number, severity: .security_advisory.severity, url: .html_url,
    ecosystem: .dependency.package.ecosystem, package: .dependency.package.name,
    manifest: .dependency.manifest_path, scope: .dependency.scope,
    ghsa: .security_advisory.ghsa_id, advisory: .security_advisory.summary,
    vulnerableRange: .security_vulnerability.vulnerable_version_range,
    patched: .security_vulnerability.first_patched_version.identifier }`);
}

/**
 * The repo's open code scanning alerts that carry a security severity — a
 * quality finding has none. Throws when the token cannot read them or code
 * scanning has never run.
 */
export async function listCodeScanningAlerts(repo: string): Promise<CodeScanningAlert[]> {
  return ghApiList(`repos/${repo}/code-scanning/alerts?state=open&per_page=100`, `.[] | select(.rule.security_severity_level != null) | {
    kind: "code-scanning", number, severity: .rule.security_severity_level, url: .html_url,
    tool: .tool.name, rule: .rule.id, ruleDescription: .rule.description,
    path: .most_recent_instance.location.path, line: .most_recent_instance.location.start_line,
    message: .most_recent_instance.message.text }`);
}

/**
 * The repo's privately reported vulnerabilities not yet closed or published —
 * those in triage, and the drafts, which a maintainer's own report is born as
 * — each with its whole description. Which of them the factory still owes an
 * answer is `openReports`' call. Throws when the token cannot read them.
 */
export async function listAdvisoryReports(repo: string): Promise<AdvisoryReport[]> {
  const list = (state: 'triage' | 'draft') => ghApiList<AdvisoryReport>(`repos/${repo}/security-advisories?state=${state}&per_page=100`, `.[] | {
    kind: "advisory", ghsa: .ghsa_id, state: "${state}", severity, url: .html_url, summary, description: (.description // ""),
    cwes: [.cwes[]? | (.cwe_id + " " + .name)], reporter: .author.login, createdAt: .created_at,
    cvss: .cvss.vector_string, affected: [.vulnerabilities[]? | .vulnerable_version_range // empty] }`);
  const [triage, draft] = await Promise.all([list('triage'), list('draft')]);
  return [...triage, ...draft];
}

/**
 * The repo's draft advisories — reports accepted but not yet closed or
 * published — with their descriptions, where the factory's acceptance note
 * names the fix PR. Throws when the token cannot read them.
 */
export async function listAcceptedReports(repo: string): Promise<{ ghsa: string; summary: string; description: string }[]> {
  return ghApiList(`repos/${repo}/security-advisories?state=draft&per_page=100`, `.[] | { ghsa: .ghsa_id, summary, description: (.description // "") }`);
}

/**
 * Write the factory's assessment onto a reported advisory: the note goes at
 * the end of its description, under a rule, where the reporter and the
 * maintainers read it — the advisory has no comment API — and the severity
 * and state change with it when asked. `draft` accepts a report, `closed`
 * rejects it or finishes it once its fix merged; both are a human's to undo
 * from the advisory's page. The
 * description is re-read first so a line someone added since the tick read
 * it is kept.
 */
export async function annotateAdvisory(repo: string, ghsa: string, note: string, change: { severity?: Severity; state?: 'draft' | 'closed' } = {}): Promise<void> {
  const current = await gh(['api', `repos/${repo}/security-advisories/${ghsa}`, '--jq', '.description // ""']);
  const body: Record<string, string> = { description: `${current.trimEnd()}\n\n---\n\n${note.trim()}\n` };
  if (change.severity) body.severity = change.severity;
  if (change.state) body.state = change.state;
  await ghStdin(['api', '-X', 'PATCH', `repos/${repo}/security-advisories/${ghsa}`, '--input', '-'], JSON.stringify(body));
}

/**
 * Dismiss a code scanning alert as a false positive, with the reason on the
 * alert. Reversible: reopening it in the security tab undoes this.
 */
export async function dismissCodeScanningAlert(repo: string, number: number, comment: string): Promise<void> {
  await gh(['api', '-X', 'PATCH', `repos/${repo}/code-scanning/alerts/${number}`,
    '-f', 'state=dismissed', '-f', 'dismissed_reason=false positive', '-f', `dismissed_comment=${comment.slice(0, 280)}`]);
}

/**
 * Whether a PR merges cleanly into its base. GitHub works this out lazily: after
 * a merge to the base it answers `UNKNOWN` until asked, then computes it in a
 * few seconds. That is exactly when a conflict appears — the babysitter merges
 * and then starts the tick — so ask again for up to ~30s before settling for it.
 */
export async function prMergeable(
  repo: string,
  prUrl: string,
  opts: { attempts?: number; delayMs?: number } = {},
): Promise<{ mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN'; baseRefName: string }> {
  const { attempts = 10, delayMs = 3_000 } = opts;
  for (let i = 1; ; i++) {
    const pr = await ghJson<{ mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN'; baseRefName: string }>(
      ['pr', 'view', prUrl, '-R', repo, '--json', 'mergeable,baseRefName']);
    if (pr.mergeable !== 'UNKNOWN' || i >= attempts) return pr;
    await new Promise((r) => setTimeout(r, delayMs));
  }
}

/** Close without a comment of gh's own: the factory's stamped comment is posted first. */
export async function closePrQuietly(repo: string, prUrl: string): Promise<void> {
  await gh(['pr', 'close', prUrl, '-R', repo]);
}

export async function reopenPr(repo: string, prUrl: string): Promise<void> {
  await gh(['pr', 'reopen', prUrl, '-R', repo]);
}

/**
 * Squash-merge exactly `sha`: GitHub refuses if the head has moved since. Not
 * with `--admin` — the factory's token can bypass the repo's rules, and a merge
 * that needed to is one the repo's rules said no to. The one exception a
 * deployment may ask for is `bypassApproval` (see approvalIsAllThatIsMissing).
 */
export async function mergePr(repo: string, prUrl: string, sha: string, body?: string, opts: { bypassApproval?: boolean } = {}): Promise<void> {
  // Reviews merge in parallel, and two landing in the same second race: GitHub
  // refuses the loser with "Base branch was modified" (#1415 lost to #1418).
  // Nothing about the PR is wrong, so the merge is simply tried again.
  let approved = false;
  let admin = false;
  for (let attempt = 1; ; attempt++) {
    try {
      await gh(['pr', 'merge', prUrl, '-R', repo, '--squash', '--match-head-commit', sha, ...(admin ? ['--admin'] : []), ...(body !== undefined ? ['--body', body] : [])]);
      return;
    } catch (err) {
      const message = (err as Error).message;
      if (!approved && /base branch policy prohibits/i.test(message)) {
        approved = true;
        if (await approveIfRequired(repo, prUrl, sha)) continue;
        if (opts.bypassApproval && await approvalIsAllThatIsMissing(repo, prUrl)) {
          admin = true;
          continue;
        }
      }
      if (attempt >= 4 || !/base branch was modified/i.test(message)) throw err;
      await new Promise((r) => setTimeout(r, attempt * 5_000));
    }
  }
}

/**
 * Where the base branch wants an approving review before a merge, the
 * factory's decision to merge is that review: it approves as the runner's
 * account and the merge is tried again. False when no review is what holds the
 * PR, or when GitHub will not take one from this account — nobody approves
 * their own PR, so one the factory opened itself still waits for a person.
 */
async function approveIfRequired(repo: string, prUrl: string, sha: string): Promise<boolean> {
  try {
    const { reviewDecision } = await ghJson<{ reviewDecision: string }>(['pr', 'view', prUrl, '-R', repo, '--json', 'reviewDecision']);
    if (reviewDecision !== 'REVIEW_REQUIRED') return false;
    await gh(['pr', 'review', prUrl, '-R', repo, '--approve', '--body', `🏭 Approving ${sha.slice(0, 12)}: the factory's review answered merge.`]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether an approving review is the only thing GitHub's rules still want of a
 * PR: it has no conflict, every check that reported passed, and every check the
 * base branch requires did report. Only then may a deployment that set
 * `merge.bypassApproval` merge with `--admin`: where the runner's account
 * stands in for a service account, nobody can give its own PRs the approval a
 * branch asks for. `--admin` would pass a red or missing check too, so this
 * reads the checks itself rather than trusting the caller to have.
 */
export async function approvalIsAllThatIsMissing(repo: string, prUrl: string): Promise<boolean> {
  try {
    const pr = await ghJson<{ reviewDecision: string; mergeable: string; baseRefName: string }>(
      ['pr', 'view', prUrl, '-R', repo, '--json', 'reviewDecision,mergeable,baseRefName']);
    if (pr.reviewDecision !== 'REVIEW_REQUIRED' || pr.mergeable !== 'MERGEABLE') return false;
    const checks = await prChecks(repo, prUrl);
    if (checks.some((c) => c.bucket !== 'pass' && c.bucket !== 'skipping')) return false;
    const reported = new Set(checks.map((c) => c.name));
    return (await requiredChecks(repo, pr.baseRefName)).every((name) => reported.has(name));
  } catch {
    return false;
  }
}

export interface UserProfile {
  login: string;
  name: string | null;
  id: number;
}

/** A GitHub user's login, display name, and numeric id (cached per process). */
export function userProfile(login: string): Promise<UserProfile> {
  const key = login.toLowerCase();
  let pending = profileCache.get(key);
  if (!pending) {
    pending = ghJson<{ login: string; name?: string | null; id: number }>(['api', `users/${encodeURIComponent(login)}`])
      .then((u) => ({ login: u.login || login, name: u.name?.trim() || null, id: u.id }))
      .catch((err) => {
        profileCache.delete(key);
        throw err;
      });
    profileCache.set(key, pending);
  }
  return pending;
}

/** A GitHub user's numeric id: what a noreply co-author address is built on. */
export async function userId(login: string): Promise<number> {
  return (await userProfile(login)).id;
}

/** Fetch an issue's author and body (for resolving a closed parent epic's requester). */
export async function fetchIssueAuthor(repo: string, issue: number): Promise<{ author: string | null; body: string } | null> {
  try {
    const data = await ghJson<{ user?: { login?: string } | null; body?: string | null }>(['api', `repos/${repo}/issues/${issue}`]);
    return { author: data.user?.login ?? null, body: data.body ?? '' };
  } catch {
    return null;
  }
}

/**
 * A user's role on the repo — `admin`, `maintain`, `write`, `triage`, `read` —
 * or `none` for someone who is not a collaborator (GitHub answers 404). The
 * `.github/` rule reads this: it is about who could already run workflows with
 * the repo's secrets.
 */
export async function collaboratorPermission(repo: string, login: string): Promise<string> {
  try {
    return (await ghJson<{ role_name: string }>(['api', `repos/${repo}/collaborators/${login}/permission`])).role_name;
  } catch (err) {
    if (/404|Not Found/i.test((err as Error).message)) return 'none';
    throw err;
  }
}

/** Extract the target issue number from a PR body (`Closes: #N`, `Closes #N`, `Part of #N`, or bare `#N`, ignoring `Epic: #N`). */
export function linkedIssueNumber(prBody: string): number | null {
  const close = prBody.match(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+#(\d+)/i);
  if (close) return Number(close[1]);
  const partOf = prBody.match(/\bpart\s+of:?\s+#(\d+)/i);
  if (partOf) return Number(partOf[1]);
  const withoutEpic = prBody.replace(/^Epic:\s*#\d+\s*$/gim, '');
  const bare = withoutEpic.match(/#(\d+)/);
  return bare ? Number(bare[1]) : null;
}
