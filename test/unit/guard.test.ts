import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

describe('runtime guard', () => {
  it.each(['droid', 'claude'])('%s on PATH resolves to the recording stub, which fails when invoked', (name) => {
    const log = process.env.PILOT_GUARD_LOG!;
    expect(execFileSync('which', [name], { encoding: 'utf8' }).trim()).toBe(path.join(process.env.PILOT_GUARD_BIN!, name));
    const r = spawnSync(name, ['exec', 'hello']);
    expect(r.status).toBe(127);
    expect(readFileSync(log, 'utf8')).toContain(`${name} exec hello`);
    // The per-test hook would fail this test for the call above; clear it so the test can assert the stub works.
    writeFileSync(log, '');
  });
});
