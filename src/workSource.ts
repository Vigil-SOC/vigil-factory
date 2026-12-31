import type { Task, WorkSource } from './types.ts';
import type { FactoryConfig } from './config.ts';
import { operatorLogin, repoSlug } from './config.ts';
import { claimBody, holdingClaim, type ClaimComment } from './claims.ts';
import { childIssueBody, resolveRequester } from './attribution.ts';
import {
  addIssueLabels, closeIssue, commentOnIssue, commentsSince, createIssue, deleteComment, editIssueBody, ensureLabel, fetchIssueAuthor, findFiledCopy, labelHistory, listOpenIssues, postClaim, referenceState, removeIssueLabels, trustedAuthors,
} from './github.ts';
import {
  childDroppedComment, childrenFiledComment, epicRecognizedComment, failedAttemptComment, groomComment, hasLegacyBlock, isEpic, refiledBody, refiledOpening, stripLegacyBlock,
  type ChildDraft, type GroomReply, type StampExtras,
} from './groom.ts';

export class GitHubIssueSource implements WorkSource {
  /** Issue number → the claim comment this process posted on it. */
  private readonly claims = new Map<number, number>();

  constructor(private readonly config: FactoryConfig) {}

  private get repo(): string {
    return repoSlug(this.config);
  }

  async eligibleTasks(): Promise<Task[]> {
    const issues = await listOpenIssues(this.repo);
    // The status page is an issue only because GitHub hosts those.
    return issues.filter((i) => !i.labels.some((l) => l.name === this.config.labels.status)).map((i) => ({
      id: `${this.repo}#${i.number}`,
      issueNumber: i.number,
      title: i.title,
      body: i.body ?? '',
      comments: (i.comments ?? []).map((c) => ({ body: c.body ?? '' })),
      labels: i.labels.map((l) => l.name),
      assignees: (i.assignees ?? []).map((a) => a.login),
      ...(i.author?.login ? { author: i.author.login } : {}),
      url: i.url,
    }));
  }

  /**
   * Of the numbers given, those not confirmed closed. One call each, for the
   * few blockers the open-issue list does not account for. A reference GitHub
   * cannot settle is held open too: a verdict should not go stale, and cost a
   * groom every tick, on a lookup that failed.
   */
  async stillOpen(numbers: number[]): Promise<Set<number>> {
    const states = await Promise.all(numbers.map(async (n) => [n, await referenceState(this.repo, n)] as const));
    return new Set(states.filter(([, s]) => s !== 'closed').map(([n]) => n));
  }

  /**
   * Read fresh, then settled by the comments (see claims.ts). The first look
   * costs nothing on the issue and catches nearly every loser; the second,
   * after posting, is for the runner that claimed in the same moment. A claim
   * comment holds the issue with its label gone, so a runner that strips the
   * label does not free it.
   */
  async claim(task: Task): Promise<boolean> {
    const n = task.issueNumber;
    const label = this.config.labels.issueInProgress;
    const [history, before] = await Promise.all([labelHistory(this.repo, [n]), this.holder(n)]);
    const h = history.get(n);
    if (!h?.open || h.labels.includes(label) || before) return false;

    const id = await postClaim(this.repo, n, claimBody(operatorLogin(this.config)));
    try {
      if ((await this.holder(n))?.id !== id) {
        await deleteComment(this.repo, id);
        return false;
      }
      await ensureLabel(this.repo, label, '1D76DB', 'Claimed by the software factory; a PR is in flight');
      await addIssueLabels(this.repo, n, [label]);
    } catch (err) {
      // A claim nobody is working under would hold the issue until it aged out.
      await deleteComment(this.repo, id).catch(() => {});
      throw err;
    }
    this.claims.set(n, id);
    return true;
  }

  private async holder(issue: number): Promise<ClaimComment | null> {
    const maxAgeMs = this.config.staleRunHours * 3_600_000;
    const [comments, trusted] = await Promise.all([commentsSince(this.repo, issue, Date.now() - maxAgeMs), trustedAuthors(this.repo)]);
    return holdingClaim(comments, trusted, maxAgeMs);
  }

  claimId(task: Task): number | undefined {
    return this.claims.get(task.issueNumber);
  }

  async handToPr(task: Task): Promise<void> {
    const id = this.claims.get(task.issueNumber);
    if (id === undefined) return;
    this.claims.delete(task.issueNumber);
    await deleteComment(this.repo, id).catch(() => {});
  }

  async markFinished(task: Task): Promise<void> {
    await removeIssueLabels(this.repo, task.issueNumber, [this.config.labels.issueInProgress]).catch(() => {});
    await this.handToPr(task);
  }

  /**
   * Read fresh, not from the snapshot the tick took when it began: hand-backs
   * run first and can take an hour, and the other runner may have started a
   * groom since. A claim older than `claimMs` outlived any groom, so its
   * runner died holding it and the issue is free. A groom that ended since the
   * snapshot left a verdict the snapshot does not show, so the issue only
   * looks due: it waits for a tick that has read it. An issue whose history
   * cannot be read is held this tick, as `labelHistory` callers do.
   */
  async freeToGroom(tasks: Task[], claimMs: number, readAt: number): Promise<Task[]> {
    if (tasks.length === 0) return [];
    const label = this.config.labels.grooming;
    const history = await labelHistory(this.repo, tasks.map((t) => t.issueNumber));
    const now = Date.now();
    return tasks.filter((t) => {
      const h = history.get(t.issueNumber);
      if (!h?.open) return false;
      const claimedAt = Date.parse(h.labelledAt[label] ?? '');
      if (!h.labels.includes(label)) return !t.labels.includes(label) && !(claimedAt > readAt);
      // Free unless provably fresh: a label whose event is past the timeline read is old.
      return !(now - claimedAt < claimMs);
    });
  }

  async markGrooming(task: Task): Promise<void> {
    await ensureLabel(this.repo, this.config.labels.grooming, 'C5DEF5', 'Being groomed by the software factory right now');
    await addIssueLabels(this.repo, task.issueNumber, [this.config.labels.grooming]);
  }

  async unmarkGrooming(task: Task): Promise<void> {
    await removeIssueLabels(this.repo, task.issueNumber, [this.config.labels.grooming]).catch(() => {});
  }

  /**
   * Grooming is the only judge of whether an issue is one PR, and an attempt is
   * the only test of that judgment. When the attempt fails the verdict is
   * retracted here — label flipped, reason posted — rather than left standing
   * for the next selector to pick and the next implementer to fail on.
   *
   * The comment is a plain factory comment, not a new groom stamp, so the
   * fingerprint still points at the human content the groom read: the issue is
   * groomed again only when a human replies or edits, and that groom sees this
   * report among the comments.
   */
  async recordFailedAttempt(task: Task, report: string): Promise<void> {
    await commentOnIssue(this.repo, task.issueNumber, failedAttemptComment(report));
    const { groomed, needsWork } = this.config.labels;
    await ensureLabel(this.repo, needsWork, 'D93F0B', 'Not ready for the factory as written; edit the issue to have it re-reviewed');
    await addIssueLabels(this.repo, task.issueNumber, [needsWork]);
    await removeIssueLabels(this.repo, task.issueNumber, [groomed]).catch(() => {});
  }

  /**
   * A verdict is a comment plus a label, never an edit: both outcomes are the
   * factory's own words, signed and timestamped as such, and nothing a human
   * wrote is touched.
   *
   * The comment goes first because it carries the fingerprint the label is read
   * against. Either half failing therefore leaves the issue looking ungroomed or
   * stale — it gets groomed again next tick, which is the safe way to fail.
   */
  async recordGroom(task: Task, reply: GroomReply, extras: StampExtras = {}): Promise<void> {
    await commentOnIssue(this.repo, task.issueNumber, groomComment(task, reply, isEpic(task, this.config.labels), extras));

    const { groomed, needsWork } = this.config.labels;
    const built = reply.verdict === 'groomed' || reply.verdict === 'done';
    const [add, remove] = built ? [groomed, needsWork] : [needsWork, groomed];
    await ensureLabel(this.repo, groomed, '0E8A16', 'Vetted by the factory; eligible for an agent to implement');
    await ensureLabel(this.repo, needsWork, 'D93F0B', 'Not ready for the factory as written; edit the issue to have it re-reviewed');
    // The label is the verdict of record: remove one by hand and the issue is groomed again.
    await addIssueLabels(this.repo, task.issueNumber, [add]);
    await removeIssueLabels(this.repo, task.issueNumber, [remove]).catch(() => {});

    // Migration: verdicts used to be stamped into the description. Now that this
    // issue's verdict lives in a comment, give the author their description back.
    if (hasLegacyBlock(task.body)) {
      await editIssueBody(this.repo, task.issueNumber, `${stripLegacyBlock(task.body).trimEnd()}\n`).catch(() => {});
    }
  }

  /**
   * The children a groomed epic's groomer wrote. Each opens with a line naming
   * the epic — that is the only structure the factory adds, and it is what a
   * later groom follows to find the premise. They inherit the epic's labels,
   * minus the epic label itself and anything the factory owns, so an epic
   * filed under `area:agents` yields children filed under `area:agents`.
   * Filed one at a time so a failure leaves a legible partial list, which is
   * then noted on the epic.
   */
  async markEpic(task: Task, reasoning: string): Promise<void> {
    const epicLabel = this.config.labels.epic;
    if (epicLabel === undefined) throw new Error('no epic label configured');
    await commentOnIssue(this.repo, task.issueNumber, epicRecognizedComment(reasoning, epicLabel));
    await addIssueLabels(this.repo, task.issueNumber, [epicLabel]);
  }

  /**
   * Each child points at the epic's groom comment, already posted, for why.
   * One that fails to close stays needs-work, which is where it already was.
   */
  async dropChildren(epic: Task, children: number[]): Promise<void> {
    for (const n of children) {
      await commentOnIssue(this.repo, n, childDroppedComment(epic)).catch(() => {});
      await closeIssue(this.repo, n, 'not planned').catch(() => {});
    }
  }

  /** The epic's closing comment is its done verdict, already posted. */
  async closeEpic(epic: Task): Promise<void> {
    await closeIssue(this.repo, epic.issueNumber, 'completed');
  }

  /** The target repo's own label, so it is added and never created or recoloured here. */
  async markBackport(task: Task, label: string): Promise<void> {
    await addIssueLabels(this.repo, task.issueNumber, [label]);
  }

  async unmarkBackport(task: Task, label: string): Promise<void> {
    await removeIssueLabels(this.repo, task.issueNumber, [label]);
  }

  /** A copy, not a transfer: the original stays readable where its author
   *  filed it. Unlabelled, since the other repo's labels are its own. */
  async refile(task: Task, repo: string): Promise<string> {
    // The groom comment is the record of a copy, and it is posted after the
    // copy is filed: one that never got posted leaves a copy nothing records.
    // A search that fails is a refile that fails, not a licence to file again.
    const earlier = await findFiledCopy(this.repo, repo, refiledOpening(task));
    if (earlier) return earlier;
    const trusted = await trustedAuthors(this.repo).catch(() => undefined);
    let res = resolveRequester(task, { trusted });
    if (res.needsEpicLookup) {
      const parent = await fetchIssueAuthor(this.repo, res.needsEpicLookup);
      if (parent) {
        const open = new Map([[res.needsEpicLookup, { body: parent.body, author: parent.author ?? undefined }]]);
        res = resolveRequester(task, { open, trusted });
      }
    }
    const { url } = await createIssue(repo, task.title, refiledBody(task, res.login), []);
    return url;
  }

  /** The closing comment is the close verdict, already posted. */
  async closeTask(task: Task): Promise<void> {
    await closeIssue(this.repo, task.issueNumber, 'not planned');
  }

  async fileChildren(epic: Task, children: ChildDraft[]): Promise<{ number: number; url: string }[]> {
    const factoryOwned = new Set(Object.values(this.config.labels));
    const labels = epic.labels.filter((l) => !factoryOwned.has(l));
    const trusted = await trustedAuthors(this.repo).catch(() => undefined);
    const requester = resolveRequester(epic, { trusted }).login;
    const filed: { number: number; url: string }[] = [];
    try {
      for (const child of children) {
        filed.push(await createIssue(this.repo, child.title, childIssueBody(epic.issueNumber, child.body, requester), labels));
      }
    } finally {
      if (filed.length > 0) {
        await commentOnIssue(this.repo, epic.issueNumber, childrenFiledComment(filed)).catch(() => {});
      }
    }
    return filed;
  }
}
