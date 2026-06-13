import { describe, expect, it } from 'vitest';
import {
  DEFAULT_BRAND_CONFIG,
  type AccountSaveModelsRequest,
  type AccountSaveModelsResponse,
  type AccountStatus,
  type BrandConfig,
} from '../src/api/account';

describe('account contracts', () => {
  it('ships a neutral default brand config (no leaked service URL)', () => {
    expect(DEFAULT_BRAND_CONFIG.id).toBe('open-design');
    expect(DEFAULT_BRAND_CONFIG.productName).toBe('Open Design');
    expect(DEFAULT_BRAND_CONFIG.serviceUrl).toBe('');
  });

  it('models a logged-out status with no optional secret fields', () => {
    const status: AccountStatus = { loggedIn: false, tokenConfigured: false };
    expect(status.username).toBeUndefined();
    expect(status.apiKeyTail).toBeUndefined();
  });

  it('keeps the save request/response provider shapes aligned', () => {
    const req: AccountSaveModelsRequest = {
      models: ['gpt-5', 'claude-sonnet-4-6'],
      apiProtocol: 'openai',
    };
    const res: AccountSaveModelsResponse = {
      provider: {
        apiProtocol: req.apiProtocol ?? 'openai',
        baseUrl: 'https://api.example.com',
        apiKeyTail: '3456',
        models: req.models,
        activeModel: req.models[0]!,
      },
      selected: req.models,
      apiKey: 'sk-full-secret',
      inAppOnly: false,
    };
    expect(res.provider.activeModel).toBe('gpt-5');
    expect(res.provider.models).toEqual(req.models);
    expect(res.selected).toEqual(req.models);
  });

  it('allows a brand to carry recharge/official URLs', () => {
    const brand: BrandConfig = {
      ...DEFAULT_BRAND_CONFIG,
      id: 'huanxing',
      serviceUrl: 'https://api.huanxing.ai/',
      rechargeUrl: 'https://api.huanxing.ai/wallet',
    };
    expect(brand.rechargeUrl).toContain('wallet');
  });
});
