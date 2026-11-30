import { createVerify, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createAppJwt, GitHubAppAuth, loadGitHubAppConfig, parsePrivateKey } from '../src/githubApp.ts';

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
});

describe('parsePrivateKey and loadGitHubAppConfig', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('accepts literal newlines, escaped \\n, and base64-encoded PEM', () => {
    expect(parsePrivateKey(privateKey)).toBe(privateKey.trim());
    expect(parsePrivateKey(privateKey.replace(/\n/g, '\\n'))).toBe(privateKey.trim());
    expect(parsePrivateKey(Buffer.from(privateKey).toString('base64'))).toBe(privateKey.trim());
    expect(() => parsePrivateKey('not-a-key')).toThrow(/not a valid PEM/);
  });

  it('returns null when no App env vars are set', () => {
    expect(loadGitHubAppConfig({})).toBeNull();
  });

  it('loads inline key or key file from disk and validates incomplete config', () => {
    expect(loadGitHubAppConfig({ FACTORY_GH_APP_ID: '42', FACTORY_GH_APP_PRIVATE_KEY: privateKey, FACTORY_GH_APP_INSTALLATION_ID: '99' }))
      .toEqual({ appId: '42', privateKeyPem: privateKey.trim(), installationId: '99' });

    const dir = mkdtempSync(resolve(tmpdir(), 'gh-app-'));
    dirs.push(dir);
    writeFileSync(resolve(dir, 'app.pem'), privateKey);
    expect(loadGitHubAppConfig({ FACTORY_GH_APP_ID: '42', FACTORY_GH_APP_PRIVATE_KEY_PATH: 'app.pem' }, dir))
      .toEqual({ appId: '42', privateKeyPem: privateKey.trim() });

    expect(() => loadGitHubAppConfig({ FACTORY_GH_APP_ID: '42' })).toThrow(/without FACTORY_GH_APP_PRIVATE_KEY/);
    expect(() => loadGitHubAppConfig({ FACTORY_GH_APP_PRIVATE_KEY: privateKey })).toThrow(/without FACTORY_GH_APP_ID/);
    expect(() => loadGitHubAppConfig({ FACTORY_GH_APP_ID: '42', FACTORY_GH_APP_PRIVATE_KEY_PATH: 'missing.pem' }, dir)).toThrow(/does not exist/);
  });
});

describe('createAppJwt', () => {
  it('produces a valid RS256 JWT with iss, iat, and exp claims', () => {
    const token = createAppJwt('12345', privateKey, 1_700_000_000);
    const [h, p, s] = token.split('.');
    expect(s).toBeTruthy();
    expect(JSON.parse(Buffer.from(h!, 'base64url').toString('utf8'))).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(JSON.parse(Buffer.from(p!, 'base64url').toString('utf8'))).toEqual({
      iat: 1_700_000_000 - 60,
      exp: 1_700_000_000 + 540,
      iss: '12345',
    });
    const ok = createVerify('RSA-SHA256').update(`${h}.${p}`).end().verify(publicKey, s!, 'base64url');
    expect(ok).toBe(true);
  });
});

describe('GitHubAppAuth', () => {
  const jsonResponse = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  it('discovers the installation, caches tokens, deduplicates refreshes, and refreshes before expiry', async () => {
    let clock = Date.parse('2026-11-30T12:00:00Z');
    let mints = 0;
    const calls: string[] = [];
    const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push(`${init?.method ?? 'GET'} ${url}`);
      if (url.endsWith('/repos/acme/app/installation')) {
        return jsonResponse({ id: 777 });
      }
      if (url.endsWith('/app/installations/777/access_tokens')) {
        mints++;
        return jsonResponse({
          token: `ghs_tok_${mints}`,
          expires_at: new Date(clock + 60 * 60_000).toISOString(),
        });
      }
      return jsonResponse({ message: 'not found' }, 404);
    });

    const auth = new GitHubAppAuth(
      { appId: '42', privateKeyPem: privateKey },
      { fetchFn: fetchFn as unknown as typeof fetch, now: () => clock },
    );

    // Concurrent calls share a single installation lookup + token mint.
    const [t1, t2] = await Promise.all([auth.token('acme/app'), auth.token('acme/app')]);
    expect(t1).toBe('ghs_tok_1');
    expect(t2).toBe('ghs_tok_1');
    expect(mints).toBe(1);

    // 30 minutes later: cached token is still returned.
    clock += 30 * 60_000;
    expect(await auth.token('acme/app')).toBe('ghs_tok_1');
    expect(mints).toBe(1);

    // 56 minutes after mint (within 5-minute refresh margin): mints fresh token without re-discovering installation.
    clock += 26 * 60_000;
    expect(await auth.token('acme/app')).toBe('ghs_tok_2');
    expect(mints).toBe(2);
    expect(calls.filter((c) => c.includes('/installation') && !c.includes('/access_tokens'))).toHaveLength(1);
  });

  it('resolves and caches bot login and numeric id via GET /app and GET /users/<slug>[bot]', async () => {
    const fetchFn = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/app')) return jsonResponse({ slug: 'acme-factory' });
      if (url.endsWith('/app/installations/88/access_tokens')) {
        return jsonResponse({ token: 'ghs_x', expires_at: new Date(Date.now() + 3600_000).toISOString() });
      }
      if (url.endsWith('/users/acme-factory%5Bbot%5D')) {
        return jsonResponse({ login: 'acme-factory[bot]', id: 987654 });
      }
      return jsonResponse({}, 404);
    });

    const auth = new GitHubAppAuth(
      { appId: '42', privateKeyPem: privateKey, installationId: '88' },
      { fetchFn: fetchFn as unknown as typeof fetch },
    );

    expect(await auth.botIdentity()).toEqual({ login: 'acme-factory[bot]', id: 987654 });
    expect(await auth.botIdentity()).toEqual({ login: 'acme-factory[bot]', id: 987654 });
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });
});
