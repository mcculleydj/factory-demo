import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { cliVersionInImage, defaultDeps, main } from '../../src/cli.js';
import { loadSuite, loadTask } from '../../src/config/schema.js';
import { buildTaskImage } from '../../src/image.js';
import { smokeConfigHash, smokeKey, SmokeCache } from '../../src/smoke-cache.js';
import { validateTask } from '../../src/validate.js';
import { buildFixture } from '../helpers/fixture.js';

/**
 * Runs `pilot smoke` with the REAL droid and claude CLIs in a container against the scripted stub, with dummy credentials.
 * Nothing here can spend credits: the only reachable model endpoint is the local stub.
 * Needs images with the CLIs installed (spike/Dockerfile.droid, spike/Dockerfile.claude).
 * PILOT_SMOKE_EFFORT sets the agent's effort, which exercises the CLI's own effort flag.
 */
const IMAGES = { droid: process.env.PILOT_DROID_IMAGE ?? 'pilot-s0-droid:latest', claude: process.env.PILOT_CLAUDE_IMAGE ?? 'pilot-s0-claude:latest' };

describe.each(['claude', 'droid'] as const)('real %s CLI against the stub', (adapter) => {
  it(
    'pilot smoke passes and records the pass',
    async () => {
      const fx = await buildFixture({ baseImage: IMAGES[adapter], variant: 'default' });
      const task = loadTask(fx.taskConfigPath);
      const img = await buildTaskImage(task.config, task.repoPath);
      const v = await validateTask(task);
      if (!v.eligible || !v.lock) throw new Error('fixture task is not eligible: ' + v.problems.join('; '));

      const dir = mkdtempSync(path.join(tmpdir(), 'pilot-smoke-cli-'));
      const agent = { id: adapter + '-a', adapter, model: adapter === 'claude' ? 'claude-sonnet-4-5' : 'custom:stub', ...(process.env.PILOT_SMOKE_EFFORT ? { effort: process.env.PILOT_SMOKE_EFFORT } : {}), trainingCutoff: '2025-01-01' };
      const suitePath = path.join(dir, 'suite.json');
      writeFileSync(suitePath, JSON.stringify({ agents: [agent], tasks: [fx.taskConfigPath] }));

      const out: string[] = [];
      const err: string[] = [];
      // A host environment with no credentials at all: the smoke path must supply its own dummies.
      const deps = { ...defaultDeps(), out: (s: string) => out.push(s), err: (s: string) => err.push(s), env: {}, cwd: dir };
      const code = await main(['smoke', agent.id, '--suite', suitePath, '--out', path.join(dir, 'results')], deps);
      console.log(out.join('') + err.join(''));
      expect(out.join('')).not.toContain('FAIL');
      expect(code).toBe(0);

      const { suite } = loadSuite(suitePath);
      const version = await cliVersionInImage(suite.agents[0]!, img.tag);
      const key = smokeKey(adapter, version, smokeConfigHash(suite.agents[0]!, suite.capabilities, suite.projectContextFiles));
      expect(SmokeCache.load(path.join(dir, 'results')).isFresh(key)).toBe(true);
    },
    600_000,
  );
});
