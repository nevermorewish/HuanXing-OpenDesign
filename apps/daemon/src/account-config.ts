// Persistent storage for the Huanxing-style account login.
//
// Mirrors the pattern in `xai-tokens.ts` (atomic write + per-dataDir in-memory
// mutex + chmod 0600), but stores the account credentials and the minted `sk-`
// key rather than an OAuth token. The session cookie is intentionally NOT
// persisted — it is HttpOnly and short-lived, and the daemon can re-login from
// the stored username/password whenever a protected call returns 401.
//
// File: `<accountConfigDir>/account.json`
// Permissions: chmod 0600 best-effort on POSIX.
// Lock: in-memory promise chain keyed by dataDir.
//
// Storage location (precedence high → low), matching media-config.ts:
//   1. OD_ACCOUNT_CONFIG_DIR=DIR  → <DIR>/account.json
//   2. OD_DATA_DIR=DIR            → <DIR>/account.json
//   3. (default)                  → <projectRoot>/.od/account.json
//
// The file holds the password in plaintext (chmod 0600). The daemon listens on
// 127.0.0.1 only and the workspace is already trusted — the same trust model
// as media-config.json's stored API keys. Power users can keep credentials out
// of the workspace via OD_ACCOUNT_* env overrides (see resolveStoredAccount).

import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import type { AccountStatus } from '@open-design/contracts';
import { expandHomePrefix } from './home-expansion.js';

export interface StoredAccount {
  baseUrl: string;
  username: string;
  /** Plaintext password, kept for lazy re-login. chmod 0600 on POSIX. */
  password: string;
  userId: number;
  /** The minted `sk-` key registered as the BYOK provider credential. */
  apiKey?: string;
  /** Model ids the user chose to register as the account provider. */
  selectedModels: string[];
  usableGroup?: string;
  savedAt: number;
}

function resolveOverrideDir(raw: string, projectRoot: string): string {
  const expanded = expandHomePrefix(raw);
  return path.isAbsolute(expanded)
    ? expanded
    : path.resolve(projectRoot, expanded);
}

function envOverrideDir(envName: string, projectRoot: string): string | null {
  const raw = process.env[envName];
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed ? resolveOverrideDir(trimmed, projectRoot) : null;
}

/** Resolve the directory account.json lives in. Precedence mirrors
 * media-config.ts so credentials and the rest of the daemon's state stay
 * together under a custom OD_DATA_DIR. */
export function accountConfigDir(projectRoot: string): string {
  return (
    envOverrideDir('OD_ACCOUNT_CONFIG_DIR', projectRoot)
    ?? envOverrideDir('OD_DATA_DIR', projectRoot)
    ?? path.join(projectRoot, '.od')
  );
}

function accountFile(projectRoot: string): string {
  return path.join(accountConfigDir(projectRoot), 'account.json');
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

/** Coerce a freeform JSON blob into the typed shape, dropping malformed
 * fields. Used at read time and as a defensive pass against hand edits. */
export function sanitizeStoredAccount(raw: unknown): StoredAccount | null {
  if (!isPlainObject(raw)) return null;
  const baseUrl = typeof raw.baseUrl === 'string' ? raw.baseUrl.trim() : '';
  const username = typeof raw.username === 'string' ? raw.username.trim() : '';
  const password = typeof raw.password === 'string' ? raw.password : '';
  const userId = Number(raw.userId);
  if (!baseUrl || !username || !password || !Number.isFinite(userId)) {
    return null;
  }
  const apiKey =
    typeof raw.apiKey === 'string' && raw.apiKey.trim() ? raw.apiKey.trim() : undefined;
  const selectedModels = Array.isArray(raw.selectedModels)
    ? raw.selectedModels.filter((m): m is string => typeof m === 'string' && m.length > 0)
    : [];
  const usableGroup =
    typeof raw.usableGroup === 'string' && raw.usableGroup.trim()
      ? raw.usableGroup.trim()
      : undefined;
  const savedAt =
    typeof raw.savedAt === 'number' && Number.isFinite(raw.savedAt)
      ? raw.savedAt
      : Date.now();
  const out: StoredAccount = { baseUrl, username, password, userId, selectedModels, savedAt };
  if (apiKey) out.apiKey = apiKey;
  if (usableGroup) out.usableGroup = usableGroup;
  return out;
}

export async function readStoredAccount(
  projectRoot: string,
): Promise<StoredAccount | null> {
  try {
    const raw = await readFile(accountFile(projectRoot), 'utf8');
    return sanitizeStoredAccount(JSON.parse(raw));
  } catch (err: unknown) {
    const e = err as { code?: string; name?: string; message?: string };
    if (e.code === 'ENOENT') return null;
    if (e.name === 'SyntaxError') {
      console.error('[account] Corrupted JSON, treating as logged out:', e.message);
      return null;
    }
    throw err;
  }
}

const writeLocks = new Map<string, Promise<unknown>>();

async function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = writeLocks.get(key) ?? Promise.resolve();
  const task = prev.catch(() => {}).then(fn);
  writeLocks.set(key, task);
  try {
    return await task;
  } finally {
    if (writeLocks.get(key) === task) writeLocks.delete(key);
  }
}

async function writeAccountFile(
  projectRoot: string,
  next: StoredAccount,
): Promise<StoredAccount> {
  const file = accountFile(projectRoot);
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = file + '.' + randomBytes(4).toString('hex') + '.tmp';
  await writeFile(tmp, JSON.stringify(next, null, 2), 'utf8');
  await rename(tmp, file);
  // Best-effort lockdown: the file holds the account password + `sk-` key.
  try {
    await chmod(file, 0o600);
  } catch (err: unknown) {
    const e = err as { code?: string; message?: string };
    if (e.code !== 'ENOTSUP' && e.code !== 'EPERM') {
      console.warn('[account] could not chmod 0600', file, e.message ?? err);
    }
  }
  return next;
}

/** Atomically persist the account record. */
export async function writeStoredAccount(
  projectRoot: string,
  account: StoredAccount,
): Promise<StoredAccount> {
  return withLock(accountFile(projectRoot), () =>
    writeAccountFile(projectRoot, account),
  );
}

/** Atomically delete the stored account. No-op when absent. */
export async function clearStoredAccount(projectRoot: string): Promise<void> {
  await withLock(accountFile(projectRoot), async () => {
    try {
      await unlink(accountFile(projectRoot));
    } catch (err: unknown) {
      const e = err as { code?: string };
      if (e.code !== 'ENOENT') throw err;
    }
  });
}

/** Last 4 chars of an `sk-` key, for display only. */
export function apiKeyTail(key: string | undefined): string | undefined {
  if (!key) return undefined;
  return key.length <= 4 ? key : key.slice(-4);
}

/** Build the non-secret status view from a stored account (or logged-out). */
export function toAccountStatus(account: StoredAccount | null): AccountStatus {
  if (!account) {
    return { loggedIn: false, tokenConfigured: false };
  }
  const status: AccountStatus = {
    loggedIn: true,
    baseUrl: account.baseUrl,
    userId: account.userId,
    username: account.username,
    tokenConfigured: Boolean(account.apiKey),
    savedAt: account.savedAt,
  };
  if (account.usableGroup) status.usableGroup = account.usableGroup;
  const tail = apiKeyTail(account.apiKey);
  if (tail) status.apiKeyTail = tail;
  return status;
}
