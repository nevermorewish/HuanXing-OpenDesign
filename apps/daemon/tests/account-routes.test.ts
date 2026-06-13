import express from 'express';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { registerAccountRoutes } from '../src/account-routes.js';
import { writeStoredAccount, type StoredAccount } from '../src/account-config.js';
import { readAppConfig, writeAppConfig } from '../src/app-config.js';

type JsonFetchResult = { status: number; body: any };

let server: http.Server | undefined;
let projectRoot: string;

const SAMPLE: StoredAccount = {
  baseUrl: 'https://api.example.com',
  username: 'alice',
  password: 'hunter2',
  userId: 7,
  apiKey: 'sk-abcdef999000',
  selectedModels: ['gpt-5'],
  usableGroup: 'vip',
  savedAt: 1_700_000_000_000,
};

beforeEach(() => {
  projectRoot = mkdtempSync(path.join(tmpdir(), 'od-account-routes-'));
  // The daemon test harness (tests/setup.ts) sets OD_DATA_DIR globally.
  // Clear the dir overrides so each test resolves to its own
  // <projectRoot>/.od instead of the shared harness dir.
  delete process.env.OD_ACCOUNT_CONFIG_DIR;
  delete process.env.OD_DATA_DIR;
});

afterEach(async () => {
  await new Promise<void>((resolve, reject) => {
    if (!server) return resolve();
    server.close((error?: Error) => (error ? reject(error) : resolve()));
  });
  server = undefined;
  rmSync(projectRoot, { recursive: true, force: true });
});

// Start the account routes with a configurable same-origin verdict so we can
// exercise both the accepted and rejected paths.
async function startServer(sameOrigin: boolean): Promise<string> {
  const app = express();
  app.use(express.json());
  registerAccountRoutes(app, {
    http: {
      isLocalSameOrigin: () => sameOrigin,
      resolvedPortRef: { current: 0 },
      sendApiError: (res: any, status: number, code: string, message: string, extras = {}) => {
        res.status(status).json({ error: { code, message, ...extras } });
      },
    } as any,
    paths: { PROJECT_ROOT: projectRoot } as any,
    appConfig: { readAppConfig, writeAppConfig } as any,
  });
  return await new Promise<string>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server!.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve(`http://127.0.0.1:${port}`);
    });
  });
}

async function getJson(base: string, p: string): Promise<JsonFetchResult> {
  const resp = await fetch(`${base}${p}`);
  return { status: resp.status, body: await resp.json().catch(() => ({})) };
}

describe('account-routes', () => {
  it('rejects cross-origin requests with 403', async () => {
    const base = await startServer(false);
    const res = await getJson(base, '/api/account/status');
    expect(res.status).toBe(403);
  });

  it('reports logged-out status when no account is stored', async () => {
    const base = await startServer(true);
    const res = await getJson(base, '/api/account/status');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ loggedIn: false, tokenConfigured: false });
  });

  it('never leaks the password or full key in status', async () => {
    await writeStoredAccount(projectRoot, SAMPLE);
    const base = await startServer(true);
    const res = await getJson(base, '/api/account/status');
    expect(res.status).toBe(200);
    expect(res.body.loggedIn).toBe(true);
    expect(res.body.apiKeyTail).toBe('9000');
    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toContain('hunter2');
    expect(serialized).not.toContain('sk-abcdef999000');
  });

  it('returns the brand config', async () => {
    const base = await startServer(true);
    const res = await getJson(base, '/api/account/brand');
    expect(res.status).toBe(200);
    expect(res.body.brand.id).toBe('open-design');
    expect(res.body.brand.productName).toBe('Open Design');
  });

  it('clears the stored account on logout', async () => {
    await writeStoredAccount(projectRoot, SAMPLE);
    const base = await startServer(true);
    const resp = await fetch(`${base}/api/account/logout`, { method: 'POST' });
    expect(resp.status).toBe(200);
    const status = await getJson(base, '/api/account/status');
    expect(status.body.loggedIn).toBe(false);
  });

  it('rejects login without required fields', async () => {
    const base = await startServer(true);
    const resp = await fetch(`${base}/api/account/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ baseUrl: '', username: '', password: '' }),
    });
    expect(resp.status).toBe(400);
  });
});
