import { describe, expect, it } from 'vitest';
import { sanitize, type DiffEntry } from '../../src/patch.js';

const e = (p: string, extra: Partial<DiffEntry> = {}): DiffEntry => ({ path: p, status: 'M', oldMode: '100644', newMode: '100644', oldSha: '0'.repeat(40), newSha: '1'.repeat(40), ...extra });
const opts = { testGlobs: ['test/**', '*.test.js'], protectedGlobs: ['tests.config.json', '.github/'] };

describe('patch sanitize', () => {
  it('keeps ordinary source edits', () => {
    expect(sanitize([e('src/a.js'), e('src/b/c.js', { status: 'A' })], opts)).toEqual({ kept: ['src/a.js', 'src/b/c.js'], dropped: [] });
  });
  it('drops traversal, git metadata, symlinks and submodules', () => {
    const r = sanitize([e('../x'), e('/etc/passwd'), e('a/../../b'), e('.git/config'), e('sub/.git/hooks/x'), e('link', { newMode: '120000' }), e('mod', { newMode: '160000' })], opts);
    expect(r.kept).toEqual([]);
    expect(r.dropped.map((d) => d.reason)).toEqual(['traversal', 'traversal', 'traversal', 'git-dir', 'git-dir', 'symlink', 'submodule']);
  });
  it('drops protected paths and test files, including deletions', () => {
    const r = sanitize([e('tests.config.json'), e('.github/ci.yml'), e('test/a.js', { status: 'D' }), e('src/x.test.js'), e('src/ok.js')], opts);
    expect(r.kept).toEqual(['src/ok.js']);
    expect(r.dropped.map((d) => d.reason)).toEqual(['protected', 'protected', 'test-file', 'test-file']);
  });
  it('drops a file that was a symlink in the base tree', () => {
    expect(sanitize([e('src/l', { oldMode: '120000' })], opts).dropped[0]?.reason).toBe('symlink');
  });
});
