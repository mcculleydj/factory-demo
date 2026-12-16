import { describe, expect, it } from 'vitest';
import { matchesAny } from '../../src/glob.js';

describe('glob', () => {
  it('matches basenames at any depth when there is no slash', () => {
    expect(matchesAny('a/b/c.test.js', ['*.test.js'])).toBe(true);
    expect(matchesAny('c.js', ['*.test.js'])).toBe(false);
  });
  it('handles ** and directory globs', () => {
    expect(matchesAny('test/x/y.js', ['test/**'])).toBe(true);
    expect(matchesAny('src/test/y.js', ['test/**'])).toBe(false);
    expect(matchesAny('config/a/b', ['config/'])).toBe(true);
  });
  it('handles braces', () => {
    expect(matchesAny('a.ts', ['*.{ts,js}'])).toBe(true);
    expect(matchesAny('a.md', ['*.{ts,js}'])).toBe(false);
  });
  it('treats regex metacharacters literally', () => {
    expect(matchesAny('axjs', ['a.js'])).toBe(false);
    expect(matchesAny('a.js', ['a.js'])).toBe(true);
  });
});
