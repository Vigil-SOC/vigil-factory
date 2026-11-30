// GitHub App authentication: mints and caches 1-hour installation access tokens
// from an App ID and RS256 private key using only Node built-ins.
//
// When configured, the factory authenticates as its own GitHub App identity
// (`<slug>[bot]`) instead of an operator's personal token. Coding agents receive
// only short-lived installation tokens; the App private key stays in the
// controller process and is stripped from agent and container environments.

import { createSign } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';

export interface GitHubAppConfig {
  appId: string;
  privateKeyPem: string;
  installationId?: string;
}

/** Env vars holding the App's long-lived key material; never forwarded to coding agents. */
export const GITHUB_APP_SECRET_ENV_VARS = [
  'FACTORY_GH_APP_PRIVATE_KEY',
  'FACTORY_GH_APP_PRIVATE_KEY_PATH',
] as const;

const DEFAULT_API_BASE = 'https://api.github.com';
const REFRESH_MARGIN_MS = 5 * 60_000;
const FALLBACK_TOKEN_TTL_MS = 50 * 60_000;

function expandHome(p: string): string {
  return p.startsWith('~/') ? resolve(homedir(), p.slice(2)) : p;
}

/** Normalizes inline PEM (with literal `\n` or real newlines) or base64-encoded PEM. */
export function parsePrivateKey(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.includes('-----BEGIN')) {
    return trimmed.replace(/\\n/g, '\n').trim();
  }
  const decoded = Buffer.from(trimmed, 'base64').toString('utf8').trim();
  if (decoded.includes('-----BEGIN')) {
    return decoded.replace(/\\n/g, '\n').trim();
  }
  throw new Error('FACTORY_GH_APP_PRIVATE_KEY is not a valid PEM private key (or base64-encoded PEM)');
}

/**
 * Loads GitHub App credentials from environment variables, or returns null when
 * App auth is not configured (falling back to `GH_TOKEN` / `gh` auth).
 */
export function loadGitHubAppConfig(
  env: NodeJS.ProcessEnv = process.env,
  root: string = process.cwd(),
): GitHubAppConfig | null {
  const appId = env['FACTORY_GH_APP_ID']?.trim();
  const inlineKey = env['FACTORY_GH_APP_PRIVATE_KEY']?.trim();
  const keyPath = env['FACTORY_GH_APP_PRIVATE_KEY_PATH']?.trim();
  const installationId = env['FACTORY_GH_APP_INSTALLATION_ID']?.trim() || undefined;

  if (!appId && !inlineKey && !keyPath) return null;
  if (!appId) {
    throw new Error('FACTORY_GH_APP_PRIVATE_KEY(_PATH) is set without FACTORY_GH_APP_ID');
  }
  let privateKeyPem: string;
  if (inlineKey) {
    privateKeyPem = parsePrivateKey(inlineKey);
  } else if (keyPath) {
    const resolved = resolve(root, expandHome(keyPath));
    if (!existsSync(resolved)) {
      throw new Error(`FACTORY_GH_APP_PRIVATE_KEY_PATH does not exist: ${resolved}`);
    }
    privateKeyPem = parsePrivateKey(readFileSync(resolved, 'utf8'));
  } else {
    throw new Error('FACTORY_GH_APP_ID is set without FACTORY_GH_APP_PRIVATE_KEY or FACTORY_GH_APP_PRIVATE_KEY_PATH');
  }
  return { appId, privateKeyPem, ...(installationId ? { installationId } : {}) };
}

function base64url(input: string | Buffer): string {
  return Buffer.from(input).toString('base64url');
}

/** Mints a short-lived RS256 GitHub App JWT (valid 9 minutes, 60s clock-drift leeway). */
export function createAppJwt(
  appId: string,
  privateKeyPem: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): string {
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64url(JSON.stringify({
    iat: nowSeconds - 60,
    exp: nowSeconds + 9 * 60,
    iss: appId,
  }));
  const unsigned = `${header}.${payload}`;
  const sig = createSign('RSA-SHA256').update(unsigned).end().sign(privateKeyPem, 'base64url');
  return `${unsigned}.${sig}`;
}

export interface GitHubAppAuthOptions {
  fetchFn?: typeof fetch;
  apiBase?: string;
  now?: () => number;
}

export class GitHubAppAuth {
  private readonly cfg: GitHubAppConfig;
  private readonly fetchFn: typeof fetch;
  private readonly apiBase: string;
  private readonly now: () => number;
  private installationId: string | null;
  private cachedToken: { value: string; expiresAtMs: number } | null = null;
  private inFlightToken: Promise<string> | null = null;
  private cachedSlug: string | null = null;
  private cachedBot: { login: string; id: number } | null = null;

  constructor(cfg: GitHubAppConfig, opts: GitHubAppAuthOptions = {}) {
    this.cfg = cfg;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.apiBase = (opts.apiBase ?? DEFAULT_API_BASE).replace(/\/$/, '');
    this.now = opts.now ?? (() => Date.now());
    this.installationId = cfg.installationId ?? null;
  }

  private jwt(): string {
    return createAppJwt(this.cfg.appId, this.cfg.privateKeyPem, Math.floor(this.now() / 1000));
  }

  private async requestJson<T>(method: string, path: string, bearer: string): Promise<T> {
    const res = await this.fetchFn(`${this.apiBase}${path}`, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${bearer}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'vigil-factory',
      },
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(`GitHub App API ${method} ${path} failed (${res.status}): ${detail.slice(0, 300)}`);
    }
    return (await res.json()) as T;
  }

  private async resolveInstallationId(repo?: string): Promise<string> {
    if (this.installationId) return this.installationId;
    if (!repo) {
      throw new Error(
        'Cannot resolve GitHub App installation ID without a target repo or FACTORY_GH_APP_INSTALLATION_ID',
      );
    }
    const inst = await this.requestJson<{ id: number }>(
      'GET',
      `/repos/${repo}/installation`,
      this.jwt(),
    );
    this.installationId = String(inst.id);
    return this.installationId;
  }

  /** Returns a valid installation access token, minting or refreshing it when within 5 minutes of expiry. */
  async token(repo?: string): Promise<string> {
    if (this.cachedToken && this.now() < this.cachedToken.expiresAtMs - REFRESH_MARGIN_MS) {
      return this.cachedToken.value;
    }
    if (this.inFlightToken) return this.inFlightToken;
    this.inFlightToken = (async () => {
      const id = await this.resolveInstallationId(repo);
      const data = await this.requestJson<{ token: string; expires_at?: string }>(
        'POST',
        `/app/installations/${id}/access_tokens`,
        this.jwt(),
      );
      const parsedExpiry = data.expires_at ? Date.parse(data.expires_at) : Number.NaN;
      const expiresAtMs = Number.isFinite(parsedExpiry) ? parsedExpiry : this.now() + FALLBACK_TOKEN_TTL_MS;
      this.cachedToken = { value: data.token, expiresAtMs };
      return data.token;
    })();
    try {
      return await this.inFlightToken;
    } finally {
      this.inFlightToken = null;
    }
  }

  /** The App's URL slug (e.g. `vigil-factory`), used to derive `<slug>[bot]`. */
  async appSlug(): Promise<string> {
    if (this.cachedSlug) return this.cachedSlug;
    const app = await this.requestJson<{ slug: string }>('GET', '/app', this.jwt());
    this.cachedSlug = app.slug;
    return app.slug;
  }

  /** The App's bot login (`<slug>[bot]`) and numeric user ID (for GitHub's noreply commit email). */
  async botIdentity(repo?: string): Promise<{ login: string; id: number }> {
    if (this.cachedBot) return this.cachedBot;
    const slug = await this.appSlug();
    const login = `${slug}[bot]`;
    const tok = await this.token(repo);
    const user = await this.requestJson<{ login: string; id: number }>(
      'GET',
      `/users/${encodeURIComponent(login)}`,
      tok,
    );
    this.cachedBot = { login: user.login || login, id: user.id };
    return this.cachedBot;
  }
}
