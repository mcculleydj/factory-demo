import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { adapterForAgent, main, type CliDeps } from '../../src/cli.js';
import { writeAttempt } from '../helpers/results.js';

function harness(cwd: string, over: Partial<CliDeps> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const deps: CliDeps = {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    env: {},
    cwd,
    adapterFor: () => {
      throw new Error('unexpected adapter');
    },
    cliVersionFor: async () => '0',
    runner: async () => {
      throw new Error('unexpected run');
    },
    smoke: async () => {
      throw new Error('unexpected smoke');
    },
    ...over,
  };
  return { deps, out: () => out.join(''), err: () => err.join('') };
}
const tmp = () => mkdtempSync(path.join(tmpdir(), 'pilot-cli-'));

describe('cli', () => {
  it('prints usage for no command and fails for an unknown one', async () => {
    const h = harness(tmp());
    expect(await main([], h.deps)).toBe(0);
    expect(h.err()).toContain('usage: pilot');
    const h2 = harness(tmp());
    expect(await main(['bogus'], h2.deps)).toBe(2);
  });

  it('lists every command from the spec', async () => {
    const h = harness(tmp());
    await main([], h.deps);
    for (const c of ['validate', 'smoke', 'run', 'report', 'show', 'build-image', 'canary']) expect(h.err()).toContain(c);
  });

  it('canary is refused before Stage 3', async () => {
    const h = harness(tmp());
    expect(await main(['canary'], h.deps)).toBe(2);
    expect(h.err()).toContain('Stage 3');
  });

  describe('smoke command', () => {
    const setup = () => {
      const dir = tmp();
      writeFileSync(path.join(dir, 'ticket.md'), 'Fix it.\n');
      writeFileSync(path.join(dir, 't.json'), JSON.stringify({ id: 't', repo: '.', baseCommit: 'aaaaaaa', fixCommit: 'bbbbbbb', fixMergedAt: '2026-01-01', ticket: 'ticket.md', image: { base: 'node:22' }, tests: { baseFiles: ['t/*.js'], targetFiles: ['t/*.js'], command: 'node {file}', format: 'exit-code' } }));
      writeFileSync(path.join(dir, 'suite.json'), JSON.stringify({ agents: [{ id: 'd', adapter: 'droid', model: 'm', trainingCutoff: '2025-01-01' }], tasks: ['t.json'] }));
      return dir;
    };
    it('needs --suite and a known agent id', async () => {
      const dir = setup();
      const h = harness(dir);
      expect(await main(['smoke', 'd'], h.deps)).toBe(1);
      expect(h.err()).toContain('--suite');
      const h2 = harness(dir);
      expect(await main(['smoke', 'nope', '--suite', 'suite.json'], h2.deps)).toBe(1);
      expect(h2.err()).toContain("no agent 'nope'");
    });
    it('asks for validation before it will run against a task without a lock', async () => {
      const h = harness(setup());
      expect(await main(['smoke', 'd', '--suite', 'suite.json'], h.deps)).toBe(1);
      expect(h.err()).toContain('pilot validate');
    });
  });

  describe('run --agent', () => {
    const setup = () => {
      const dir = tmp();
      writeFileSync(path.join(dir, 'ticket.md'), 'Fix it.\n');
      writeFileSync(path.join(dir, 't.json'), JSON.stringify({ id: 't', repo: '.', baseCommit: 'aaaaaaa', fixCommit: 'bbbbbbb', fixMergedAt: '2026-01-01', ticket: 'ticket.md', image: { base: 'node:22' }, tests: { baseFiles: ['t/*.js'], targetFiles: ['t/*.js'], command: 'node {file}', format: 'exit-code' } }));
      writeFileSync(path.join(dir, 'suite.json'), JSON.stringify({ agents: [{ id: 'd', adapter: 'droid', model: 'm', trainingCutoff: '2025-01-01' }, { id: 'c', adapter: 'claude', model: 'm', trainingCutoff: '2025-01-01' }], tasks: ['t.json'] }));
      return dir;
    };
    it('rejects an unknown agent id and names the ones the suite has', async () => {
      const h = harness(setup());
      expect(await main(['run', 'suite.json', '--agent', 'nope'], h.deps)).toBe(1);
      expect(h.err()).toContain("no agent 'nope'");
      expect(h.err()).toContain('d, c');
    });
    it('needs a value', async () => {
      expect(await main(['run', 'suite.json', '--agent'], harness(setup()).deps)).toBe(1);
    });
    it('is listed in the usage text', async () => {
      const h = harness(tmp());
      await main([], h.deps);
      expect(h.err()).toContain('--agent ID');
    });
  });

  it('refuses a test-double adapter from the command line', () => {
    expect(() => adapterForAgent({ id: 'f', adapter: 'fake', model: 'm', trainingCutoff: '2025-01-01', args: [] })).toThrow(/test double/);
    expect(adapterForAgent({ id: 'd', adapter: 'droid', model: 'm', trainingCutoff: '2025-01-01', args: [] }).id).toBe('droid');
    expect(adapterForAgent({ id: 'c', adapter: 'claude', model: 'm', trainingCutoff: '2025-01-01', args: [] }).id).toBe('claude');
  });

  it('rejects unknown options and missing arguments', async () => {
    expect(await main(['run', '--nope', '1'], harness(tmp()).deps)).toBe(1);
    expect(await main(['run'], harness(tmp()).deps)).toBe(1);
    expect(await main(['run', 's.json', '--repeats'], harness(tmp()).deps)).toBe(1);
  });

  it('report rebuilds summary.md and show last drills into the newest run', async () => {
    const root = tmp();
    const suiteDir = path.join(root, 'results', 'run1');
    writeAttempt(suiteDir, 't1', 'a1', 1, { outcome: 'pass' }, { 'ticket.md': 'hello ticket' });
    const h = harness(root);
    expect(await main(['report', 'results/run1'], h.deps)).toBe(0);
    expect(h.out()).toContain('Verdict');
    const h2 = harness(root);
    expect(await main(['show', 'last'], h2.deps)).toBe(0);
    expect(h2.out()).toContain('hello ticket');
    const h3 = harness(root);
    expect(await main(['show', 'last', '--out', 'empty'], h3.deps)).toBe(1);
    mkdirSync(path.join(root, 'empty'));
  });
});
