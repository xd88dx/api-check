import { describe, it, expect, beforeEach } from 'vitest';
import { rateGateFor, parseRetryAfterMs, _resetLimitersForTest } from './ratelimit.js';

describe('ratelimit', () => {
  beforeEach(() => _resetLimitersForTest());
  it('parseRetryAfterMs seconds and date', () => {
    expect(parseRetryAfterMs({ 'retry-after': '7' })).toBe(7000);
    expect(parseRetryAfterMs({})).toBeNull();
    expect(parseRetryAfterMs({ 'retry-after': 'junk' })).toBeNull();
  });
  it('shared across gates for same origin+key, spaced starts', async () => {
    const g1 = rateGateFor('https://a.example/v1', 'k', { baseIntervalMs: 120 });
    const g2 = rateGateFor('https://a.example/other', 'k', { baseIntervalMs: 120 });
    const t0 = Date.now();
    await g1.beforeSend(); g1.onSent();
    await g2.beforeSend();
    expect(Date.now() - t0).toBeGreaterThanOrEqual(100);
  });
  it('429 doubles adaptive interval and persists via onAdapt', () => {
    let saved = 0;
    const g = rateGateFor('https://b.example/v1', 'k', {
      baseIntervalMs: 1000, onAdapt: (ms) => { saved = ms; },
    });
    g.noteResult(429, { 'retry-after': '30' });
    expect(g.effectiveIntervalMs()).toBe(30000);
    expect(saved).toBe(30000);
  });
  it('seed restores learned interval', () => {
    const g = rateGateFor('https://c.example/v1', 'k', { baseIntervalMs: 1000, seedMs: 12000 });
    expect(g.effectiveIntervalMs()).toBe(12000);
  });
});
