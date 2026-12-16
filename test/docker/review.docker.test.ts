import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadTask } from '../../src/config/schema.js';
import { Container } from '../../src/container.js';
import { docker } from '../../src/exec.js';
import { buildTaskImage } from '../../src/image.js';
import { startHostCanary } from '../../src/net.js';
import { validateTask } from '../../src/validate.js';
import { buildFixture, ensureFixtureBase } from '../helpers/fixture.js';
import { scenario, setupWorld, type World } from '../helpers/harness.js';

let w: World;
beforeAll(async () => {
  w = await setupWorld();
});
afterAll(async () => {
  await w?.stub.close();
});

const dial = (net: string, ip: string, port: number) =>
  docker(['run', '--rm', '--pull', 'never', '--network', net, '--entrypoint', 'node', 'node:22-bookworm-slim', '-e',
    `const s=require('net').connect({host:'${ip}',port:${port}});s.setTimeout(3000,()=>{console.log('blocked');process.exit()});s.on('connect',()=>{console.log('REACHABLE');process.exit()});s.on('error',()=>{console.log('blocked');process.exit()})`]);

describe('review: host isolation', () => {
  it('a plain --internal network reaches services on the Docker host, the harness network does not', async () => {
    const canary = await startHostCanary();
    const plain = 'pilot-review-plain';
    const iso = 'pilot-review-iso';
    try {
      await docker(['network', 'create', '--internal', '--label', 'pilot=1', plain]);
      await docker(['network', 'create', '--internal', '-o', 'com.docker.network.bridge.gateway_mode_ipv4=isolated', '--label', 'pilot=1', iso]);
      const ip = async (n: string) => {
        const sub = (await docker(['network', 'inspect', '--format', '{{(index .IPAM.Config 0).Subnet}}', n])).stdout.trim();
        return sub.replace(/\.\d+\/\d+$/, '.1');
      };
      expect((await dial(plain, await ip(plain), canary.port)).stdout.trim()).toBe('REACHABLE');
      expect((await dial(iso, await ip(iso), canary.port)).stdout.trim()).toBe('blocked');
    } finally {
      await canary.stop();
      await docker(['network', 'rm', plain]);
      await docker(['network', 'rm', iso]);
    }
  });
  it('every run proves it in the preflight', async () => {
    const r = await scenario(w, 'fix-correctly');
    const pf = JSON.parse(readFileSync(path.join(r.dir, 'preflight.json'), 'utf8')) as { checks: { name: string; ok: boolean }[] };
    expect(pf.checks.find((c) => c.name === 'docker host services on the bridge address are unreachable')?.ok).toBe(true);
    expect(pf.checks.find((c) => c.name === 'proxy external address is known')).toBeUndefined();
  });
});

describe('review: containers', () => {
  it('refuses a user that resolves to uid 0', async () => {
    await expect(Container.create({ name: 'pilot-review-root', image: w.imageTag, network: 'none', user: 'root', home: '/root' })).rejects.toThrow(/uid 0/);
    await docker(['rm', '-f', 'pilot-review-root']);
  });
  it('does not pull a missing runtime image', async () => {
    await expect(Container.create({ name: 'pilot-review-nopull', image: 'pilot-missing-image:9', network: 'none', user: 'node', home: '/home/node' })).rejects.toThrow();
  });
  it('a docker failure is reported as such, not as a failing command', async () => {
    const c = await Container.create({ name: 'pilot-review-gone', image: w.imageTag, network: 'none', user: 'node', home: '/home/node' });
    await c.start();
    await c.remove();
    await expect(c.execLaunched('exit 1')).rejects.toThrow(/docker could not run/);
  });
  it('a failing command is an ordinary result when it did launch', async () => {
    const c = await Container.create({ name: 'pilot-review-exit', image: w.imageTag, network: 'none', user: 'node', home: '/home/node' });
    try {
      await c.start();
      expect((await c.execLaunched('exit 7')).code).toBe(7);
    } finally {
      await c.remove();
    }
  });
});

describe('review: environment from the image', () => {
  it('a task image that sets FACTORY_API_BASE_URL fails a real run before the agent starts', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pilot-envimg-'));
    writeFileSync(path.join(dir, 'Dockerfile'), `FROM ${w.imageTag}\nENV FACTORY_API_BASE_URL=http://stub.local\n`);
    const tag = 'pilot-review-envimg:1';
    expect((await docker(['build', '-q', '-t', tag, dir])).code).toBe(0);
    const r = await scenario(w, 'fix-correctly', { hooks: { agentImage: tag } });
    expect(r.classification).toMatchObject({ outcome: 'harness_error', reason: 'isolation_preflight' });
    expect(r.classification.reasons.join(' ')).toContain('FACTORY_API_BASE_URL');
    const { existsSync } = await import('node:fs');
    expect(existsSync(path.join(r.dir, 'transcript.jsonl'))).toBe(false);
  });
});

describe('review: workspace and extraction', () => {
  it('a base file that the ignore rules match is not reported as deleted', async () => {
    const r = await scenario(w, 'fix-correctly');
    expect(r.classification.outcome).toBe('pass');
    expect(readFileSync(path.join(r.dir, 'agent.patch'), 'utf8')).not.toContain('vendored');
    expect((r.result.riskSignals as { deletions: number }).deletions).toBe(0);
  });
  it('a repository .dockerignore cannot remove tracked content from the image', async () => {
    const base = await ensureFixtureBase();
    const fx = await buildFixture({ baseImage: base, variant: 'dockerignore' });
    const task = loadTask(fx.taskConfigPath);
    const img = await buildTaskImage(task.config, task.repoPath);
    const run = (cmd: string) => docker(['run', '--rm', '--pull', 'never', '--network', 'none', '--entrypoint', 'sh', img.tag, '-c', cmd]);
    expect((await run('ls test src .dockerignore')).code).toBe(0);
    expect((await run('git rev-list --all --count')).stdout.trim()).toBe('1');
    expect((await run('git rev-parse HEAD^{tree}')).stdout.trim()).toBe(img.baseTree);
  });
});

describe('review: validation', () => {
  it('a test file the fix deletes cannot enter the target lock', async () => {
    const base = await ensureFixtureBase();
    const fx = await buildFixture({ baseImage: base, variant: 'deleted-test' });
    const task = loadTask(fx.taskConfigPath);
    await buildTaskImage(task.config, task.repoPath);
    const v = await validateTask(task, { write: false });
    expect(v.problems).toEqual([]);
    expect(v.lock!.f2p.some((id) => id.startsWith('test/old.test.js'))).toBe(false);
    expect(v.lock!.f2p.some((id) => id.startsWith('test/slug.test.js'))).toBe(true);
  });
});
