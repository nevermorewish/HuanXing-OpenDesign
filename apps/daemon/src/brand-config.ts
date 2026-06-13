// Runtime brand resolver for the account login feature.
//
// This is the LIGHTEST viable brand surface: it only provides the default
// service/recharge/official URLs and display labels the account UI needs. It
// is deliberately decoupled from packaging identity (appName/appId/channel),
// which stays owned by tools/pack so the channel-distinct app identity
// (stable / beta / preview) is never destabilized by this feature.
//
// Resolution precedence (high → low):
//   1. Env overrides: OD_BRAND_ID, OD_ACCOUNT_SERVICE_URL,
//      OD_ACCOUNT_RECHARGE_URL, OD_ACCOUNT_OFFICIAL_URL
//   2. brands/<OD_BRAND_ID>.json under <projectRoot>/brands (or
//      OD_BRAND_CONFIG_DIR), when present
//   3. DEFAULT_BRAND_CONFIG ("Open Design", empty serviceUrl)

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { DEFAULT_BRAND_CONFIG, type BrandConfig } from '@open-design/contracts';
import { expandHomePrefix } from './home-expansion.js';

function envValue(name: string): string | undefined {
  const raw = process.env[name];
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed ? trimmed : undefined;
}

function brandConfigDir(projectRoot: string): string {
  const override = envValue('OD_BRAND_CONFIG_DIR');
  if (override) {
    const expanded = expandHomePrefix(override);
    return path.isAbsolute(expanded) ? expanded : path.resolve(projectRoot, expanded);
  }
  return path.join(projectRoot, 'brands');
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

/** Coerce a brands/<id>.json blob into a BrandConfig, keeping only string
 * fields and falling back to the default for anything missing. */
function coerceBrandFile(raw: unknown, fallbackId: string): BrandConfig {
  if (!isPlainObject(raw)) return { ...DEFAULT_BRAND_CONFIG, id: fallbackId };
  const str = (k: string): string | undefined =>
    typeof raw[k] === 'string' && (raw[k] as string).trim()
      ? (raw[k] as string).trim()
      : undefined;
  const brand: BrandConfig = {
    id: str('id') ?? fallbackId,
    appName: str('appName') ?? DEFAULT_BRAND_CONFIG.appName,
    productName: str('productName') ?? str('appName') ?? DEFAULT_BRAND_CONFIG.productName,
    serviceUrl: str('serviceUrl') ?? DEFAULT_BRAND_CONFIG.serviceUrl,
  };
  const recharge = str('rechargeUrl');
  const official = str('officialUrl');
  const updateFeed = str('updateFeedBaseUrl');
  const dataDir = str('dataDirName');
  if (recharge) brand.rechargeUrl = recharge;
  if (official) brand.officialUrl = official;
  if (updateFeed) brand.updateFeedBaseUrl = updateFeed;
  if (dataDir) brand.dataDirName = dataDir;
  return brand;
}

/** Read brands/<id>.json when a brand id is configured and the file exists. */
function readBrandFile(projectRoot: string, brandId: string): BrandConfig | null {
  const file = path.join(brandConfigDir(projectRoot), `${brandId}.json`);
  try {
    const raw = readFileSync(file, 'utf8');
    return coerceBrandFile(JSON.parse(raw), brandId);
  } catch (err: unknown) {
    const e = err as { code?: string; name?: string; message?: string };
    if (e.code === 'ENOENT') return null;
    if (e.name === 'SyntaxError') {
      console.error(`[brand] Corrupted JSON in ${file}:`, e.message);
      return null;
    }
    throw err;
  }
}

/**
 * Resolve the active brand config. Env overrides win over the brand file,
 * which wins over the built-in default. URL env overrides apply on top of
 * whatever the brand id resolved to, so a deployment can point just the
 * service URL at its backend without authoring a brand file.
 */
export function resolveBrandConfig(projectRoot: string): BrandConfig {
  const brandId = envValue('OD_BRAND_ID');
  const fromFile = brandId ? readBrandFile(projectRoot, brandId) : null;
  const base: BrandConfig = fromFile ?? {
    ...DEFAULT_BRAND_CONFIG,
    ...(brandId ? { id: brandId } : {}),
  };

  const serviceUrl = envValue('OD_ACCOUNT_SERVICE_URL');
  const rechargeUrl = envValue('OD_ACCOUNT_RECHARGE_URL');
  const officialUrl = envValue('OD_ACCOUNT_OFFICIAL_URL');

  const resolved: BrandConfig = { ...base };
  if (serviceUrl) resolved.serviceUrl = serviceUrl;
  if (rechargeUrl) resolved.rechargeUrl = rechargeUrl;
  if (officialUrl) resolved.officialUrl = officialUrl;
  return resolved;
}
