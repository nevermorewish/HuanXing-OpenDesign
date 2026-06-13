import { describe, expect, it } from 'vitest';

import { ensureSkPrefix, normalizeBaseUrl } from '../src/account-session.js';

describe('account-session helpers', () => {
  it('normalizes base URLs by stripping trailing slashes and whitespace', () => {
    expect(normalizeBaseUrl('https://api.example.com/')).toBe('https://api.example.com');
    expect(normalizeBaseUrl('  https://api.example.com///  ')).toBe('https://api.example.com');
    expect(normalizeBaseUrl('https://api.example.com')).toBe('https://api.example.com');
    expect(normalizeBaseUrl('')).toBe('');
  });

  it('ensures the conventional sk- prefix without double-prefixing', () => {
    expect(ensureSkPrefix('abcdef')).toBe('sk-abcdef');
    expect(ensureSkPrefix('sk-abcdef')).toBe('sk-abcdef');
    expect(ensureSkPrefix('  abcdef  ')).toBe('sk-abcdef');
    expect(ensureSkPrefix('  sk-abcdef  ')).toBe('sk-abcdef');
  });
});
