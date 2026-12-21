// MuseCodeWorker: CodingWorker implemented on local Muse Code sessions over
// the Muse Session Protocol, via `@muse-code/sdk` (pinned 1.4.25).
//
// Where CursorWorker talks to a cloud API, this one spawns a `muse serve`
// host per session and drives turns with `session.run`. It is the default
// runtime. The controller sees the same handoffs either way; the differences
// live here:
//
//   - The workspace is ours. Cursor cloned the repo and opened the PR itself;
//     here the worker clones at `startingRef`, puts the agent on a branch, and
//     the agent pushes and opens the PR with `gh` because the prompt says to
//     — the same model as claudeCodeWorker.ts.
//   - A run is a turn on a session, not a remote status to poll. `start`
//     kicks off the first `session.run` WITHOUT awaiting it; `awaitResult`
//     awaits the stored promise. The budget is enforced by the turn's
//     AbortSignal.
//   - Follow-ups are `session.run` again on the same session, which is
//     exactly Cursor's "same agent, same branch".
//   - Usage comes from the turn's own result, as reported by the host.
//
// The SDK path is used deliberately: the CLI headless form (`muse exec ...`)
// is documented only in search excerpts, and this environment cannot reach
// dev.meta.ai to verify its flags against the shipped binary, so nothing here
// is built on `muse exec` and no claim about its flags is made anywhere in
// this worker or its docs.
//
// Auth is `META_API_KEY` for the runner (CI). A login the SDK can use is the
// other path `check()` names; this worker does not probe for a login file,
// because the SDK documents none to probe for.
//
// The session runs with approval mode `allowAll`: the counterpart of
// claude-code's `--dangerously-skip-permissions` and of the latitude a Cursor
// agent has in its VM. Run it somewhere you would let an agent run.

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { MuseClient } from '@muse-code/sdk';
import {
  Gate, prUrlIn, sumUsage,
} from './claudeCodeWorker.ts';
import { headroomWait, type SubscriptionUsage } from './claudeCodeWorker.ts';
import { GITHUB_APP_SECRET_ENV_VARS } from './githubApp.ts';
import { findDocker, findGh, installBin, machinePaths, type MachinePaths } from './localMachine.ts';
import { branchPushed, headBranch, prepareLocalWorkspace, sweepWorkspaces } from './localWorkspace.ts';
import {
  RunBudgetExceeded,
  type CodingWorker, type ModelSpec, type RunHandle, type RunResult, type StartOptions, type TokenUsage,
} from './types.ts';

/** After aborting a turn, how long to wait for it to end before giving up on
 *  the wrap-up turn and ending the run. */
const ABORT_GRACE_MS = 30_000;
/** The last turn a run gets when its budget runs out, and what it is told. */
const WRAP_UP_MINUTES = 15;
const WRAP_UP_NOTE = `Your time budget has run out, and this is your last turn: about ${WRAP_UP_MINUTES} minutes. Stop verifying. Commit what you have and publish it as your task says: push, open the PR if your task opens one, and end as your task asks you to end. Say in the PR what you did not get to verify. If the work is not worth publishing as it stands, say why in a few lines and stop.`;
/** An implementer that ends its turn with no PR is asked once more. */
const MAX_NO_PR_RESUMES = 1;
const NO_PR_RESUME_NOTE = 'Your turn ended without a pull request. This session ends when your turn does, so nothing you were waiting for (a background command, a test run, a server) is still going, and nobody will answer a question. If the work is done or nearly so, finish it now: verify in the foreground, commit, push, open the PR, and end with its URL. If you concluded that no pull request should be opened (the issue should not be built as scoped, or your task says when to open none), give that answer again, complete, with the closing line your task asks for if it asks for one, and stop.';

/**
 * The slice of the SDK this worker uses, written structurally so tests can
 * drive the worker with a fake host: no credentials, no `muse` binary. The
 * real `MuseClient`/`Session` satisfy these shapes.
 */
export interface MuseRunResultLike {
  /** The SDK's TurnOutcome, structurally: `kind` plus whatever params the
   *  terminal carried. `params` stays `unknown` because the union's members
   *  share no properties — a narrower shape would not accept the real SDK
   *  result. Read the terminal with `turnTerminalOf`. */
  outcome: { kind: string; params?: unknown };
  finalText: string | undefined;
  usage?: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number } | undefined;
}

/** The turn's terminal (`completed` | `failed` | `cancelled`), when the
 *  outcome carried one. */
export function turnTerminalOf(outcome: MuseRunResultLike['outcome']): string | undefined {
  const params = outcome.params;
  if (typeof params === 'object' && params !== null && 'terminal' in params) {
    const terminal = (params as { terminal?: unknown }).terminal;
    return typeof terminal === 'string' ? terminal : undefined;
  }
  return undefined;
}

/** The turn's duration in ms, when the outcome carried one. */
export function turnDurationMsOf(outcome: MuseRunResultLike['outcome']): number | undefined {
  const params = outcome.params;
  if (typeof params === 'object' && params !== null && 'durationMs' in params) {
    const ms = (params as { durationMs?: unknown }).durationMs;
    return typeof ms === 'number' ? ms : undefined;
  }
  return undefined;
}

export interface MuseSessionLike {
  readonly sessionId: string;
  run(input: string, options?: { signal?: AbortSignal }): Promise<MuseRunResultLike>;
  setModel?(selection: { modelId: string }): Promise<unknown>;
  setReasoningEffort?(effort: string): Promise<unknown>;
}

export interface MuseClientLike {
  startSession(options: { workspaceRoot: string; approvalMode?: 'allowAll' }): Promise<MuseSessionLike>;
  close(): Promise<void>;
}

export interface MuseCodeWorkerOptions {
  /** The `muse` executable. launchd and CI rarely have ~/.local/bin on PATH. */
  bin: string;
  repoUrl: string;
  /** Commit every agent starts from. See CursorWorkerOptions.startingRef. */
  startingRef: string | null;
  model: ModelSpec | null;
  maxRunMinutes: number;
  /** Where clones live; one subdirectory per session. */
  workRoot: string;
  /** Token the agent's `git push` and `gh` use. Null = the machine's own
   *  credentials (gh login, git credential helper), which is the local case. */
  ghToken: string | null;
  /** With GitHub App auth: mints a fresh installation token. The worker keeps
   *  it in `machine.tokenFile` (0600), refreshed every 40 minutes, where the
   *  `gh` shim and the git credential helper read it, so a session longer than
   *  the token's hour still pushes. As claudeCodeWorker.ts does. */
  resolveGhToken?: () => Promise<string | null>;
  /** Where the machine's shared files live. Default: `<workRoot>/../machine`. */
  machineRoot?: string;
  /** Sessions that run at once; the rest queue. Default: no limit. */
  maxSessions?: number;
  /** Spawns the SDK host. Injectable for tests; the default spawns a real
   *  `muse serve` host. */
  spawnClient?: (bin: string) => Promise<MuseClientLike>;
  /** The Meta-account login `muse` would use when META_API_KEY is unset: a
   *  line from `muse usage`, or null when no account is logged in. Injectable
   *  for tests; the default runs `<bin> usage`. */
  readAccount?: (bin: string) => Promise<string | null>;
  /** No session starts while a Meta account's usage window is at this percent
   *  or past it, as on the claude-code worker: it waits for the reset, since
   *  a turn started then fails at once with 429 and spends a hand-back or a
   *  groom. Null: never wait. Ignored when META_API_KEY bills an API team. */
  pauseAtUsagePercent?: number | null;
  /** The account's usage windows; injectable for tests. Null when unreadable. */
  readUsage?: (bin: string) => Promise<SubscriptionUsage | null>;
  log?: (msg: string) => void;
}

/** `muse usage --json` as windows, without META_API_KEY: the Meta account's
 *  five-hour and weekly allowance. Null when no account is logged in or
 *  `muse` cannot say. */
export function readMuseUsage(bin: string): Promise<SubscriptionUsage | null> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env['META_API_KEY'];
  return new Promise((res) => {
    execFile(bin, ['usage', '--json'], { env, timeout: 20_000 }, (err, stdout) => {
      if (err) return res(null);
      try {
        res(parseMuseUsage(JSON.parse(stdout)));
      } catch {
        res(null);
      }
    });
  });
}

/** `muse usage --json`'s allowance as windows; null when it holds none. */
export function parseMuseUsage(json: unknown): SubscriptionUsage | null {
  const allowance = (json as { allowance?: Record<string, { usedPercent?: unknown; resetsAtMs?: unknown } | null> } | null)?.allowance;
  if (!allowance) return null;
  const windows: SubscriptionUsage = [];
  for (const [key, name] of [['window', 'five-hour'], ['weekly', 'weekly']] as const) {
    const w = allowance[key];
    if (!w || typeof w.usedPercent !== 'number') continue;
    windows.push({ name, utilization: w.usedPercent, resetsAt: typeof w.resetsAtMs === 'number' ? w.resetsAtMs : null });
  }
  return windows.length ? windows : null;
}

/** `muse usage` without META_API_KEY: its first line when a Meta account is
 *  logged in, null when none is (or `muse` cannot say). */
export function readMuseAccount(bin: string): Promise<string | null> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env['META_API_KEY'];
  return new Promise((res) => {
    execFile(bin, ['usage'], { env, timeout: 20_000 }, (err, stdout, stderr) => {
      const text = `${stdout}\n${stderr}`.trim();
      if (err || /not logged in/i.test(text)) return res(null);
      res(text.split('\n').find((l) => l.trim())?.trim().slice(0, 160) ?? 'logged in');
    });
  });
}

/** One `session.run` invocation. */
interface Run {
  sessionId: string;
  promise: Promise<MuseRunResultLike>;
  abort: AbortController;
  startedAt: number;
  /** Work time the same task already spent in runs the budget cut off. */
  priorMs: number;
  /** Whether this is the last turn a run gets after its budget ran out. */
  wrappedUp: boolean;
  /** How many times it ended with no PR and was asked to finish. */
  noPrResumes: number;
}

/** One agent: a host, a session, a clone, and every turn made in it. */
interface Session {
  client: MuseClientLike;
  session: MuseSessionLike;
  workspace: string;
  name: string | undefined;
  branch: string | null;
  /** The existing PR whose branch this session works on, when started on one. */
  prUrl: string | null;
  /** The model this session runs, follow-ups included. */
  model: ModelSpec | null;
  /** Whether a turn that ends with no PR is asked to finish one. */
  expectsPr: boolean;
  usage: TokenUsage[];
  /** Its host has been closed: a read-only session is, once its turn ends. */
  closed?: boolean;
}

/** The factory's ModelSpec, written for Cursor's parameter shape, as a Muse
 *  reasoning effort. `effort` / `reasoning_effort` map; anything else
 *  Cursor-specific is dropped. Same config, either worker. */
export function reasoningEffortOf(model: ModelSpec | null): string | undefined {
  const effort = model?.params?.['effort'] ?? model?.params?.['reasoning_effort'];
  if (!effort) return undefined;
  const known = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
  return known.includes(effort) ? effort : undefined;
}

/**
 * Token usage from a turn's result. The SDK's `cachedTokens` is
 * provider-convention-dependent — inside or beside `inputTokens` — so it is
 * never added to the total; only the cache reads and writes the host breaks
 * out are counted, as the factory's own TokenUsage counts them.
 */
export function usageFromMuse(usage: NonNullable<MuseRunResultLike['usage']>): TokenUsage {
  const inputTokens = usage.inputTokens;
  const outputTokens = usage.outputTokens;
  const cacheReadTokens = usage.cacheReadTokens ?? 0;
  const cacheWriteTokens = usage.cacheWriteTokens ?? 0;
  return {
    inputTokens,
    outputTokens,
    cacheWriteTokens,
    cacheReadTokens,
    totalTokens: inputTokens + outputTokens + cacheWriteTokens + cacheReadTokens,
  };
}

/**
 * A turn's terminal state, from the SDK's outcome. A failed or cancelled turn
 * still resolves (the README says so); the outcome is what tells. `completed`
 * with a `failed` terminal is a run that ended, not one that finished.
 */
export function turnStatus(result: MuseRunResultLike): { status: 'FINISHED' | 'ERROR' | 'CANCELLED'; reason?: string } {
  const { kind } = result.outcome;
  const terminal = turnTerminalOf(result.outcome);
  if (kind === 'completed') {
    if (terminal === 'completed') return { status: 'FINISHED' };
    if (terminal === 'cancelled') return { status: 'CANCELLED', reason: 'turn cancelled' };
    return { status: 'ERROR', reason: `turn ended ${terminal ?? 'failed'}` };
  }
  if (kind === 'unqueued') return { status: 'CANCELLED', reason: 'turn was unqueued before it ran' };
  return { status: 'ERROR', reason: `turn ended without a terminal (${kind})` };
}

/** What the agent is told about its machine — the counterpart of the cloud
 *  environment Cursor's agents got for free. The SDK has no system-prompt
 *  seam, so the note rides in the prompt itself, never in the factory's
 *  prompts, which stay worker-agnostic. */
export function museMachineNote(opts: { repoUrl: string; ref: string | null; branch: string | null; prUrl?: string | null; pushOnly?: boolean }): string {
  const foreground = 'This session ends when your turn ends: run every check in the foreground and wait for it, never stop to wait for something still running.';
  if (opts.prUrl && opts.branch) {
    return `You are working in a local clone of ${opts.repoUrl}, on branch \`${opts.branch}\`: the head of ${opts.prUrl}. Stay on it. Commit your work there and \`git push origin ${opts.branch}\`; that updates the PR. \`gh\` and \`git push\` are already authenticated. Do not open another PR, and do not merge this one. ${foreground}`;
  }
  const where = `You are working in a local clone of ${opts.repoUrl}${opts.ref ? ` checked out at ${opts.ref}` : ''}.`;
  if (!opts.branch) {
    return `${where} Read and run what you need, but this session makes no changes to the repository and pushes nothing. Put your report in your final message; it is read by a program, so end with the lines it asks for.`;
  }
  if (opts.pushOnly) {
    return `${where} You are on branch \`${opts.branch}\`. Commit and push to it only as your task says; \`gh\` and \`git push\` are already authenticated. The factory opens any pull request from what you push, so do not run \`gh pr create\`. ${foreground}`;
  }
  return `${where} You are on branch \`${opts.branch}\`; stay on it. Commit your work there, push it to origin, and open the pull request with \`gh pr create\` — \`gh\` and \`git push\` are already authenticated. The PR must exist before you finish, and your final message must include its URL. Do not merge it. ${foreground}`;
}

const sleep = (ms: number) => new Promise<void>((res) => setTimeout(res, ms));

/** Whether a model is one Muse Code serves. Every Muse catalog id is `muse-…`;
 *  the ids a phase may name for another runtime (`claude-opus-5-5` as
 *  review.model, `grok-4.7` as Cursor's default) are not, and a Muse host
 *  rejects them with "runtime effective model is unavailable". */
export function isMuseModel(model: ModelSpec | null | undefined): boolean {
  return !!model && model.id.startsWith('muse-');
}
/** An installation token lasts an hour; refresh well inside it. */
const TOKEN_REFRESH_INTERVAL_MS = 40 * 60_000;

export class MuseCodeWorker implements CodingWorker {
  readonly runsEndWithProcess = true;
  private readonly runs = new Map<string, Run>();
  private readonly sessions = new Map<string, Session>();
  /** The sessions this machine runs at once. Between turns a session holds no place. */
  private readonly turns: Gate;
  private readonly machine: MachinePaths;
  private currentGhToken: string | null;
  private tokenRefresher: NodeJS.Timeout | null = null;
  private headroom: Promise<void> | null = null;

  constructor(private readonly opts: MuseCodeWorkerOptions) {
    const m = opts.repoUrl.match(/github\.com[/:]([^/]+)\/([^/.]+)/);
    if (!m) throw new Error(`MuseCodeWorker: cannot read owner/repo from ${opts.repoUrl}`);
    this.turns = new Gate(opts.maxSessions ?? Infinity);
    this.currentGhToken = opts.ghToken;
    mkdirSync(opts.workRoot, { recursive: true });
    sweepWorkspaces(opts.workRoot);
    this.machine = machinePaths(opts.machineRoot ?? resolve(opts.workRoot, '..', 'machine'));
    if (opts.resolveGhToken) installBin(this.machine, findDocker(this.machine), { gh: findGh(this.machine) });
    // A tick that dies must not leave `muse serve` hosts running headless on
    // the machine with nobody to read their result.
    const closeAll = () => {
      if (this.tokenRefresher) clearInterval(this.tokenRefresher);
      for (const session of this.sessions.values()) void session.client.close().catch(() => {});
    };
    process.once('exit', closeAll);
    for (const sig of ['SIGINT', 'SIGTERM'] as const) {
      process.once(sig, () => { closeAll(); process.exit(sig === 'SIGINT' ? 130 : 143); });
    }
  }

  get startingRef(): string | null {
    return this.opts.startingRef;
  }

  private log(msg: string): void {
    this.opts.log?.(msg);
  }

  private spawnClient(): Promise<MuseClientLike> {
    if (this.opts.spawnClient) return this.opts.spawnClient(this.opts.bin);
    return MuseClient.spawn({
      museBin: this.opts.bin,
      // No shell sandbox: an agent pushes, runs `gh`, Docker and the live
      // test, which Muse's sandbox (proxy-only network) would refuse, and on
      // a host that denies unprivileged user namespaces (Ubuntu 24.04's
      // AppArmor default) bubblewrap fails before any command runs. The
      // counterpart of claude-code's --dangerously-skip-permissions.
      args: ['serve', '--disable-sandbox'],
      env: this.hostEnv(),
      clientInfo: { name: 'vigil_factory', version: '0.1.0' },
    });
  }

  /** The env a `muse serve` host, and so every agent command, inherits. App
   *  private-key vars are stripped so an agent only ever sees short-lived
   *  tokens; with App auth the `gh` shim, which reads the refreshed token,
   *  comes first on PATH. */
  private hostEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const secret of GITHUB_APP_SECRET_ENV_VARS) delete env[secret];
    if (this.currentGhToken) {
      env['GH_TOKEN'] = this.currentGhToken;
      env['GITHUB_TOKEN'] = this.currentGhToken;
    }
    if (this.opts.resolveGhToken) env['PATH'] = `${this.machine.bin}:${process.env['PATH'] ?? ''}`;
    return env;
  }

  /** Refreshes the GitHub App installation token into `machine.tokenFile` (0600). */
  private async refreshGhToken(): Promise<string | null> {
    if (!this.opts.resolveGhToken) return this.currentGhToken;
    const tok = await this.opts.resolveGhToken();
    this.currentGhToken = tok;
    if (tok) {
      mkdirSync(this.machine.root, { recursive: true });
      writeFileSync(this.machine.tokenFile, tok, { mode: 0o600 });
      chmodSync(this.machine.tokenFile, 0o600);
      if (!this.tokenRefresher) {
        this.tokenRefresher = setInterval(() => {
          void this.refreshGhToken().catch((err: Error) => this.log(`GitHub App token refresh failed: ${err.message}`));
        }, TOKEN_REFRESH_INTERVAL_MS);
        this.tokenRefresher.unref();
      }
    }
    return tok;
  }

  /**
   * Verify the binary runs before any clone is made: spawn a `muse serve`
   * host and close it again, so a missing binary or a host that cannot start
   * fails here with the host's own error rather than mid-run. Then auth: the
   * runner's path is either `META_API_KEY` or a Meta account logged in with
   * `muse login`. The two are billed differently: the key's API team pays per
   * use, the account spends its subscription allowance, and the key wins
   * whenever it is set. So the log says which one this run spends.
   */
  async check(): Promise<string> {
    let client: MuseClientLike;
    try {
      client = await this.spawnClient();
    } catch (err) {
      throw new Error(
        `Muse Code host not runnable as "${this.opts.bin} serve" (${(err as Error).message}). Install it, or point FACTORY_MUSE_BIN at it.`,
      );
    }
    await client.close().catch(() => {});
    if (process.env['META_API_KEY']) {
      return "muse serve host started and closed; META_API_KEY is set, so runs are billed to that API key's team, not a Meta account's subscription";
    }
    const account = await (this.opts.readAccount ?? readMuseAccount)(this.opts.bin);
    if (!account) {
      throw new Error(
        'MuseCodeWorker: no auth for the Muse Code host: META_API_KEY is not set and no Meta account is logged in. Run `muse login` as this user to spend a Meta account\'s subscription, or set META_API_KEY to bill an API team.',
      );
    }
    return `muse serve host started and closed; Meta account logged in, so runs spend its subscription (${account})`;
  }

  /** The model a run gets: the one its phase names (a review's, an epic
   *  groom's) when Muse serves it, else this worker's own. A phase model meant
   *  for another runtime is said once per run, not failed on. */
  private modelFor(requested: ModelSpec | undefined, name?: string): ModelSpec | null {
    if (!requested) return this.opts.model;
    if (isMuseModel(requested)) return requested;
    if (name) this.log(`${name} names ${requested.id}, which Muse Code does not serve; running ${this.opts.model?.id ?? "the host's default model"}`);
    return this.opts.model;
  }

  /**
   * Resolves once a session may start: at once, unless the Meta account's
   * usage is at `pauseAtUsagePercent` or past it; then at a minute past the
   * reset. One wait is shared by every session that asks meanwhile.
   */
  private awaitHeadroom(): Promise<void> {
    this.headroom ??= this.waitForHeadroom().finally(() => { this.headroom = null; });
    return this.headroom;
  }

  private async waitForHeadroom(): Promise<void> {
    const pauseAt = this.opts.pauseAtUsagePercent ?? null;
    if (pauseAt === null || process.env['META_API_KEY']) return;
    for (;;) {
      const usage = await (this.opts.readUsage ?? readMuseUsage)(this.opts.bin);
      if (!usage) return;
      const wait = headroomWait(usage, pauseAt, Date.now());
      if (!wait) return;
      const windows = wait.full.map((w) => `${w.name} ${w.utilization}%`).join(', ');
      this.log(`Muse subscription usage at ${windows} (pausing at ${pauseAt}%): no session starts until ${new Date(wait.untilMs).toISOString()}`);
      await sleep(wait.untilMs - Date.now() + 60_000);
    }
  }

  /** Waits for a place among the sessions this machine runs at once. */
  private async enterTurn(name: string): Promise<void> {
    await this.awaitHeadroom();
    if (this.turns.tryEnter()) return;
    this.log(`${this.turns.size} muse sessions running, the machine's limit${this.turns.waiting ? `, and ${this.turns.waiting} waiting` : ''}; ${name} waits for one to end`);
    return this.turns.enter();
  }

  /** Starts a turn; its place is given up when the turn's promise settles. */
  private async launch(sessionId: string, session: Session, prompt: string, carried?: Pick<Run, 'priorMs' | 'wrappedUp' | 'noPrResumes'>, entered = false): Promise<RunHandle> {
    if (!entered) await this.enterTurn(session.name ?? sessionId);
    const abort = new AbortController();
    const run: Run = {
      sessionId,
      promise: session.session.run(prompt, { signal: abort.signal }),
      abort,
      startedAt: Date.now(),
      priorMs: carried?.priorMs ?? 0,
      wrappedUp: carried?.wrappedUp ?? false,
      noPrResumes: carried?.noPrResumes ?? 0,
    };
    // A turn aborted with nobody awaiting it yet must not surface as an
    // unhandled rejection; awaitResult awaits the same promise.
    run.promise.catch(() => {});
    const runId = randomUUID();
    this.runs.set(runId, run);
    void run.promise.then(() => this.turns.leave(), () => this.turns.leave());
    this.log(`launched muse session ${sessionId} in ${session.workspace}`);
    return { agentId: sessionId, runId };
  }

  async start(prompt: string, opts: StartOptions = {}): Promise<RunHandle> {
    if (opts.startingRef) throw new Error('MuseCodeWorker starts every agent from the tick\'s pinned commit');
    const sessionId = randomUUID();
    // Setting up takes its place too.
    await this.enterTurn(opts.name ?? sessionId);
    let prepared;
    try {
      await this.refreshGhToken();
      prepared = await prepareLocalWorkspace(sessionId, {
        repoUrl: this.opts.repoUrl,
        startingRef: this.opts.startingRef,
        workRoot: this.opts.workRoot,
        ghToken: this.currentGhToken,
        ...(this.opts.resolveGhToken ? { tokenFile: this.machine.tokenFile } : {}),
        log: (m) => this.log(m),
      }, opts);
    } catch (err) {
      this.turns.leave();
      throw err;
    }
    let client: MuseClientLike | null = null;
    let sdkSession: MuseSessionLike;
    try {
      client = await this.spawnClient();
      sdkSession = await client.startSession({ workspaceRoot: prepared.workspace, approvalMode: 'allowAll' });
      const model = this.modelFor(opts.model, opts.name ?? sessionId);
      if (model) {
        await sdkSession.setModel?.({ modelId: model.id });
        const effort = reasoningEffortOf(model);
        if (effort) await sdkSession.setReasoningEffort?.(effort);
      }
    } catch (err) {
      this.turns.leave();
      if (client) await client.close().catch(() => {});
      throw new Error(`MuseCodeWorker: could not start a session in ${prepared.workspace}: ${(err as Error).message}`);
    }
    const session: Session = {
      client,
      session: sdkSession,
      workspace: prepared.workspace,
      name: opts.name,
      branch: prepared.branch,
      prUrl: prepared.prUrl,
      model: this.modelFor(opts.model),
      expectsPr: prepared.expectsPr,
      usage: [],
    };
    this.sessions.set(sessionId, session);
    const note = museMachineNote({ repoUrl: this.opts.repoUrl, ref: this.opts.startingRef, branch: prepared.branch, prUrl: prepared.prUrl, pushOnly: !prepared.expectsPr });
    return this.launch(sessionId, session, `${prompt}\n\n${note}`, undefined, true);
  }

  /** A read-only session (a groom, the selector) is never sent a follow-up,
   *  so its host goes when its turn does; its usage and clone stay. Without
   *  this a tick whose grooms ended keeps their `muse serve` hosts, and so
   *  the process, alive. */
  private async endReadOnly(session: Session): Promise<void> {
    if (session.branch || session.closed) return;
    session.closed = true;
    await session.client.close().catch(() => {});
  }

  async continueRun(handle: RunHandle, instruction: string): Promise<RunHandle> {
    const session = this.sessions.get(handle.agentId);
    if (!session) throw new Error(`MuseCodeWorker: no session for ${handle.agentId} in this process`);
    if (session.closed) throw new Error(`MuseCodeWorker: session ${handle.agentId} was read-only and has ended; it takes no follow-ups`);
    return this.launch(handle.agentId, session, instruction);
  }

  async awaitResult(handle: RunHandle): Promise<RunResult> {
    const run = this.runs.get(handle.runId);
    if (!run) throw new Error(`MuseCodeWorker: unknown run ${handle.runId}`);
    const session = this.sessions.get(handle.agentId)!;

    const deadline = run.startedAt + this.opts.maxRunMinutes * 60_000 - run.priorMs;
    let timer: NodeJS.Timeout | undefined;
    const budget = new Promise<'budget'>((res) => { timer = setTimeout(() => res('budget'), Math.max(0, deadline - Date.now())); });
    const outcome = await Promise.race([run.promise.then((r) => ({ result: r })), budget]);
    clearTimeout(timer);

    if (outcome === 'budget') {
      run.abort.abort();
      // The signal stops a turn only once the host has answered its
      // turn/start; a host stalled before that keeps `run` waiting, so the
      // abort gets a grace period and then the run is over regardless.
      const settled = await Promise.race([run.promise.then(() => true, () => true), sleep(ABORT_GRACE_MS).then(() => false)]);
      if (!settled) {
        await session.client.close().catch(() => {});
        this.sessions.delete(handle.agentId);
        throw new RunBudgetExceeded(handle.runId, this.opts.maxRunMinutes);
      }
      await this.endReadOnly(session);
      // A run that publishes code gets a last turn to publish what it has; its
      // budget is that turn's length, and a turn with no PR is not asked again.
      if (!session.branch || run.wrappedUp) throw new RunBudgetExceeded(handle.runId, this.opts.maxRunMinutes);
      this.log(`muse session ${handle.agentId} ran out of its ${this.opts.maxRunMinutes}-minute budget; giving it ${WRAP_UP_MINUTES} minutes to publish what it has`);
      const next = await this.launch(handle.agentId, session, WRAP_UP_NOTE, {
        priorMs: (this.opts.maxRunMinutes - WRAP_UP_MINUTES) * 60_000,
        wrappedUp: true,
        noPrResumes: MAX_NO_PR_RESUMES,
      });
      return this.awaitResult(next);
    }

    const result = outcome.result;
    await this.endReadOnly(session);
    const usage = result.usage ? usageFromMuse(result.usage) : null;
    if (usage) session.usage.push(usage);
    const { status, reason } = turnStatus(result);
    const resultText = result.finalText ?? '';
    if (status !== 'FINISHED') {
      this.log(`muse session ${handle.agentId} ended: ${reason ?? status}`);
    }

    if (status === 'FINISHED' && session.expectsPr && !prUrlIn(resultText, this.opts.repoUrl) && run.noPrResumes < MAX_NO_PR_RESUMES) {
      // Only ask again when the agent really opened nothing: a PR on the
      // branch, found by branch, counts as opened.
      const hasPr = session.branch ? await branchPushed(session.workspace, session.branch, this.currentGhToken) : false;
      if (!hasPr) {
        this.log(`muse session ${handle.agentId} ended its turn with no PR; asking it once to finish`);
        const next = await this.launch(handle.agentId, session, NO_PR_RESUME_NOTE, {
          priorMs: run.priorMs + (Date.now() - run.startedAt),
          wrappedUp: run.wrappedUp,
          noPrResumes: run.noPrResumes + 1,
        });
        return this.awaitResult(next);
      }
    }

    // The branch the agent left HEAD on, if it is a branch at all: a
    // read-only session stays detached at the pinned commit.
    let branch: string | undefined;
    if (session.branch) {
      const head = await headBranch(session.workspace, this.currentGhToken);
      branch = head === 'HEAD' ? session.branch : head;
      // A push-only branch the agent never pushed is no branch at all: the
      // factory would try to open a PR from it.
      if (!session.expectsPr && !session.prUrl) {
        const pushed = await branchPushed(session.workspace, branch, this.currentGhToken);
        if (!pushed) branch = undefined;
      }
    }

    return {
      status,
      resultText,
      branch,
      // Only an agent told to open a PR names it at the end. Any other links
      // are PRs it read. A push-only branch's PR is found by branch.
      prUrl: session.expectsPr || session.prUrl ? prUrlIn(resultText, this.opts.repoUrl) : undefined,
      durationMs: turnDurationMsOf(result.outcome) ?? Date.now() - run.startedAt,
      ...(run.wrappedUp ? { overBudget: true } : {}),
    };
  }

  async usage(agentId: string): Promise<TokenUsage | undefined> {
    return sumUsage(this.sessions.get(agentId)?.usage ?? []);
  }

  async cancel(handle: RunHandle): Promise<void> {
    const run = this.runs.get(handle.runId);
    if (!run) {
      this.log(`run ${handle.runId} is not in this process; a local run dies with the tick that started it`);
      return;
    }
    run.abort.abort();
    await Promise.race([run.promise.then(() => undefined, () => undefined), sleep(ABORT_GRACE_MS)]);
  }

  async done(handle: RunHandle): Promise<void> {
    const session = this.sessions.get(handle.agentId);
    if (!session) return;
    if (!session.closed) await session.client.close().catch(() => {});
    this.sessions.delete(handle.agentId);
    this.log(`closed muse session ${handle.agentId}`);
  }

  /** Ends every host still open — the sessions no phase called `done` on —
   *  and the token refresher, so the process can exit. */
  async close(): Promise<void> {
    if (this.tokenRefresher) clearInterval(this.tokenRefresher);
    this.tokenRefresher = null;
    const open = [...this.sessions.entries()].filter(([, s]) => !s.closed);
    await Promise.all(open.map(([, s]) => s.client.close().catch(() => {})));
    for (const [, s] of open) s.closed = true;
    if (open.length > 0) this.log(`closed ${open.length} muse session(s) still open at the end of the run`);
  }

  opaqueRunNote(handle: RunHandle): string {
    const session = this.sessions.get(handle.agentId);
    return session
      ? `Muse Code gave no reason; the session ran in ${session.workspace} — its clone holds what the agent left behind`
      : `Muse Code gave no reason; no session for ${handle.agentId} in this process`;
  }
}
