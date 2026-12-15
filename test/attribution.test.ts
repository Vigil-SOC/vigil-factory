import { describe, expect, it } from 'vitest';

import {
  appendTrailers,
  attributionTrailers,
  botSlug,
  childIssueBody,
  isBotLogin,
  isFactoryOriginatedIssue,
  isPartialSliceBody,
  loginAliases,
  normalizeLogin,
  readRequestedBy,
  requestedByTrailer,
  requesterCoAuthorTrailer,
  resolveRequester,
  sameLogin,
} from '../src/attribution.ts';
import { upgradeIssue } from '../src/deps.ts';
import { filedIssueBody } from '../src/environment.ts';
import { parentEpic } from '../src/groom.ts';
import type { Task } from '../src/types.ts';

describe('login normalization and bot aliases', () => {
  it('recognizes both REST [bot] and GraphQL app/ forms', () => {
    expect(isBotLogin('vigil-factory[bot]')).toBe(true);
    expect(isBotLogin('app/vigil-factory')).toBe(true);
    expect(isBotLogin('alice')).toBe(false);
    expect(botSlug('vigil-factory[bot]')).toBe('vigil-factory');
    expect(botSlug('app/vigil-factory')).toBe('vigil-factory');
    expect(botSlug('alice')).toBeNull();
  });

  it('matches REST and GraphQL bot spellings as the same login', () => {
    expect(normalizeLogin('app/vigil-factory')).toBe('vigil-factory[bot]');
    expect(sameLogin('vigil-factory[bot]', 'app/vigil-factory')).toBe(true);
    expect(sameLogin('Alice', 'alice')).toBe(true);
    expect(sameLogin('alice', 'bob')).toBe(false);
    expect(loginAliases('vigil-factory[bot]')).toEqual(['vigil-factory[bot]', 'app/vigil-factory']);
    expect(loginAliases('app/vigil-factory')).toEqual(['vigil-factory[bot]', 'app/vigil-factory']);
    expect(loginAliases('alice')).toEqual(['alice']);
  });
});

describe('readRequestedBy and childIssueBody', () => {
  it('reads plain @login, bare login, and noreply trailer forms', () => {
    expect(readRequestedBy('Part of #5421\nRequested-by: @epowell101\n\nDetails')).toBe('epowell101');
    expect(readRequestedBy('Requested-by: epowell101\r\n\r\nDetails')).toBe('epowell101');
    expect(readRequestedBy('Requested-by: Evan Powell <12345+epowell101@users.noreply.github.com>')).toBe('epowell101');
    expect(readRequestedBy('Requested-by: vigil-factory[bot]')).toBeNull();
    expect(readRequestedBy('No requester line here')).toBeNull();
  });

  it('places Requested-by beside Part of #N while keeping Part of #N parseable by parentEpic', () => {
    const body = childIssueBody(5421, 'Do the thing.', 'epowell101');
    expect(body).toBe('Part of #5421\nRequested-by: @epowell101\n\nDo the thing.');
    expect(parentEpic({ body } as Task)).toBe(5421);
    expect(readRequestedBy(body)).toBe('epowell101');
  });

  it('omits Requested-by when requester is absent or a bot', () => {
    expect(childIssueBody(5421, 'Do the thing.', null)).toBe('Part of #5421\n\nDo the thing.');
    expect(childIssueBody(5421, 'Do the thing.', 'vigil-factory[bot]')).toBe('Part of #5421\n\nDo the thing.');
  });
});

describe('resolveRequester', () => {
  const trusted = new Set(['samarmstrong', 'vigil-factory[bot]', 'app/vigil-factory']);

  it('trusts Requested-by on issues authored by a trusted runner or org member', () => {
    const res = resolveRequester(
      { author: 'samarmstrong', body: 'Part of #5421\nRequested-by: @epowell101\n\nWork' },
      { trusted },
    );
    expect(res).toEqual({ login: 'epowell101', epic: 5421 });
  });

  it('ignores spoofed Requested-by lines from untrusted authors and falls back to their own login', () => {
    const res = resolveRequester(
      { author: 'stranger', body: 'Requested-by: @epowell101\n\nWork' },
      { trusted },
    );
    expect(res).toEqual({ login: 'stranger', epic: null });
  });

  it('resolves legacy child issues without Requested-by from their open parent epic', () => {
    const open = new Map([[5421, { author: 'epowell101', body: 'Epic description' }]]);
    const res = resolveRequester(
      { author: 'samarmstrong', body: 'Part of #5421\n\nLegacy child body' },
      { open, trusted },
    );
    expect(res).toEqual({ login: 'epowell101', epic: 5421 });
  });

  it('flags needsEpicLookup when a legacy child points to an epic not in the open map', () => {
    const res = resolveRequester(
      { author: 'samarmstrong', body: 'Part of #5421\n\nLegacy child body' },
      { open: new Map(), trusted },
    );
    expect(res).toEqual({ login: null, epic: 5421, needsEpicLookup: 5421 });
  });

  it('omits requester for factory-originated dependency drops and environment blockers', () => {
    const drop = upgradeIssue({ number: 12, title: 'Bump foo', url: 'https://github.com/o/r/pull/12' }, 'breaks build', null);
    const blocker = filedIssueBody({ title: 'Broken test', body: 'Details' }, ['https://github.com/o/r/pull/9']);
    expect(isFactoryOriginatedIssue(drop.body)).toBe(true);
    expect(isFactoryOriginatedIssue(blocker)).toBe(true);
    expect(resolveRequester({ author: 'samarmstrong', body: drop.body }, { trusted })).toEqual({ login: null, epic: null });
    expect(resolveRequester({ author: 'samarmstrong', body: blocker }, { trusted })).toEqual({ login: null, epic: null });
  });

  it('returns null requester for bot-authored standalone issues with no Requested-by', () => {
    expect(resolveRequester({ author: 'app/vigil-factory', body: 'Automated task' }, { trusted })).toEqual({ login: null, epic: null });
  });
});

describe('trailers formatting and appending', () => {
  it('formats Requested-by with GitHub noreply email when id is known, or @login fallback', () => {
    expect(requestedByTrailer({ login: 'epowell101', name: 'Evan Powell', id: 12345 }))
      .toBe('Requested-by: Evan Powell <12345+epowell101@users.noreply.github.com>');
    expect(requestedByTrailer({ login: 'epowell101', name: null, id: 12345 }))
      .toBe('Requested-by: epowell101 <12345+epowell101@users.noreply.github.com>');
    expect(requestedByTrailer({ login: 'epowell101' }))
      .toBe('Requested-by: @epowell101');
  });

  it('names the requester as a co-author only when GitHub can attribute the line', () => {
    expect(requesterCoAuthorTrailer({ login: 'epowell101', name: 'Evan Powell', id: 12345 }))
      .toBe('Co-authored-by: Evan Powell <12345+epowell101@users.noreply.github.com>');
    expect(requesterCoAuthorTrailer({ login: 'epowell101', name: ' ', id: 12345 }))
      .toBe('Co-authored-by: epowell101 <12345+epowell101@users.noreply.github.com>');
    expect(requesterCoAuthorTrailer({ login: 'epowell101' })).toBeNull();
    expect(attributionTrailers({ requestedBy: { login: 'epowell101' }, epic: 5421 }))
      .toEqual(['Requested-by: @epowell101', 'Epic: #5421']);
  });

  it('builds trailers in canonical order and skips bots and absent fields', () => {
    expect(attributionTrailers({
      requestedBy: { login: 'epowell101', name: 'Evan Powell', id: 12345 },
      epic: 5421,
      closes: 5422,
      operator: 'samarmstrong',
      factoryRun: 'run-abc',
    })).toEqual([
      'Requested-by: Evan Powell <12345+epowell101@users.noreply.github.com>',
      'Co-authored-by: Evan Powell <12345+epowell101@users.noreply.github.com>',
      'Epic: #5421',
      'Closes: #5422',
      'Operator: samarmstrong',
      'Factory-run: run-abc',
    ]);

    expect(attributionTrailers({
      requestedBy: { login: 'vigil-factory[bot]', id: 1 },
      operator: 'app/vigil-factory',
      factoryRun: 'run-abc',
    })).toEqual(['Factory-run: run-abc']);
  });

  it('detects partial slice PR bodies so Closes: is never forced onto them', () => {
    expect(isPartialSliceBody('Part of #5422\n\nFirst slice.', 5422)).toBe(true);
    expect(isPartialSliceBody('Part of #5421\n\nCloses #5422', 5422)).toBe(false);
    expect(isPartialSliceBody('Part of #5422\n\nCloses: #5422', 5422)).toBe(false);
    expect(isPartialSliceBody('Implements #5422', 5422)).toBe(false);
  });

  it('appends a new trailer block cleanly when body ends with prose', () => {
    const out = appendTrailers('Summary of change.\n\nCloses #5422\n', [
      'Requested-by: Evan Powell <12345+epowell101@users.noreply.github.com>',
      'Epic: #5421',
      'Closes: #5422',
      'Operator: samarmstrong',
      'Factory-run: run-1',
    ]);
    expect(out).toBe(
      'Summary of change.\n\nCloses #5422\n\n'
      + 'Requested-by: Evan Powell <12345+epowell101@users.noreply.github.com>\n'
      + 'Epic: #5421\n'
      + 'Closes: #5422\n'
      + 'Operator: samarmstrong\n'
      + 'Factory-run: run-1\n',
    );
  });

  it('merges into an existing trailer block without blank lines and stays idempotent', () => {
    const initial = 'Summary.\r\n\r\nCo-authored-by: Dev <1+dev@users.noreply.github.com>\r\nRequested-by: @epowell101\r\nCloses: #5422\r\n';
    const trailers = [
      'Requested-by: Evan Powell <12345+epowell101@users.noreply.github.com>',
      'Epic: #5421',
      'Closes: #5422',
      'Operator: samarmstrong',
      'Factory-run: run-1',
    ];
    const once = appendTrailers(initial, trailers);
    expect(once).toBe(
      'Summary.\n\n'
      + 'Co-authored-by: Dev <1+dev@users.noreply.github.com>\n'
      + 'Requested-by: Evan Powell <12345+epowell101@users.noreply.github.com>\n'
      + 'Closes: #5422\n'
      + 'Epic: #5421\n'
      + 'Operator: samarmstrong\n'
      + 'Factory-run: run-1\n',
    );
    expect(appendTrailers(once, trailers)).toBe(once);
  });

  it('adds the requester as a co-author beside existing co-authors, never in their place', () => {
    const initial = 'Summary.\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>\nCloses: #5422\n';
    const trailers = attributionTrailers({
      requestedBy: { login: 'epowell101', name: 'Evan Powell', id: 12345 },
      epic: 5421,
      closes: 5422,
    });
    const once = appendTrailers(initial, trailers);
    expect(once).toBe(
      'Summary.\n\n'
      + 'Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>\n'
      + 'Closes: #5422\n'
      + 'Requested-by: Evan Powell <12345+epowell101@users.noreply.github.com>\n'
      + 'Co-authored-by: Evan Powell <12345+epowell101@users.noreply.github.com>\n'
      + 'Epic: #5421\n',
    );
    expect(appendTrailers(once, trailers)).toBe(once);
  });

  it('recognizes a co-author already named under another spelling of the key or name', () => {
    const initial = 'Summary.\n\nCO-AUTHORED-BY: epowell101 <12345+EPOWELL101@users.noreply.github.com>\n';
    const out = appendTrailers(initial, ['Co-authored-by: Evan Powell <12345+epowell101@users.noreply.github.com>']);
    expect(out).toBe(initial);
  });
});
