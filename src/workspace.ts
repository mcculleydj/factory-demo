import { mkdirSync, mkdtempSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { git, mustOk } from './exec.js';

export const PILOT_IDENT = ['-c', 'user.name=pilot', '-c', 'user.email=pilot@localhost'];
const FIXED_DATE = '2000-01-01T00:00:00Z';

export interface Workspace {
  /** Directory used as the image build context: the base tree plus a one-commit .git. */
  dir: string;
  baseTree: string;
  commit: string;
}

export async function resolveCommit(repo: string, rev: string): Promise<string> {
  const r = await mustOk(git(['rev-parse', '--verify', rev + '^{commit}'], { cwd: repo }), `resolve ${rev}`);
  return r.stdout.trim();
}

export async function treeOf(repo: string, rev: string): Promise<string> {
  const r = await mustOk(git(['rev-parse', '--verify', rev + '^{tree}'], { cwd: repo }), `tree of ${rev}`);
  return r.stdout.trim();
}

export async function isAncestor(repo: string, a: string, b: string): Promise<boolean> {
  return (await git(['merge-base', '--is-ancestor', a, b], { cwd: repo })).code === 0;
}

/**
 * Exports the base commit as a fresh single-commit repository. Nothing from the source repo's
 * history is carried over, so the fix commit does not exist in the workspace. The setup output
 * is excluded through .git/info/exclude, so the tracked tree hash equals the base commit's tree.
 */
export async function prepareWorkspace(repo: string, baseCommit: string, ignore: readonly string[], parentDir?: string): Promise<Workspace> {
  const commit = await resolveCommit(repo, baseCommit);
  const dir = mkdtempSync(path.join(parentDir ?? tmpdir(), 'pilot-ws-'));
  // Not `git archive`: it applies export-ignore and export-subst, which change the tree.
  const idxDir = mkdtempSync(path.join(tmpdir(), 'pilot-idx-'));
  try {
    const env = { GIT_INDEX_FILE: path.join(idxDir, 'index') };
    await mustOk(git(['read-tree', commit], { cwd: repo, env }), 'git read-tree');
    await mustOk(git(['checkout-index', '-a', '-f', '--prefix=' + dir + '/'], { cwd: repo, env }), 'git checkout-index');
  } finally {
    rmSync(idxDir, { recursive: true, force: true });
  }
  await mustOk(git(['init', '-q', '-b', 'main'], { cwd: dir }), 'git init');
  mkdirSync(path.join(dir, '.git', 'info'), { recursive: true });
  appendFileSync(path.join(dir, '.git', 'info', 'exclude'), ignore.join('\n') + '\n');
  await mustOk(git(['add', '-A', '-f'], { cwd: dir }), 'git add');
  // checkout-index leaves a submodule as an empty directory, which `git add` skips; record the gitlink so the tree matches the base commit.
  const tree = await mustOk(git(['ls-tree', '-r', '-z', commit], { cwd: repo }), 'git ls-tree');
  for (const entry of tree.stdout.split('\0').filter(Boolean)) {
    const tab = entry.indexOf('\t');
    const [mode, , sha] = entry.slice(0, tab).split(' ');
    if (mode === '160000') await mustOk(git(['update-index', '--add', '--cacheinfo', `160000,${sha},${entry.slice(tab + 1)}`], { cwd: dir }), 'git update-index');
  }
  const env = { GIT_AUTHOR_DATE: FIXED_DATE, GIT_COMMITTER_DATE: FIXED_DATE };
  await mustOk(git([...PILOT_IDENT, 'commit', '-q', '--no-gpg-sign', '--allow-empty', '-m', 'base'], { cwd: dir, env }), 'git commit');
  const baseTree = await treeOf(dir, 'HEAD');
  const expected = await treeOf(repo, commit);
  if (baseTree !== expected) throw new Error(`workspace tree ${baseTree} differs from base commit tree ${expected}`);
  return { dir, baseTree, commit };
}

export function writeIfChanged(file: string, content: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}
