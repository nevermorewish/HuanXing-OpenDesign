// Daemon-owned routes for the Huanxing-style account login.
//
// The account backend (newapi / clawpanel) authenticates with a server-held
// HttpOnly session cookie. We keep one in-memory AccountSession per dataDir
// and re-login lazily from the stored username/password when a protected call
// fails. Credentials + the minted `sk-` key persist via account-config.ts; the
// session cookie itself is never written to disk.
//
// Endpoints (all guarded by isLocalSameOrigin — the daemon is loopback-only):
//   POST /api/account/login        — credentials → session, persist account
//   POST /api/account/logout       — drop session + delete stored account
//   GET  /api/account/status       — non-secret account snapshot
//   GET  /api/account/models       — usable model list + saved selection
//   GET  /api/account/tokens       — account API tokens (keys masked)
//   GET  /api/account/balance      — account quota figures
//   POST /api/account/save-models  — register chosen models as a BYOK provider
//   GET  /api/account/brand        — active brand config (URLs + labels)

import type { Express } from 'express';
import type {
  AccountProviderProtocol,
  AccountSaveModelsResponse,
} from '@open-design/contracts';
import type { RouteDeps } from './server-context.js';
import { AccountSession, ensureSkPrefix } from './account-session.js';
import {
  apiKeyTail,
  clearStoredAccount,
  readStoredAccount,
  toAccountStatus,
  writeStoredAccount,
  type StoredAccount,
} from './account-config.js';
import { resolveBrandConfig } from './brand-config.js';

export interface RegisterAccountRoutesDeps
  extends RouteDeps<'http' | 'paths' | 'appConfig'> {}

// Which agent slot + env keys back each BYOK protocol. Mirrors the allowlist
// in app-config.ts (validateAgentCliEnv only honors claude/codex base-url +
// key pairs); for any other protocol the daemon mirror is a no-op and only the
// in-app proxy provider (web localStorage) is configured.
const PROTOCOL_AGENT_ENV: Record<
  AccountProviderProtocol,
  { agentId: string; baseUrlKey: string; keyKey: string }
> = {
  anthropic: {
    agentId: 'claude',
    baseUrlKey: 'ANTHROPIC_BASE_URL',
    keyKey: 'ANTHROPIC_AUTH_TOKEN',
  },
  openai: {
    agentId: 'codex',
    baseUrlKey: 'OPENAI_BASE_URL',
    keyKey: 'OPENAI_API_KEY',
  },
};

export function registerAccountRoutes(
  app: Express,
  ctx: RegisterAccountRoutesDeps,
) {
  const { isLocalSameOrigin, resolvedPortRef, sendApiError } = ctx.http;
  const { PROJECT_ROOT } = ctx.paths;
  const getResolvedPort = () => resolvedPortRef.current;

  // One live session per project root. Rebuilt by ensureSession() from the
  // stored credentials whenever it is empty (cold start) or invalidated.
  const sessions = new Map<string, AccountSession>();

  const guard = (req: unknown, res: any): boolean => {
    if (!isLocalSameOrigin(req, getResolvedPort())) {
      res.status(403).json({ error: 'cross-origin request rejected' });
      return false;
    }
    return true;
  };

  /** Return a logged-in session, re-logging in from stored credentials when
   * the in-memory session is missing. Throws when no account is stored. */
  const ensureSession = async (): Promise<{
    session: AccountSession;
    account: StoredAccount;
  }> => {
    const account = await readStoredAccount(PROJECT_ROOT);
    if (!account) throw new Error('not logged in');
    let session = sessions.get(PROJECT_ROOT);
    if (!session || !session.isLoggedIn()) {
      session = new AccountSession();
      await session.login(account.baseUrl, account.username, account.password);
      sessions.set(PROJECT_ROOT, session);
    }
    return { session, account };
  };

  const errMessage = (err: unknown): string =>
    err instanceof Error ? err.message : String(err);

  app.post('/api/account/login', async (req, res) => {
    if (!guard(req, res)) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const baseUrl = typeof body.baseUrl === 'string' ? body.baseUrl.trim() : '';
    const username = typeof body.username === 'string' ? body.username.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    if (!baseUrl || !username || !password) {
      return sendApiError(
        res,
        400,
        'BAD_REQUEST',
        'baseUrl, username and password are required',
      );
    }
    try {
      const session = new AccountSession();
      const { user } = await session.login(baseUrl, username, password);
      sessions.set(PROJECT_ROOT, session);

      // Preserve any previously chosen models when re-logging into the same
      // account so a session refresh doesn't wipe the saved selection.
      const prev = await readStoredAccount(PROJECT_ROOT);
      const selectedModels =
        prev && prev.baseUrl === session.getBaseUrl() && prev.username === user.username
          ? prev.selectedModels
          : [];
      const apiKey =
        prev && prev.username === user.username ? prev.apiKey : undefined;

      const account: StoredAccount = {
        baseUrl: session.getBaseUrl() ?? baseUrl,
        username: user.username,
        password,
        userId: user.id,
        selectedModels,
        usableGroup: user.group,
        savedAt: Date.now(),
      };
      if (apiKey) account.apiKey = apiKey;
      await writeStoredAccount(PROJECT_ROOT, account);
      res.json(toAccountStatus(account));
    } catch (err) {
      return sendApiError(res, 401, 'LOGIN_FAILED', errMessage(err));
    }
  });

  app.post('/api/account/logout', async (req, res) => {
    if (!guard(req, res)) return;
    sessions.get(PROJECT_ROOT)?.logout();
    sessions.delete(PROJECT_ROOT);
    await clearStoredAccount(PROJECT_ROOT);
    res.json({ loggedIn: false, tokenConfigured: false });
  });

  app.get('/api/account/status', async (req, res) => {
    if (!guard(req, res)) return;
    try {
      const account = await readStoredAccount(PROJECT_ROOT);
      res.json(toAccountStatus(account));
    } catch (err) {
      return sendApiError(res, 500, 'INTERNAL', errMessage(err));
    }
  });

  app.get('/api/account/models', async (req, res) => {
    if (!guard(req, res)) return;
    try {
      const { session, account } = await ensureSession();
      const { models, usableGroup } = await session.fetchModels();
      res.json({ models, usableGroup, selected: account.selectedModels });
    } catch (err) {
      const msg = errMessage(err);
      const status = msg === 'not logged in' ? 401 : 502;
      return sendApiError(res, status, 'ACCOUNT_MODELS_FAILED', msg);
    }
  });

  app.get('/api/account/tokens', async (req, res) => {
    if (!guard(req, res)) return;
    try {
      const { session } = await ensureSession();
      const rows = await session.listTokens();
      res.json({
        tokens: rows.map((t) => ({
          id: t.id,
          name: t.name,
          keyTail: apiKeyTail(t.key) ?? '',
          status: t.status,
          remainQuota: t.remainQuota,
          unlimitedQuota: t.unlimitedQuota,
        })),
      });
    } catch (err) {
      const msg = errMessage(err);
      const status = msg === 'not logged in' ? 401 : 502;
      return sendApiError(res, status, 'ACCOUNT_TOKENS_FAILED', msg);
    }
  });

  app.get('/api/account/balance', async (req, res) => {
    if (!guard(req, res)) return;
    try {
      const { session, account } = await ensureSession();
      const balance = await session.fetchBalance();
      res.json({
        quota: balance.quota,
        usedQuota: balance.usedQuota,
        group: account.usableGroup,
      });
    } catch (err) {
      const msg = errMessage(err);
      const status = msg === 'not logged in' ? 401 : 502;
      return sendApiError(res, status, 'ACCOUNT_BALANCE_FAILED', msg);
    }
  });

  app.post('/api/account/save-models', async (req, res) => {
    if (!guard(req, res)) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const models = Array.isArray(body.models)
      ? body.models.filter((m): m is string => typeof m === 'string' && m.length > 0)
      : [];
    const apiProtocol: AccountProviderProtocol =
      body.apiProtocol === 'anthropic' ? 'anthropic' : 'openai';
    if (models.length === 0) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'models must be a non-empty array');
    }
    try {
      const { session, account } = await ensureSession();
      const baseUrl = session.getBaseUrl() ?? account.baseUrl;
      const apiKey = ensureSkPrefix(account.apiKey ?? (await session.ensureApiKey()));
      const activeModel = models[0]!;

      // Persist the chosen models + key onto the account record.
      const nextAccount: StoredAccount = {
        ...account,
        apiKey,
        selectedModels: models,
        savedAt: Date.now(),
      };
      await writeStoredAccount(PROJECT_ROOT, nextAccount);

      // Mirror into the daemon's agentCliEnv when the protocol maps to an
      // allowlisted agent (claude/codex). validateAgentCliEnv replaces the
      // whole map, so read-merge-write to preserve other agents' env.
      const mapping = PROTOCOL_AGENT_ENV[apiProtocol];
      let inAppOnly = true;
      if (mapping) {
        const existing = await ctx.appConfig.readAppConfig(PROJECT_ROOT);
        const agentCliEnv: Record<string, Record<string, string>> = {
          ...(existing.agentCliEnv ?? {}),
        };
        agentCliEnv[mapping.agentId] = {
          ...(agentCliEnv[mapping.agentId] ?? {}),
          [mapping.baseUrlKey]: baseUrl,
          [mapping.keyKey]: apiKey,
        };
        await ctx.appConfig.writeAppConfig(PROJECT_ROOT, { agentCliEnv });
        inAppOnly = false;
      }

      const payload: AccountSaveModelsResponse = {
        provider: {
          apiProtocol,
          baseUrl,
          apiKeyTail: apiKeyTail(apiKey) ?? '',
          models,
          activeModel,
        },
        selected: models,
        apiKey,
        inAppOnly,
      };
      res.json(payload);
    } catch (err) {
      const msg = errMessage(err);
      const status = msg === 'not logged in' ? 401 : 502;
      return sendApiError(res, status, 'ACCOUNT_SAVE_FAILED', msg);
    }
  });

  app.get('/api/account/brand', (req, res) => {
    if (!guard(req, res)) return;
    res.json({ brand: resolveBrandConfig(PROJECT_ROOT) });
  });
}
