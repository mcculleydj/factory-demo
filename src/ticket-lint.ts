import type { AgentConfig, TaskConfig } from './config/schema.js';

export interface LintViolation {
  rule: 'url' | 'issue-ref' | 'commit-sha';
  match: string;
  line: number;
}

/**
 * A ticket must describe only the user-facing problem. These patterns are the identifiers
 * that would point an agent at the upstream fix. There is deliberately no repo-name rule.
 */
export function lintTicket(text: string): LintViolation[] {
  const out: LintViolation[] = [];
  text.split('\n').forEach((line, i) => {
    const n = i + 1;
    for (const m of line.matchAll(/\bhttps?:\/\/[^\s)>\]]+/gi)) out.push({ rule: 'url', match: m[0], line: n });
    for (const m of line.matchAll(/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+/g)) out.push({ rule: 'issue-ref', match: m[0], line: n });
    for (const m of line.matchAll(/(?<![\w/])#\d+\b/g)) out.push({ rule: 'issue-ref', match: m[0], line: n });
    for (const m of line.matchAll(/\bgithub\.com\/\S+|\b(?:gitlab|bitbucket)\.(?:com|org)\/\S+/gi)) out.push({ rule: 'url', match: m[0], line: n });
    for (const m of line.matchAll(/\bGH-\d+\b|\b(?:PR|MR)[\s-]?#?\d+\b/g)) out.push({ rule: 'issue-ref', match: m[0], line: n });
    // A full 40-character SHA is never an ordinary word or number; a short one is when something names it as a revision.
    for (const m of line.matchAll(/\b[0-9a-f]{40}\b/gi)) {
      if (!out.some((o) => o.line === n && o.match === m[0])) out.push({ rule: 'commit-sha', match: m[0], line: n });
    }
    for (const m of line.matchAll(/(?:\b(?:commit|sha|rev|revision|changeset|hash)\b[\s:=#]*|\bfixed in\s+|@)([0-9a-f]{7,39})\b/gi)) {
      if (!out.some((o) => o.line === n && o.match === m[1])) out.push({ rule: 'commit-sha', match: m[1]!, line: n });
    }
    for (const m of line.matchAll(/\b[0-9a-f]{7,40}\b/gi)) {
      const s = m[0];
      if (/\d/.test(s) && /[a-f]/i.test(s)) out.push({ rule: 'commit-sha', match: s, line: n });
    }
  });
  const seen = new Set<string>();
  return out.filter((v) => {
    const k = `${v.line}|${v.match}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** The fix must have been merged after every pinned model's training cutoff. */
export function checkCutoff(task: Pick<TaskConfig, 'id' | 'fixMergedAt'>, agents: Pick<AgentConfig, 'id' | 'model' | 'trainingCutoff'>[]): string[] {
  const merged = Date.parse(task.fixMergedAt);
  return agents
    .filter((a) => merged <= Date.parse(a.trainingCutoff))
    .map((a) => `task ${task.id}: fixMergedAt ${task.fixMergedAt} is not after the training cutoff ${a.trainingCutoff} of ${a.model} (agent ${a.id})`);
}
