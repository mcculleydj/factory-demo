import { readFileSync, writeFileSync } from 'node:fs';
import { afterEach } from 'vitest';

afterEach(() => {
  const log = process.env.PILOT_GUARD_LOG;
  if (!log) throw new Error('guard not installed: PILOT_GUARD_LOG is unset');
  const calls = readFileSync(log, 'utf8').trim();
  if (calls) {
    writeFileSync(log, '');
    throw new Error(`a default test invoked a real agent CLI:\n${calls}`);
  }
});
