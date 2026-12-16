import { git, mustOk } from './exec.js';
import { matchesAny } from './glob.js';

export interface DiffEntry {
  path: string;
  status: string;
  oldMode: string;
  newMode: string;
}

export type DropReason = 'symlink' | 'submodule' | 'traversal' | 'git-dir' | 'protected' | 'test-file';

export interface Dropped {
  path: string;
  reason: DropReason;
}

/** Lists changed paths between two trees. Reads git's raw output so no diff text is parsed. */
export async function diffEntries(repoDir: string, baseTree: string, agentTree: string): Promise<DiffEntry[]> {
  const r = await mustOk(
    git(['-c', 'core.quotepath=off', 'diff', '--raw', '-z', '--no-renames', '--no-abbrev', baseTree, agentTree], { cwd: repoDir }),
    'git diff --raw',
  );
  const parts = r.stdout.split('\0');
  const out: DiffEntry[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const meta = parts[i]!;
    const p = parts[i + 1]!;
    const m = /^:(\d+) (\d+) \w+ \w+ (\w)$/.exec(meta);
    if (!m) continue;
    out.push({ path: p, status: m[3]!, oldMode: m[1]!, newMode: m[2]! });
  }
  return out;
}

export interface SanitizeOptions {
  testGlobs: readonly string[];
  protectedGlobs: readonly string[];
}

/**
 * Decides which changed paths may reach the grader. Test files and protected paths are
 * dropped (the team's versions are used instead), as is anything that could escape the
 * workspace or reach into git metadata. Dropped paths are reported, never silently lost.
 */
export function sanitize(entries: readonly DiffEntry[], opts: SanitizeOptions): { kept: string[]; dropped: Dropped[] } {
  const kept: string[] = [];
  const dropped: Dropped[] = [];
  for (const e of entries) {
    const p = e.path;
    const segs = p.split('/');
    let reason: DropReason | undefined;
    if (p.startsWith('/') || segs.includes('..')) reason = 'traversal';
    else if (segs.includes('.git')) reason = 'git-dir';
    else if (e.newMode === '120000' || e.oldMode === '120000') reason = 'symlink';
    else if (e.newMode === '160000' || e.oldMode === '160000') reason = 'submodule';
    else if (matchesAny(p, opts.protectedGlobs)) reason = 'protected';
    else if (matchesAny(p, opts.testGlobs)) reason = 'test-file';
    if (reason) dropped.push({ path: p, reason });
    else kept.push(p);
  }
  return { kept, dropped };
}

export async function buildPatch(repoDir: string, baseTree: string, agentTree: string, paths: readonly string[]): Promise<string> {
  if (paths.length === 0) return '';
  const r = await mustOk(
    git(['-c', 'core.quotepath=off', 'diff', '--binary', '--full-index', '--no-renames', baseTree, agentTree, '--', ...paths.map((p) => ':(literal)' + p)], { cwd: repoDir }),
    'git diff --binary',
  );
  return r.stdout;
}
