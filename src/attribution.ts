// End-to-end attribution: who asked for the work, which epic it belongs to,
// who operates the runner, and which factory run produced the PR.
//
// Child issues carry `Requested-by: @<login>` beside `Part of #N` so the
// requester survives after the factory files the child under its own account.
// Commits and PR descriptions carry standard git trailers at the bottom so a
// squash merge ("Pull request title and description") preserves the full chain
// on the default branch without rewriting history or leaking personal emails.

import { upgradeKeyOf } from './deps.ts';
import { parentEpic } from './groom.ts';
import type { Task } from './types.ts';

/** True for a GitHub App bot login in either REST (`foo[bot]`) or GraphQL/`gh` (`app/foo`) form. */
export function isBotLogin(login: string): boolean {
  return /^app\//i.test(login) || /\[bot\]$/i.test(login);
}

/** The app slug of a bot login (`vigil-factory[bot]` or `app/vigil-factory` → `vigil-factory`), or null. */
export function botSlug(login: string): string | null {
  const app = login.match(/^app\/(.+)$/i);
  if (app) return app[1]!;
  const bot = login.match(/^(.+)\[bot\]$/i);
  return bot ? bot[1]! : null;
}

/** Canonical form for comparing GitHub logins across REST (`x[bot]`) and `gh` GraphQL (`app/x`). */
export function normalizeLogin(login: string): string {
  const slug = botSlug(login);
  return (slug ? `${slug}[bot]` : login).toLowerCase();
}

export function sameLogin(a: string, b: string): boolean {
  return normalizeLogin(a) === normalizeLogin(b);
}

/** Every spelling GitHub uses for this login across REST and `gh` GraphQL. */
export function loginAliases(login: string): string[] {
  const slug = botSlug(login);
  return slug ? [`${slug}[bot]`, `app/${slug}`] : [login];
}

const REQUESTED_BY_NOREPLY_RE = /^Requested-by:\s*[^<\r\n]*<\d+\+([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)@users\.noreply\.github\.com>\s*$/im;
const REQUESTED_BY_LOGIN_RE = /^Requested-by:\s*@?([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)\s*$/im;

/**
 * The requester login named on an issue (`Requested-by: @login` or the noreply
 * trailer form), or null. Bot logins are ignored: a bot does not request work.
 */
export function readRequestedBy(body: string): string | null {
  const normalized = body.replace(/\r\n/g, '\n');
  const login = normalized.match(REQUESTED_BY_NOREPLY_RE)?.[1] ?? normalized.match(REQUESTED_BY_LOGIN_RE)?.[1];
  return login && !isBotLogin(login) ? login : null;
}

const ENV_BLOCKER_RE = /^Reported by the implementers? of .+ under \*\*Blocked by the machine\*\*; the factory's environment agent/i;

/** Issues the factory originated itself (no human requested them). */
export function isFactoryOriginatedIssue(body: string): boolean {
  return upgradeKeyOf(body) !== null || ENV_BLOCKER_RE.test(body);
}

function isTrustedAuthor(author: string | undefined, trusted: Set<string> | undefined): boolean {
  if (!author) return false;
  if (!trusted) return true;
  if (isBotLogin(author)) return true;
  return trusted.has(author) || [...trusted].some((t) => sameLogin(t, author));
}

export interface AttributionTask {
  body: string;
  author?: string | undefined;
}

export interface RequesterResolution {
  login: string | null;
  epic: number | null;
  /** The issue names an epic that is not in `open` and carries no trusted `Requested-by:`. */
  needsEpicLookup?: number;
}

/**
 * Who requested an issue, and which epic it belongs to.
 *
 * A `Requested-by:` line in an issue's description is trusted only when the
 * issue was filed by a trusted author (the runner, an org member, or a bot),
 * so an untrusted filer cannot stamp someone else's name on their issue. For
 * older child issues filed before `Requested-by:` existed, the requester falls
 * back to the parent epic's requester (or sets `needsEpicLookup` when the epic
 * is not in `open`).
 */
export function resolveRequester(
  task: AttributionTask,
  opts: { open?: Map<number, AttributionTask> | undefined; trusted?: Set<string> | undefined } = {},
): RequesterResolution {
  const epic = parentEpic(task as Task);
  if (isTrustedAuthor(task.author, opts.trusted)) {
    const stamped = readRequestedBy(task.body);
    if (stamped) return { login: stamped, epic };
  }
  if (epic !== null) {
    const parent = opts.open?.get(epic);
    if (parent) {
      if (isTrustedAuthor(parent.author, opts.trusted)) {
        const fromParent = readRequestedBy(parent.body);
        if (fromParent) return { login: fromParent, epic };
      }
      if (parent.author && !isBotLogin(parent.author) && !isFactoryOriginatedIssue(parent.body)) {
        return { login: parent.author, epic };
      }
      return { login: null, epic };
    }
    return { login: null, epic, needsEpicLookup: epic };
  }
  if (isFactoryOriginatedIssue(task.body)) return { login: null, epic: null };
  if (task.author && !isBotLogin(task.author)) return { login: task.author, epic: null };
  return { login: null, epic: null };
}

/** The body of a child issue filed under an epic: epic link, requester when known, then the draft. */
export function childIssueBody(epicNumber: number, childBody: string, requester?: string | null): string {
  const header = requester && !isBotLogin(requester)
    ? `Part of #${epicNumber}\nRequested-by: @${requester}`
    : `Part of #${epicNumber}`;
  return `${header}\n\n${childBody}`;
}

export interface AttributionUser {
  login: string;
  name?: string | null;
  id?: number | null;
}

export interface Attribution {
  requestedBy?: AttributionUser | null;
  epic?: number | null;
  closes?: number | null;
  operator?: string | null;
  factoryRun?: string | null;
}

/**
 * Git trailer crediting who requested the change, using GitHub's noreply
 * address so personal emails never enter public git history while keeping the
 * GitHub login machine-readable inside the address.
 */
export function requestedByTrailer(user: AttributionUser): string {
  if (user.id) {
    return `Requested-by: ${user.name?.trim() || user.login} <${user.id}+${user.login}@users.noreply.github.com>`;
  }
  return `Requested-by: @${user.login}`;
}

/**
 * Git trailer naming the requester as a co-author, so GitHub counts them in the
 * repository's contributors graph and contributor count. GitHub attributes a
 * co-author only by an email tied to the account, so without the user's id
 * there is no line.
 */
export function requesterCoAuthorTrailer(user: AttributionUser): string | null {
  if (!user.id) return null;
  return `Co-authored-by: ${user.name?.trim() || user.login} <${user.id}+${user.login}@users.noreply.github.com>`;
}

/** Standard git trailer lines for a factory commit or PR description. */
export function attributionTrailers(attr: Attribution): string[] {
  const lines: string[] = [];
  if (attr.requestedBy && !isBotLogin(attr.requestedBy.login)) {
    lines.push(requestedByTrailer(attr.requestedBy));
    const coAuthor = requesterCoAuthorTrailer(attr.requestedBy);
    if (coAuthor) lines.push(coAuthor);
  }
  if (attr.epic) lines.push(`Epic: #${attr.epic}`);
  if (attr.closes) lines.push(`Closes: #${attr.closes}`);
  if (attr.operator && !isBotLogin(attr.operator)) lines.push(`Operator: ${attr.operator}`);
  if (attr.factoryRun) lines.push(`Factory-run: ${attr.factoryRun}`);
  return lines;
}

/** The login in a PR description's `Operator:` trailer (the last one, as git reads trailers), or null. */
export function operatorTrailer(prBody: string): string | null {
  const all = [...prBody.matchAll(/^Operator:[ \t]*@?(\S+)[ \t]*$/gim)];
  return all.at(-1)?.[1] ?? null;
}

/**
 * True when a PR deliberately scopes a partial slice (`Part of #N`) without
 * closing `#N`: stamping `Closes: #N` on it would prematurely close the issue.
 */
export function isPartialSliceBody(prBody: string, issueNumber: number): boolean {
  const hasPartOf = new RegExp(`\\bpart\\s+of:?\\s+#${issueNumber}\\b`, 'i').test(prBody);
  const hasCloses = new RegExp(`\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\\s+#${issueNumber}\\b`, 'i').test(prBody);
  return hasPartOf && !hasCloses;
}

const TRAILER_LINE_RE = /^([A-Za-z][A-Za-z0-9-]*):\s+\S/;

function trailerKey(line: string): string | null {
  return line.match(TRAILER_LINE_RE)?.[1]?.toLowerCase() ?? null;
}

/** Keys a block may carry more than once: each line names a different person. */
const MULTI_VALUED_KEYS = new Set(['co-authored-by']);

export function isMultiValuedTrailer(line: string): boolean {
  const key = trailerKey(line);
  return key !== null && MULTI_VALUED_KEYS.has(key);
}

/** The identity a multi-valued trailer names: its email when it has one, else its whole value. */
function trailerIdentity(line: string): string {
  const value = line.slice(line.indexOf(':') + 1).trim();
  return (value.match(/<([^>]+)>/)?.[1] ?? value).toLowerCase();
}

/**
 * Ensures the trailing git-trailer block of `body` contains every line in
 * `trailers`, updating existing keys in place and appending missing ones
 * without inserting a blank line between trailers (so `git interpret-trailers`
 * parses the whole block after a squash merge). A multi-valued key such as
 * `Co-authored-by` is never replaced: its line is added unless the block
 * already names the same person.
 */
export function appendTrailers(body: string, trailers: string[]): string {
  const clean = trailers.map((t) => t.trim()).filter(Boolean);
  if (clean.length === 0) return body;

  const trimmed = body.replace(/\r\n/g, '\n').trimEnd();
  if (!trimmed) return `${clean.join('\n')}\n`;

  const lines = trimmed.split('\n');
  let blockStart = lines.length;
  while (blockStart > 0 && lines[blockStart - 1]!.trim() !== '') blockStart--;
  const lastBlock = lines.slice(blockStart);
  const isTrailerBlock = lastBlock.length > 0 && lastBlock.every((l) => TRAILER_LINE_RE.test(l));

  if (!isTrailerBlock) {
    return `${trimmed}\n\n${clean.join('\n')}\n`;
  }

  const byKey = new Map<string, string>();
  for (const t of clean) {
    const key = trailerKey(t);
    if (key && !MULTI_VALUED_KEYS.has(key)) byKey.set(key, t);
  }
  const seen = new Set<string>();
  const merged = lastBlock.map((line) => {
    const key = trailerKey(line);
    if (!key || !byKey.has(key)) return line;
    seen.add(key);
    return byKey.get(key)!;
  });
  for (const t of clean) {
    const key = trailerKey(t);
    if (!key) continue;
    if (MULTI_VALUED_KEYS.has(key)) {
      const who = trailerIdentity(t);
      if (!merged.some((l) => trailerKey(l) === key && trailerIdentity(l) === who)) merged.push(t);
    } else if (!seen.has(key)) {
      merged.push(t);
    }
  }
  return `${[...lines.slice(0, blockStart), ...merged].join('\n')}\n`;
}
