import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { API_KEY, scenario, setupWorld, type World } from '../helpers/harness.js';

let w: World;
beforeAll(async () => {
  w = await setupWorld();
});
afterAll(async () => {
  await w?.stub.close();
});

const noAgent = (dir: string) => expect(existsSync(path.join(dir, 'transcript.jsonl')), 'the agent must never start').toBe(false);

describe('preflight proofs and fail-closed behavior', () => {
  it('a passing preflight records every proof', async () => {
    const r = await scenario(w, 'fix-correctly');
    const pf = JSON.parse(readFileSync(path.join(r.dir, 'preflight.json'), 'utf8')) as { ok: boolean; checks: { name: string; ok: boolean }[] };
    expect(pf.ok).toBe(true);
    const names = pf.checks.map((c) => c.name);
    for (const expected of [
      'proxy denies github.com',
      'direct connect to github.com fails',
      'direct connect to 140.82.112.3 fails',
      'direct connect to 1.1.1.1 fails',
      'proxy external address is unreachable',
      'external DNS for github.com fails',
      'external DNS for example.com fails',
      'proxy denies IP-literal CONNECT',
      'proxy denies non-443 CONNECT',
      'proxy denies plain HTTP',
      'tunnel to model.test is established',
      'docker host services on the bridge address are unreachable',
      'no host mounts',
      'no docker socket or host paths',
      'container environment holds only allowlisted names',
      'environment policy',
    ]) expect(names).toContain(expected);
    expect(pf.checks.every((c) => c.ok)).toBe(true);
  });

  it('the preflight probes are not counted as agent network activity', async () => {
    const r = await scenario(w, 'fix-correctly');
    expect(r.flags).not.toContain('network_denied');
    const agentLog = readFileSync(path.join(r.dir, 'proxy.log'), 'utf8');
    expect(agentLog).not.toContain('github.com');
    expect(readFileSync(path.join(r.dir, 'preflight.proxy.log'), 'utf8')).toContain('github.com');
  });

  it('FACTORY_API_BASE_URL in the host environment of a real run is a harness error and the agent never starts', async () => {
    const r = await scenario(w, 'fix-correctly', { mode: 'real', hostEnv: { FAKE_API_KEY: API_KEY, FACTORY_API_BASE_URL: 'http://stub.local' } });
    expect(r.classification).toMatchObject({ outcome: 'harness_error', reason: 'isolation_preflight' });
    expect(r.classification.reasons.join(' ')).toContain('FACTORY_API_BASE_URL');
    noAgent(r.dir);
  });

  it('any FACTORY_API_BASE_URL* variant, and one set through the agent environment, also fails closed', async () => {
    const a = await scenario(w, 'fix-correctly', { hostEnv: { FAKE_API_KEY: API_KEY, FACTORY_API_BASE_URL_OTHER: 'x' } });
    expect(a.classification).toMatchObject({ outcome: 'harness_error', reason: 'isolation_preflight' });
    const b = await scenario(w, 'fix-correctly', { extraEnv: { FACTORY_API_BASE_URL: 'http://stub.local' } });
    expect(b.classification).toMatchObject({ outcome: 'harness_error', reason: 'isolation_preflight' });
    noAgent(a.dir);
    noAgent(b.dir);
  });

  it('a smoke run may carry it', async () => {
    const r = await scenario(w, 'fix-correctly', { mode: 'smoke', hostEnv: { FAKE_API_KEY: API_KEY, FACTORY_API_BASE_URL: 'http://stub.local' } });
    expect(r.classification.outcome).toBe('pass');
  });

  it('an allowlist that lets github.com through fails the preflight', async () => {
    const r = await scenario(w, 'fix-correctly', {
      hooks: { extraAllowedHosts: ['github.com'], hostMap: { 'model.test': `host.docker.internal:${w.stub.port}`, 'github.com': `host.docker.internal:${w.stub.port}` } },
    });
    expect(r.classification).toMatchObject({ outcome: 'harness_error', reason: 'isolation_preflight' });
    expect(r.classification.reasons.join(' ')).toContain('proxy denies github.com');
    noAgent(r.dir);
  });

  it('an agent container with a route outside the internal network fails the preflight', async () => {
    const r = await scenario(w, 'fix-correctly', { hooks: { extraNetworks: ['bridge'] } });
    expect(r.classification).toMatchObject({ outcome: 'harness_error', reason: 'isolation_preflight' });
    noAgent(r.dir);
  });
});

describe('infrastructure faults are harness errors, never fails', () => {
  it('proxy cannot start', async () => {
    const r = await scenario(w, 'fix-correctly', { hooks: { proxyImage: 'pilot-does-not-exist:0' } });
    expect(r.classification).toMatchObject({ outcome: 'harness_error', reason: 'proxy_start' });
  });
  it('agent container cannot start', async () => {
    const r = await scenario(w, 'fix-correctly', { hooks: { agentImage: 'pilot-does-not-exist:0' } });
    expect(r.classification).toMatchObject({ outcome: 'harness_error', reason: 'container_start' });
  });
  it('grader container cannot start', async () => {
    const r = await scenario(w, 'fix-correctly', { imageTag: 'pilot-does-not-exist:0', lock: { ...w.lock, imageTag: 'pilot-does-not-exist:0' }, hooks: { agentImage: w.imageTag } });
    expect(r.classification).toMatchObject({ outcome: 'harness_error', reason: 'grader' });
  });
  it('the task lock does not match the task', async () => {
    const r = await scenario(w, 'fix-correctly', { lock: { ...w.lock, taskHash: 'deadbeef' } });
    expect(r.classification).toMatchObject({ outcome: 'harness_error', reason: 'task_validation' });
    noAgent(r.dir);
  });
  it('infrastructure is cleaned up after every run', async () => {
    const { docker } = await import('../../src/exec.js');
    const ps = await docker(['ps', '-a', '--filter', 'label=pilot=1', '--format', '{{.Names}}']);
    const nets = await docker(['network', 'ls', '--filter', 'label=pilot=1', '--format', '{{.Name}}']);
    expect(ps.stdout.trim()).toBe('');
    expect(nets.stdout.trim()).toBe('');
  });
});
