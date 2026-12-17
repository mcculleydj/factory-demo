import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export interface FakeResult {
  outcome?: 'pass' | 'fail' | 'invalid' | 'harness_error';
  reason?: string | null;
  reasons?: string[];
  flags?: string[];
  target?: { passed: boolean; expected: number } | null;
  regression?: { passed: boolean; expected: number; failing: string[]; missing: string[] } | null;
  seen?: { id: string; role: string; inputTokens?: number | null; outputTokens?: number | null; credits?: number | null; costUsd?: number | null; calls?: number | null }[];
  agentWroteTests?: boolean;
  agentTests?: { added?: string[]; appended?: string[]; edited?: string[]; deleted?: string[] };
  adapter?: string;
  agentMs?: number;
  gradingMs?: number;
  filesChanged?: number;
  outside?: string[];
  gradedAt?: string | null;
}

/** Writes a result.json shaped like the one runOnce produces, plus the files show reads. */
export function writeAttempt(suiteDir: string, task: string, agent: string, attempt: number, r: FakeResult = {}, extra: Record<string, string> = {}): string {
  const dir = path.join(suiteDir, task, agent, `attempt-${attempt}`);
  mkdirSync(dir, { recursive: true });
  const outcome = r.outcome ?? 'pass';
  const result = {
    schema: 1,
    outcome,
    reason: r.reason ?? null,
    reasons: r.reasons ?? [],
    flags: r.flags ?? ['network_assurance_limited'],
    target: r.target === undefined ? { passed: outcome === 'pass', expected: 2 } : r.target,
    regression: r.regression === undefined ? { passed: true, expected: 5, failing: [], missing: [] } : r.regression,
    models: { pinned: 'm1', seen: r.seen ?? [{ id: 'm1', role: 'main', inputTokens: 10, outputTokens: 5, credits: 1.5 }], mainLoop: null },
    timing: { agentMs: r.agentMs ?? 4000, gradingMs: r.gradingMs ?? 1000 },
    agent: r.adapter ? { adapter: r.adapter } : undefined,
    gradedAt: r.gradedAt,
    riskSignals: { filesChanged: r.filesChanged ?? 1, filesOutsideReference: r.outside ?? [], ...(r.agentWroteTests === undefined ? {} : { agentWroteTests: r.agentWroteTests }) },
    agentTests: r.agentTests,
  };
  writeFileSync(path.join(dir, 'result.json'), JSON.stringify(result));
  for (const [f, c] of Object.entries(extra)) {
    mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    writeFileSync(path.join(dir, f), c);
  }
  return dir;
}
