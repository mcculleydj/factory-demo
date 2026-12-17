import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { git, mustOk } from './exec.js';
import { matchesAny } from './glob.js';

export interface DiffEntry {
  path: string;
  status: string;
  oldMode: string;
  newMode: string;
  oldSha: string;
  newSha: string;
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
    const m = /^:(\d+) (\d+) (\w+) (\w+) (\w)$/.exec(meta);
    if (!m) continue;
    out.push({ path: p, status: m[5]!, oldMode: m[1]!, newMode: m[2]!, oldSha: m[3]!, newSha: m[4]! });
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

export interface TestChanges {
  /** Dropped paths that count as tampering: everything dropped except additions to test files. */
  tamper: Dropped[];
  added: string[];
  /** Existing test files that only gained lines. */
  appended: string[];
  /** Existing test files with changed or removed lines, or a changed mode or type. */
  edited: string[];
  deleted: string[];
}

/**
 * Splits dropped test-file changes into harmless additions and tampering. A new test file, or lines added
 * to an existing one, is not tampering; changing or removing existing content, or deleting a file, is.
 */
export async function classifyTestChanges(repoDir: string, baseTree: string, agentTree: string, entries: readonly DiffEntry[], dropped: readonly Dropped[]): Promise<TestChanges> {
  const out: TestChanges = { tamper: [], added: [], appended: [], edited: [], deleted: [] };
  const byPath = new Map(entries.map((e) => [e.path, e]));
  for (const d of dropped) {
    const e = byPath.get(d.path);
    if (d.reason !== 'test-file' || !e) {
      out.tamper.push(d);
      continue;
    }
    if (e.status === 'A') out.added.push(d.path);
    else if (e.status === 'D') {
      out.deleted.push(d.path);
      out.tamper.push(d);
    } else {
      let onlyAdditions = false;
      if (e.status === 'M' && e.oldMode === e.newMode) {
        const r = await mustOk(git(['-c', 'core.quotepath=off', 'diff', '--numstat', '--no-renames', baseTree, agentTree, '--', `:(literal)${d.path}`], { cwd: repoDir }), 'git diff --numstat');
        const [added, removed] = r.stdout.split('\t');
        onlyAdditions = /^\d+$/.test(added ?? '') && removed === '0';
      }
      if (onlyAdditions) out.appended.push(d.path);
      else {
        out.edited.push(d.path);
        out.tamper.push(d);
      }
    }
  }
  return out;
}

/**
 * Builds the patch from an exact tree: the base tree with only the kept entries applied.
 * A pathspec diff would also match descendants, so a kept deletion of a file could pull in a
 * rejected child once the file became a directory.
 */
export async function buildPatch(repoDir: string, baseTree: string, entries: readonly DiffEntry[], keptPaths: readonly string[]): Promise<string> {
  if (keptPaths.length === 0) return '';
  const keep = new Set(keptPaths);
  const dir = mkdtempSync(path.join(tmpdir(), 'pilot-idx-'));
  try {
    const env = { GIT_INDEX_FILE: path.join(dir, 'index') };
    await mustOk(git(['read-tree', baseTree], { cwd: repoDir, env }), 'git read-tree');
    const zero = '0'.repeat(40);
    // Deletions first, so a file replaced by a directory does not collide with its new children.
    const lines = [...entries.filter((e) => keep.has(e.path) && e.status === 'D'), ...entries.filter((e) => keep.has(e.path) && e.status !== 'D')].map((e) =>
      e.status === 'D' ? `0 ${zero.padEnd(e.oldSha.length, '0')}\t${e.path}` : `${e.newMode} ${e.newSha}\t${e.path}`,
    );
    await mustOk(git(['update-index', '-z', '--index-info'], { cwd: repoDir, env, input: lines.join('\0') + '\0' }), 'git update-index');
    const wt = await mustOk(git(['write-tree'], { cwd: repoDir, env }), 'git write-tree');
    const r = await mustOk(git(['-c', 'core.quotepath=off', 'diff', '--binary', '--full-index', '--no-renames', baseTree, wt.stdout.trim()], { cwd: repoDir }), 'git diff --binary');
    return r.stdout;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
