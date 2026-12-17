import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

/**
 * Puts stub `droid` and `claude` first on PATH for every test worker. A stub records the call and exits 127,
 * and the per-test hook in guard-setup.ts fails the test that made it.
 */
export default function setup(): () => void {
  const dir = mkdtempSync(path.join(tmpdir(), 'pilot-guard-'));
  const bin = path.join(dir, 'bin');
  mkdirSync(bin);
  const log = path.join(dir, 'calls.log');
  writeFileSync(log, '');
  for (const name of ['droid', 'claude']) {
    const p = path.join(bin, name);
    writeFileSync(p, `#!/bin/sh\necho "${name} $*" >> '${log}'\necho "pilot guard: real ${name} must not run in default tests" >&2\nexit 127\n`);
    chmodSync(p, 0o755);
  }
  process.env.PILOT_GUARD_LOG = log;
  process.env.PILOT_GUARD_BIN = bin;
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH ?? ''}`;
  return () => rmSync(dir, { recursive: true, force: true });
}
