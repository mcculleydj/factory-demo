import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir)) {
    const p = path.join(dir, e);
    if (statSync(p).isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

describe('guard: default tests never run a real agent CLI', () => {
  it('no source or default test spawns droid or claude', () => {
    const root = path.resolve(__dirname, '../..');
    const files = [...walk(path.join(root, 'src')), ...walk(path.join(root, 'test'))].filter((f) => /\.(ts|mjs)$/.test(f) && !f.endsWith('no-real-agents.test.ts') && !/\.real-cli\.test\.ts$/.test(f));
    const spawn = /(?:run|spawn|execFile|exec|docker)\(\s*\[?\s*['"](?:droid|claude)['"]/;
    const offenders = files.filter((f) => spawn.test(readFileSync(f, 'utf8')));
    expect(offenders).toEqual([]);
  });
  it('real-CLI tests are excluded from the default run', () => {
    expect(readFileSync(path.resolve(__dirname, '../../vitest.config.ts'), 'utf8')).toContain('*.real-cli.test.ts');
  });
});
