// Shared web/daemon/CLI DTOs for the Huanxing-style account login feature.
//
// The daemon logs into a newapi/clawpanel backend (Go/Gin) with a server-held
// HttpOnly session cookie, fetches the usable model list + an `sk-` API key,
// and registers the chosen models as a BYOK provider. These types are the
// wire contract between `apps/daemon/src/account-routes.ts`, the `od account`
// CLI, and the `apps/web` login UI. Keep them pure TS — no Node/Next/browser.

/** A model entry surfaced by the backend's GET /api/pricing endpoint. */
export interface AccountModel {
  /** Model id used when calling the relay, e.g. `claude-sonnet-4-6`. */
  modelName: string;
  /** Account groups allowed to use this model (empty = all groups). */
  enableGroups: string[];
  /** Endpoint families the model supports, e.g. `['chat']`, `['image']`. */
  supportedEndpointTypes: string[];
}

/** Login credentials posted to POST /api/account/login. */
export interface AccountLoginRequest {
  baseUrl: string;
  username: string;
  password: string;
}

/**
 * Non-secret account snapshot. Returned by GET /api/account/status and the
 * login/save responses. Never carries the password or the raw session cookie;
 * the API key is reduced to its last-4 tail.
 */
export interface AccountStatus {
  loggedIn: boolean;
  baseUrl?: string;
  userId?: number;
  username?: string;
  /** The account's default group from the backend's `usable_group` map. */
  usableGroup?: string;
  /** Whether an `sk-` key has been minted and stored for this account. */
  tokenConfigured: boolean;
  /** Last 4 chars of the stored `sk-` key, for display only. */
  apiKeyTail?: string;
  /** Epoch ms when the account was last persisted. */
  savedAt?: number;
}

export interface AccountModelsResponse {
  models: AccountModel[];
  /** The account's default usable group label. */
  usableGroup: string;
  /** Model ids previously saved as the account provider. */
  selected: string[];
}

/** An API token (key) belonging to the account, with the secret masked. */
export interface AccountToken {
  id: number;
  name: string;
  /** Last 4 chars of the key; the full secret never leaves the daemon. */
  keyTail: string;
  /** Backend token status (1 = enabled). */
  status: number;
  remainQuota?: number;
  unlimitedQuota?: boolean;
}

export interface AccountTokensResponse {
  tokens: AccountToken[];
}

export interface AccountBalanceResponse {
  quota: number;
  usedQuota: number;
  requestCount?: number;
  group?: string;
}

/** The provider protocols an account's models can be registered under. */
export type AccountProviderProtocol = 'openai' | 'anthropic';

export interface AccountSaveModelsRequest {
  /** Model ids the user chose to register. */
  models: string[];
  /** Which BYOK protocol to register under. Defaults to `openai`. */
  apiProtocol?: AccountProviderProtocol;
}

/**
 * The provider config derived from a save — mirrors the account's `sk-` key,
 * base URL, and chosen models onto OpenDesign's BYOK surface. The key is shown
 * only by its tail here; the full key travels solely in
 * {@link AccountSaveModelsResponse.apiKey}.
 */
export interface AccountProviderConfig {
  apiProtocol: AccountProviderProtocol;
  baseUrl: string;
  apiKeyTail: string;
  models: string[];
  activeModel: string;
}

export interface AccountSaveModelsResponse {
  provider: AccountProviderConfig;
  selected: string[];
  /**
   * The full `sk-` key, returned ONLY on this same-origin POST so the web app
   * can write its localStorage BYOK config once. Never persisted to logs and
   * never returned by GET endpoints.
   */
  apiKey?: string;
  /**
   * True when the chosen agent could not be mirrored into the daemon's
   * `agentCliEnv` (only claude/codex are allowlisted), so only the in-app
   * proxy provider was configured.
   */
  inAppOnly: boolean;
}

/**
 * Runtime brand config backing the account feature's default URLs and labels.
 * This is intentionally separate from packaging identity (appName/appId are
 * forward-compat only and unused by the build today).
 */
export interface BrandConfig {
  id: string;
  appName: string;
  productName: string;
  /** Default login service base URL + the 官网 (official site) link. */
  serviceUrl: string;
  /** 充值 (recharge / top-up) page URL. */
  rechargeUrl?: string;
  /** Official site URL when distinct from `serviceUrl`. */
  officialUrl?: string;
  /** Update feed base, for forward-compat with packaging. */
  updateFeedBaseUrl?: string;
  /** Per-brand data dir name, for forward-compat with packaging. */
  dataDirName?: string;
}

export interface BrandConfigResponse {
  brand: BrandConfig;
}

export const DEFAULT_BRAND_CONFIG: BrandConfig = {
  id: 'open-design',
  appName: 'Open Design',
  productName: 'Open Design',
  serviceUrl: '',
};
