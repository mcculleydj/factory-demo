import { describe, expect, it } from 'vitest';
import { checkCutoff, lintTicket } from '../../src/ticket-lint.js';

describe('ticket lint', () => {
  it('accepts a plain description', () => {
    expect(lintTicket('slugify("  Hello World ") returns "-hello-world-" but should return "hello-world".')).toEqual([]);
  });
  it('rejects URLs, issue refs and commit SHAs', () => {
    expect(lintTicket('see https://github.com/a/b/issues/3').map((v) => v.rule)).toContain('url');
    expect(lintTicket('fixes #123').map((v) => v.rule)).toEqual(['issue-ref']);
    expect(lintTicket('same as honojs/hono#4321').some((v) => v.rule === 'issue-ref')).toBe(true);
    expect(lintTicket('regressed in 3f2a9c1d').map((v) => v.rule)).toEqual(['commit-sha']);
  });
  it('does not flag ordinary words or plain numbers as SHAs', () => {
    expect(lintTicket('defaced a decade of deadbeef-free code 1234567')).toEqual([]);
  });
  it('reports line numbers', () => {
    expect(lintTicket('ok\nbad #7')[0]?.line).toBe(2);
  });
});

describe('cutoff', () => {
  const agents = [
    { id: 'a', model: 'm1', trainingCutoff: '2025-06-01' },
    { id: 'b', model: 'm2', trainingCutoff: '2026-02-01' },
  ];
  it('rejects a task merged on or before any cutoff', () => {
    expect(checkCutoff({ id: 't', fixMergedAt: '2026-01-01' }, agents)).toHaveLength(1);
    expect(checkCutoff({ id: 't', fixMergedAt: '2026-02-01' }, agents)).toHaveLength(1);
  });
  it('accepts a task merged after all cutoffs', () => {
    expect(checkCutoff({ id: 't', fixMergedAt: '2026-03-01' }, agents)).toEqual([]);
  });
});
