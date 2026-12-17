import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { main, type CliDeps } from '../../src/cli.js';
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

  it('smoke and run fail clearly while no real adapter is wired', async () => {
    const dir = tmp();
    writeFileSync(path.join(dir, 'suite.json'), JSON.stringify({ agents: [{ id: 'd', adapter: 'droid', model: 'm', trainingCutoff: '2025-01-01' }], tasks: ['t.json'] }));
    const h = harness(dir, { adapterFor: () => { throw new Error('adapter not wired'); } });
    expect(await main(['smoke', 'd', '--suite', 'suite.json'], h.deps)).toBe(2);
    expect(h.err()).toContain('not wired');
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
