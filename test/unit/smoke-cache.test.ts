import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DAY_MS, SMOKE_CACHE_FILE, SmokeCache, smokeConfigHash, smokeKey } from '../../src/smoke-cache.js';

const caps = { read: true, edit: true, shell: true, web: false, mcp: false, subagents: false } as const;
const agent = { adapter: 'droid' as const, model: 'm', effort: 'high', args: [] as string[] };
const tmp = () => mkdtempSync(path.join(tmpdir(), 'pilot-smoke-'));

describe('smoke cache', () => {
  it('is keyed by CLI version and config hash', () => {
    const h = smokeConfigHash(agent, caps, 'off');
    const k = smokeKey('droid', '1.35.0', h);
    expect(smokeKey('droid', '1.36.0', h)).not.toBe(k);
    expect(smokeKey('droid', '1.35.0', smokeConfigHash({ ...agent, model: 'other' }, caps, 'off'))).not.toBe(k);
    expect(smokeKey('droid', '1.35.0', smokeConfigHash(agent, caps, 'on'))).not.toBe(k);
    expect(smokeKey('droid', '1.35.0', smokeConfigHash(agent, { ...caps, shell: false }, 'off'))).not.toBe(k);
    expect(smokeKey('droid', '1.35.0', smokeConfigHash({ ...agent, args: ['--x'] }, caps, 'off'))).not.toBe(k);
    expect(smokeKey('claude', '1.35.0', h)).not.toBe(k);
    expect(smokeKey('droid', '1.35.0', smokeConfigHash({ ...agent }, caps, 'off'))).toBe(k);
  });

  it('counts only a recorded pass, and survives a reload', () => {
    const root = tmp();
    const c = SmokeCache.load(root);
    expect(c.isFresh('k')).toBe(false);
    c.record('k', { passed: false, adapter: 'droid', cliVersion: '1' });
    expect(c.isFresh('k')).toBe(false);
    c.record('k', { passed: true, adapter: 'droid', cliVersion: '1' });
    expect(SmokeCache.load(root).isFresh('k')).toBe(true);
    expect(SmokeCache.load(root).isFresh('other')).toBe(false);
  });

  it('stops counting a pass after the max age, using an injected clock', () => {
    const root = tmp();
    let now = Date.parse('2026-01-01T00:00:00Z');
    const opts = { maxAgeMs: 7 * DAY_MS, now: () => now };
    SmokeCache.load(root, opts).record('k', { passed: true, adapter: 'droid', cliVersion: '1' });
    now += 7 * DAY_MS;
    expect(SmokeCache.load(root, opts).isFresh('k')).toBe(true);
    now += 1;
    expect(SmokeCache.load(root, opts).isFresh('k')).toBe(false);
    // Re-running smoke renews it.
    SmokeCache.load(root, opts).record('k', { passed: true, adapter: 'droid', cliVersion: '1' });
    expect(SmokeCache.load(root, opts).isFresh('k')).toBe(true);
  });

  it('defaults to 7 days and does not trust a future or unreadable timestamp', () => {
    const root = tmp();
    const now = Date.parse('2026-01-10T00:00:00Z');
    const c = (at: string) => {
      SmokeCache.load(root).record('k', { passed: true, adapter: 'droid', cliVersion: '1', at });
      return SmokeCache.load(root, { now: () => now }).isFresh('k');
    };
    expect(c('2026-01-04T00:00:00Z')).toBe(true);
    expect(c('2026-01-02T00:00:00Z')).toBe(false);
    expect(c('2026-02-01T00:00:00Z')).toBe(false);
    expect(c('garbage')).toBe(false);
  });

  it('treats a damaged cache as empty', () => {
    const root = tmp();
    writeFileSync(path.join(root, SMOKE_CACHE_FILE), '{broken');
    expect(SmokeCache.load(root).isFresh('k')).toBe(false);
    SmokeCache.load(root).record('k', { passed: true, adapter: 'a', cliVersion: '1' });
    expect(JSON.parse(readFileSync(path.join(root, SMOKE_CACHE_FILE), 'utf8')).entries.k.passed).toBe(true);
  });
});
