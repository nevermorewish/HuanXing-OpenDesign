// Node-core HTTP client for the Huanxing-style account backend (newapi /
// clawpanel, Go/Gin). Ported from the sibling Electron app's
// account-session.ts, adapted to the daemon's TypeScript style.
//
// The backend authenticates with an HttpOnly `session` cookie. Protected
// endpoints ALSO require a `New-Api-User: <id>` header that must match the
// session user, even when the cookie is present. We use Node's built-in
// `node:http`/`node:https` rather than `fetch`/undici because undici treats
// `Cookie` as a forbidden header and silently strips it, so a manually
// managed session cookie would never reach the server.
//
// This module is pure network + parsing: no Express, no disk. The route layer
// (account-routes.ts) owns persistence and request guarding.

import http from 'node:http';
import https from 'node:https';
import type { AccountModel } from '@open-design/contracts';

export interface AccountUser {
  id: number;
  username: string;
  displayName: string;
  role: number;
  status: number;
  group: string;
}

export interface LoginResult {
  user: AccountUser;
  /** The raw `session=...` cookie pair, held by the caller in memory only. */
  sessionCookie: string;
}

export interface AccountBalance {
  quota: number;
  usedQuota: number;
}

interface ApiEnvelope<T> {
  success?: boolean;
  message?: string;
  data?: T;
}

/** A model entry from GET /api/pricing. */
interface PricingModel {
  model_name: string;
  enable_groups?: string[];
  supported_endpoint_types?: string[];
}

interface PricingResponse extends ApiEnvelope<PricingModel[]> {
  usable_group?: Record<string, string>;
}

interface RawResponse {
  status: number;
  raw: string;
  setCookies: string[];
}

interface JsonResponse<T> {
  status: number;
  body: ApiEnvelope<T>;
  raw: string;
  setCookies: string[];
}

/** Strip trailing slashes so we can append `/api/...` paths uniformly. */
export function normalizeBaseUrl(input: string): string {
  return input.trim().replace(/\/+$/, '');
}

/** Pull the `session=...` pair out of one or more Set-Cookie headers. */
function extractSessionCookie(setCookies: string[]): string | null {
  for (const cookie of setCookies) {
    const match = /(?:^|;\s*)?(session=[^;]+)/.exec(cookie);
    if (match) return match[1] ?? null;
  }
  return null;
}

/** Truncate a raw body for inclusion in error/log messages. */
function snippet(raw: string, max = 200): string {
  const trimmed = raw.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed;
}

/** Ensure an API key carries the conventional `sk-` prefix. */
export function ensureSkPrefix(key: string): string {
  const trimmed = key.trim();
  return trimmed.startsWith('sk-') ? trimmed : `sk-${trimmed}`;
}

/** Whether a key embedded in a list/detail envelope is the full secret
 * rather than a masked preview (some forks mask inline keys). */
function isFullKey(key: unknown): key is string {
  return (
    typeof key === 'string'
    && key.length > 0
    && !/[*…]/.test(key)
    && !key.includes('...')
  );
}

/** Issue a request via Node core http/https and capture status + raw body. */
function rawRequest(
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string },
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      reject(new Error(`invalid service URL: ${url}`));
      return;
    }
    const transport = parsed.protocol === 'https:' ? https : http;
    const headers: Record<string, string> = { ...init.headers };
    if (
      init.body != null
      && headers['Content-Length'] == null
      && headers['content-length'] == null
    ) {
      headers['Content-Length'] = String(Buffer.byteLength(init.body));
    }

    const req = transport.request(
      url,
      { method: init.method ?? 'GET', headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(chunk as Buffer));
        res.on('end', () => {
          const setCookieHeader = res.headers['set-cookie'];
          const setCookies = Array.isArray(setCookieHeader)
            ? setCookieHeader
            : setCookieHeader
              ? [setCookieHeader]
              : [];
          resolve({
            status: res.statusCode ?? 0,
            raw: Buffer.concat(chunks).toString('utf-8'),
            setCookies,
          });
        });
      },
    );
    req.on('error', reject);
    if (init.body != null) req.write(init.body);
    req.end();
  });
}

/**
 * A live, in-memory session against one account backend. Holds the session
 * cookie + user so protected calls can attach both required auth headers. The
 * route layer keeps one of these per dataDir and rebuilds it (lazy re-login)
 * from saved credentials when a call returns 401.
 */
export class AccountSession {
  private baseUrl: string | null = null;
  private sessionCookie: string | null = null;
  private user: AccountUser | null = null;

  isLoggedIn(): boolean {
    return Boolean(this.baseUrl && this.sessionCookie && this.user);
  }

  getUser(): AccountUser | null {
    return this.user;
  }

  getBaseUrl(): string | null {
    return this.baseUrl;
  }

  /** Restore a session from previously captured cookie + user (no network). */
  restore(baseUrl: string, sessionCookie: string, user: AccountUser): void {
    this.baseUrl = normalizeBaseUrl(baseUrl);
    this.sessionCookie = sessionCookie;
    this.user = user;
  }

  logout(): void {
    this.baseUrl = null;
    this.sessionCookie = null;
    this.user = null;
  }

  /** Authenticated headers for protected endpoints (cookie + user id). */
  private authHeaders(extra?: Record<string, string>): Record<string, string> {
    if (!this.sessionCookie || !this.user) {
      throw new Error('not logged in');
    }
    return {
      Cookie: this.sessionCookie,
      'New-Api-User': String(this.user.id),
      ...extra,
    };
  }

  private url(path: string): string {
    if (!this.baseUrl) throw new Error('account service URL not set');
    return `${this.baseUrl}${path}`;
  }

  private async requestJson<T>(
    url: string,
    init: { method?: string; headers?: Record<string, string>; body?: string },
  ): Promise<JsonResponse<T>> {
    const res = await rawRequest(url, init);
    let body: ApiEnvelope<T>;
    try {
      body = res.raw ? (JSON.parse(res.raw) as ApiEnvelope<T>) : {};
    } catch {
      throw new Error(
        `non-JSON response (HTTP ${res.status}): ${snippet(res.raw)}`,
      );
    }
    return { status: res.status, body, raw: res.raw, setCookies: res.setCookies };
  }

  private envelopeError(action: string, res: JsonResponse<unknown>): Error {
    const serverMsg = res.body.message?.trim();
    if (serverMsg) return new Error(serverMsg);
    return new Error(
      `${action} failed (HTTP ${res.status})${res.raw ? `: ${snippet(res.raw)}` : ''}`,
    );
  }

  /** POST /api/user/login — stores the session cookie + user on success. */
  async login(
    baseUrl: string,
    username: string,
    password: string,
  ): Promise<LoginResult> {
    const normalized = normalizeBaseUrl(baseUrl);
    if (!normalized) throw new Error('service URL is required');

    const res = await this.requestJson<
      Record<string, unknown> & { require_2fa?: boolean }
    >(`${normalized}/api/user/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });

    if (!res.body.success) throw this.envelopeError('login', res);
    if (res.body.data?.require_2fa) {
      throw new Error('2FA-enabled accounts are not supported');
    }

    const cookie = extractSessionCookie(res.setCookies);
    if (!cookie) throw new Error('login failed: no session cookie returned');

    const data = res.body.data ?? {};
    const id = Number(data.id);
    if (!Number.isFinite(id)) {
      throw new Error('login failed: no user info returned');
    }

    this.baseUrl = normalized;
    this.sessionCookie = cookie;
    this.user = {
      id,
      username: String(data.username ?? username),
      displayName: String(data.display_name ?? data.username ?? username),
      role: Number(data.role ?? 0),
      status: Number(data.status ?? 0),
      group: String(data.group ?? 'default'),
    };
    return { user: this.user, sessionCookie: cookie };
  }

  /**
   * Fetch the usable model list. Returns rich entries plus the account's
   * usable group. Tries GET /api/pricing first (newer newapi), falling back to
   * the legacy flat list for older servers.
   */
  async fetchModels(): Promise<{ models: AccountModel[]; usableGroup: string }> {
    try {
      return await this.fetchModelsFromPricing();
    } catch (pricingError) {
      try {
        return await this.fetchModelsLegacy();
      } catch {
        throw pricingError;
      }
    }
  }

  /** GET /api/pricing — the newer model list, group-filtered. */
  private async fetchModelsFromPricing(): Promise<{
    models: AccountModel[];
    usableGroup: string;
  }> {
    const res = await this.requestJson<PricingModel[]>(this.url('/api/pricing'), {
      headers: this.authHeaders(),
    });
    const pricing = res.body as PricingResponse;
    // /api/pricing usually omits `success` on success; only an explicit
    // `success: false` is an error.
    if (pricing.success === false) {
      throw this.envelopeError('fetch models', res);
    }

    const rawModels = Array.isArray(pricing.data) ? pricing.data : [];
    const usableGroups = new Set<string>(Object.keys(pricing.usable_group ?? {}));
    if (this.user?.group) usableGroups.add(this.user.group);

    const seen = new Set<string>();
    const models: AccountModel[] = [];
    for (const m of rawModels) {
      if (!m || typeof m.model_name !== 'string' || !m.model_name) continue;
      const groups = Array.isArray(m.enable_groups) ? m.enable_groups : [];
      const allowed =
        groups.length === 0
        || usableGroups.size === 0
        || groups.some((g) => usableGroups.has(g));
      if (!allowed) continue;
      if (seen.has(m.model_name)) continue;
      seen.add(m.model_name);
      models.push({
        modelName: m.model_name,
        enableGroups: groups,
        supportedEndpointTypes: Array.isArray(m.supported_endpoint_types)
          ? m.supported_endpoint_types
          : [],
      });
    }
    return { models, usableGroup: this.user?.group ?? 'default' };
  }

  /** GET /api/user/self/models — older newapi's flat usable-model list. */
  private async fetchModelsLegacy(): Promise<{
    models: AccountModel[];
    usableGroup: string;
  }> {
    const paths = ['/api/user/self/models', '/api/user/models'];
    let lastError: Error | null = null;
    for (const path of paths) {
      try {
        const res = await this.requestJson<unknown[]>(this.url(path), {
          headers: this.authHeaders(),
        });
        if (res.body.success === false) {
          lastError = this.envelopeError('fetch models', res);
          continue;
        }
        const data = Array.isArray(res.body.data) ? res.body.data : [];
        const seen = new Set<string>();
        const models: AccountModel[] = [];
        for (const name of data) {
          if (typeof name !== 'string' || !name || seen.has(name)) continue;
          seen.add(name);
          models.push({ modelName: name, enableGroups: [], supportedEndpointTypes: [] });
        }
        return { models, usableGroup: this.user?.group ?? 'default' };
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
      }
    }
    throw lastError ?? new Error('fetch models failed (legacy endpoints unavailable)');
  }

  /** GET /api/user/self — the account's quota figures. */
  async fetchBalance(): Promise<AccountBalance> {
    const res = await this.requestJson<Record<string, unknown>>(
      this.url('/api/user/self'),
      { headers: this.authHeaders() },
    );
    if (!res.body.success) throw this.envelopeError('fetch balance', res);
    const data = res.body.data ?? {};
    return {
      quota: Number(data.quota ?? 0),
      usedQuota: Number(data.used_quota ?? 0),
    };
  }

  /** GET /api/token — the account's API tokens (keys), full secret masked. */
  async listTokens(): Promise<
    Array<{ id: number; name: string; key: string; status: number; remainQuota?: number; unlimitedQuota?: boolean }>
  > {
    const res = await this.requestJson<unknown>(this.url('/api/token/?p=0&size=100'), {
      headers: this.authHeaders(),
    });
    if (res.body.success === false) throw this.envelopeError('fetch tokens', res);
    const data = res.body.data;
    const rows = Array.isArray(data)
      ? data
      : Array.isArray((data as { records?: unknown[] })?.records)
        ? (data as { records: unknown[] }).records
        : [];
    const out: Array<{
      id: number;
      name: string;
      key: string;
      status: number;
      remainQuota?: number;
      unlimitedQuota?: boolean;
    }> = [];
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const r = row as Record<string, unknown>;
      const id = Number(r.id);
      if (!Number.isFinite(id)) continue;
      const rawKey = typeof r.key === 'string' ? r.key : '';
      const entry: {
        id: number;
        name: string;
        key: string;
        status: number;
        remainQuota?: number;
        unlimitedQuota?: boolean;
      } = {
        id,
        name: String(r.name ?? ''),
        key: isFullKey(rawKey) ? ensureSkPrefix(rawKey) : '',
        status: Number(r.status ?? 0),
      };
      if (typeof r.remain_quota === 'number') entry.remainQuota = r.remain_quota;
      if (typeof r.unlimited_quota === 'boolean') {
        entry.unlimitedQuota = r.unlimited_quota;
      }
      out.push(entry);
    }
    return out;
  }

  /**
   * Return a usable `sk-` key for the account, creating a token when none
   * exists. Prefers a full inline key from the token list; otherwise mints a
   * new token via POST /api/token and reads its key back.
   */
  async ensureApiKey(preferredTokenId?: number): Promise<string> {
    const tokens = await this.listTokens();
    if (preferredTokenId != null) {
      const pick = tokens.find((t) => t.id === preferredTokenId && t.key);
      if (pick) return pick.key;
    }
    const withKey = tokens.find((t) => t.status === 1 && t.key) ?? tokens.find((t) => t.key);
    if (withKey) return withKey.key;

    // No usable inline key — mint a fresh token.
    const created = await this.requestJson<Record<string, unknown>>(
      this.url('/api/token'),
      {
        method: 'POST',
        headers: this.authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({
          name: 'open-design',
          remain_quota: 0,
          unlimited_quota: true,
          expired_time: -1,
        }),
      },
    );
    if (!created.body.success) throw this.envelopeError('create token', created);
    // Re-read so we get the persisted key.
    const refreshed = await this.listTokens();
    const minted = refreshed.find((t) => t.key);
    if (!minted) {
      throw new Error('token created but no usable key was returned');
    }
    return minted.key;
  }
}
