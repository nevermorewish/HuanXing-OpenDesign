import { mkdtemp, rm, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  accountConfigDir,
  apiKeyTail,
  clearStoredAccount,
  readStoredAccount,
  sanitizeStoredAccount,
  toAccountStatus,
  writeStoredAccount,
  type StoredAccount,
} from '../src/account-config.js';

const SAMPLE: StoredAccount = {
  baseUrl: 'https://api.example.com',
  username: 'alice',
  password: 'hunter2',
  userId: 42,
  apiKey: 'sk-abcdef123456',
  selectedModels: ['gpt-5', 'claude-sonnet-4-6'],
  usableGroup: 'vip',
  savedAt: 1_700_000_000_000,
};

describe('account-config', () => {
  let projectRoot: string;
  const savedEnv = { ...process.env };

  beforeEach(async () => {
    projectRoot = await mkdtemp(path.join(tmpdir(), 'od-account-'));
    // The daemon test harness (tests/setup.ts) sets OD_DATA_DIR globally.
    // Clear the dir overrides so each test resolves to its own
    // <projectRoot>/.od instead of the shared harness dir.
    delete process.env.OD_ACCOUNT_CONFIG_DIR;
    delete process.env.OD_DATA_DIR;
  });

  afterEach(async () => {
    await rm(projectRoot, { recursive: true, force: true });
    process.env = { ...savedEnv };
  });

  it('round-trips a stored account through write + read', async () => {
    await writeStoredAccount(projectRoot, SAMPLE);
    const read = await readStoredAccount(projectRoot);
    expect(read).toEqual(SAMPLE);
  });

  it('returns null when no account is stored', async () => {
    expect(await readStoredAccount(projectRoot)).toBeNull();
  });

  it('clears the stored account (and is a no-op when already absent)', async () => {
    await writeStoredAccount(projectRoot, SAMPLE);
    await clearStoredAccount(projectRoot);
    expect(await readStoredAccount(projectRoot)).toBeNull();
    // second clear must not throw
    await clearStoredAccount(projectRoot);
    expect(await readStoredAccount(projectRoot)).toBeNull();
  });

  it('resolves the config dir with OD_ACCOUNT_CONFIG_DIR > OD_DATA_DIR > default', () => {
    delete process.env.OD_ACCOUNT_CONFIG_DIR;
    delete process.env.OD_DATA_DIR;
    expect(accountConfigDir(projectRoot)).toBe(path.join(projectRoot, '.od'));

    process.env.OD_DATA_DIR = path.join(projectRoot, 'data');
    expect(accountConfigDir(projectRoot)).toBe(path.join(projectRoot, 'data'));

    process.env.OD_ACCOUNT_CONFIG_DIR = path.join(projectRoot, 'creds');
    expect(accountConfigDir(projectRoot)).toBe(path.join(projectRoot, 'creds'));
  });

  it('drops malformed records on sanitize', () => {
    expect(sanitizeStoredAccount(null)).toBeNull();
    expect(sanitizeStoredAccount({ baseUrl: '', username: 'x', password: 'y', userId: 1 })).toBeNull();
    expect(sanitizeStoredAccount({ baseUrl: 'u', username: 'x', password: 'y', userId: NaN })).toBeNull();
    const ok = sanitizeStoredAccount({
      baseUrl: 'u',
      username: 'x',
      password: 'y',
      userId: 3,
      selectedModels: ['a', 7, 'b'],
    });
    expect(ok?.selectedModels).toEqual(['a', 'b']);
  });

  it('masks secrets in the status view and never leaks the password', () => {
    const status = toAccountStatus(SAMPLE);
    expect(status.loggedIn).toBe(true);
    expect(status.username).toBe('alice');
    expect(status.tokenConfigured).toBe(true);
    expect(status.apiKeyTail).toBe('3456');
    // No password, no full key anywhere in the serialized status.
    const serialized = JSON.stringify(status);
    expect(serialized).not.toContain('hunter2');
    expect(serialized).not.toContain('sk-abcdef123456');
  });

  it('reports logged-out status for a null account', () => {
    expect(toAccountStatus(null)).toEqual({ loggedIn: false, tokenConfigured: false });
  });

  it('computes the api key tail defensively', () => {
    expect(apiKeyTail(undefined)).toBeUndefined();
    expect(apiKeyTail('sk-12345')).toBe('2345');
    expect(apiKeyTail('ab')).toBe('ab');
  });

  it('writes the file under .od by default', async () => {
    await writeStoredAccount(projectRoot, SAMPLE);
    const file = path.join(projectRoot, '.od', 'account.json');
    const raw = JSON.parse(await readFile(file, 'utf8'));
    expect(raw.username).toBe('alice');
    // chmod is best-effort; on POSIX confirm it is not world-readable.
    if (process.platform !== 'win32') {
      const mode = (await stat(file)).mode & 0o077;
      expect(mode).toBe(0);
    }
  });
});
