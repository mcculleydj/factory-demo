import { describe, expect, it } from 'vitest';
import { checkEnvPolicy } from '../../src/env-policy.js';

describe('environment policy', () => {
  it('a real run fails closed on FACTORY_API_BASE_URL in the host environment', () => {
    const p = checkEnvPolicy({ mode: 'real', specEnv: {}, secretEnv: ['FACTORY_API_KEY'], hostEnv: { FACTORY_API_BASE_URL: 'http://stub' } });
    expect(p).toHaveLength(1);
    expect(p[0]).toMatch(/FACTORY_API_BASE_URL.*host environment/);
  });
  it('catches any FACTORY_API_BASE_URL* variant, in any case, in the agent env or credential names', () => {
    expect(checkEnvPolicy({ mode: 'real', specEnv: {}, secretEnv: [], hostEnv: { FACTORY_API_BASE_URL_STAGING: 'x' } })).toHaveLength(1);
    expect(checkEnvPolicy({ mode: 'real', specEnv: { factory_api_base_url: 'x' }, secretEnv: [], hostEnv: {} })).toHaveLength(1);
    expect(checkEnvPolicy({ mode: 'real', specEnv: {}, secretEnv: ['FACTORY_API_BASE_URL'], hostEnv: {} })).toHaveLength(1);
  });
  it('allows a clean real run', () => {
    expect(checkEnvPolicy({ mode: 'real', specEnv: { A: '1' }, secretEnv: ['FACTORY_API_KEY'], hostEnv: { PATH: '/bin', ANTHROPIC_BASE_URL: 'x' } })).toEqual([]);
  });
  it('smoke runs may use it', () => {
    expect(checkEnvPolicy({ mode: 'smoke', specEnv: { FACTORY_API_BASE_URL: 'http://stub' }, secretEnv: [], hostEnv: { FACTORY_API_BASE_URL: 'x' } })).toEqual([]);
  });
  it('rejects a name used both as credential and plain env', () => {
    expect(checkEnvPolicy({ mode: 'real', specEnv: { K: 'v' }, secretEnv: ['K'], hostEnv: {} })).toHaveLength(1);
  });
});
