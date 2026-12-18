import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const script = path.resolve(__dirname, '../../.factory/hooks/guard-git.mjs');

function run(command: string): number | null {
  const input = JSON.stringify({ tool_name: 'Execute', tool_input: { command } });
  return spawnSync(process.execPath, [script], { input }).status;
}

describe('guard-git hook', () => {
  it.each([
    'git add -f results/x',
    'git add --force src/foo.ts',
    'git add .env',
    'git add ./.env.local',
    'git add results',
    'git add src/foo.ts results/run1/out.json',
    'git -C . add results/a',
    'cd x && git add .env',
  ])('blocks %s', (cmd) => expect(run(cmd)).toBe(2));

  it.each([
    'git status',
    'git add src/foo.ts',
    'git add -A',
    'git add .',
    'git add .env.example',
    'git commit -m "update results handling"',
    'git commit -am "x"',
    'npm test',
    'ls results',
  ])('allows %s', (cmd) => expect(run(cmd)).toBe(0));

  it('allows malformed input', () => {
    expect(spawnSync(process.execPath, [script], { input: 'not json' }).status).toBe(0);
  });
});
