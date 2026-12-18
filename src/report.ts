import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { summarizeVariant } from './differential.js';
import { EvidenceWriter } from './evidence.js';
import { SecretRegistry } from './redact.js';

export const NETWORK_NOTICE =
  '> **Network assurance is limited.** Isolation is host-level, not content-level. The model provider\'s API host is allowlisted and the proxy sees only `CONNECT host:443`, so server-side web tools reachable through that host cannot be ruled out. "No internet" is not claimed. Every run carries the flag `network_assurance_limited`.';

const OUTCOMES = ['pass', 'fail', 'invalid', 'harness_error'] as const;
type OutcomeName = (typeof OUTCOMES)[number];

const ModelSeen = z.object({
  id: z.string(),
  role: z.string().optional(),
  inputTokens: z.number().nullable().optional(),
  outputTokens: z.number().nullable().optional(),
  credits: z.number().nullable().optional(),
  costUsd: z.number().nullable().optional(),
  calls: z.number().nullable().optional(),
});

/** Only the fields the report reads. Anything else in result.json is ignored. */
export const ResultView = z
  .object({
    outcome: z.enum(OUTCOMES),
    reason: z.string().nullable().optional(),
    reasons: z.array(z.string()).default([]),
    flags: z.array(z.string()).default([]),
    gradedAt: z.string().nullable().optional(),
    wouldHavePassed: z.boolean().nullable().optional(),
    target: z.object({ passed: z.boolean(), expected: z.number(), loadError: z.boolean().optional() }).nullable().optional(),
    regression: z
      .object({ passed: z.boolean(), expected: z.number(), failing: z.array(z.string()).default([]), missing: z.array(z.string()).default([]) })
      .nullable()
      .optional(),
    models: z.object({ pinned: z.string(), seen: z.array(ModelSeen).default([]), mainLoop: z.unknown().optional() }).nullable().optional(),
    timing: z.object({ agentMs: z.number(), gradingMs: z.number() }).optional(),
    riskSignals: z.object({ filesChanged: z.number(), filesOutsideReference: z.array(z.string()).default([]), agentWroteTests: z.boolean() }).partial().optional(),
    agentTests: z
      .object({ added: z.array(z.string()).default([]), appended: z.array(z.string()).default([]), edited: z.array(z.string()).default([]), deleted: z.array(z.string()).default([]) })
      .partial()
      .optional(),
    agent: z.object({ adapter: z.string() }).partial().optional(),
    humanBaseline: z.unknown().optional(),
    claim: z.string().nullable().optional(),
    rejectedToolCalls: z.array(z.object({ tool: z.string(), message: z.string() })).default([]),
    differential: z.object({ status: z.string(), inputs: z.number(), differing: z.number(), error: z.string() }).partial().nullable().optional(),
  })
  .passthrough();
export type ResultView = z.infer<typeof ResultView>;

export interface TaskMeta {
  id: string;
  eligible: boolean;
  problems: string[];
  f2p: string[];
  p2p: string[];
}
export interface SuiteMeta {
  suiteRunId: string;
  repeats: number;
  agents: { id: string; adapter: string; model: string }[];
  tasks: TaskMeta[];
}
export interface RunRecord {
  task: string;
  agent: string;
  attempt: number;
  /** Path of the attempt directory relative to the suite directory. */
  rel: string;
  result: ResultView;
}

export function collectRuns(suiteDir: string): { runs: RunRecord[]; unreadable: string[] } {
  const runs: RunRecord[] = [];
  const unreadable: string[] = [];
  const dirs = (p: string): string[] => (existsSync(p) ? readdirSync(p).filter((e) => statSync(path.join(p, e)).isDirectory()).sort() : []);
  for (const task of dirs(suiteDir))
    for (const agent of dirs(path.join(suiteDir, task)))
      for (const a of dirs(path.join(suiteDir, task, agent))) {
        const m = /^attempt-(\d+)$/.exec(a);
        if (!m) continue;
        const rel = [task, agent, a].join('/');
        try {
          const raw = JSON.parse(readFileSync(path.join(suiteDir, rel, 'result.json'), 'utf8')) as unknown;
          runs.push({ task, agent, attempt: Number(m[1]), rel, result: ResultView.parse(raw) });
        } catch {
          unreadable.push(rel);
        }
      }
  runs.sort((x, y) => x.task.localeCompare(y.task) || x.agent.localeCompare(y.agent) || x.attempt - y.attempt);
  return { runs, unreadable };
}

/** Agent output and file names are untrusted: no terminal control sequences reach the screen. */
export const cleanText = (s: string): string => s.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '?');

const cell = (s: string): string => cleanText(s).replace(/\|/g, '\\|').replace(/\n/g, ' ');

const sum = (xs: (number | null | undefined)[]): number | null => {
  const k = xs.filter((x): x is number => typeof x === 'number');
  return k.length === 0 ? null : k.reduce((a, b) => a + b, 0);
};

export const runCredits = (r: ResultView): number | null => sum((r.models?.seen ?? []).map((m) => m.credits));

/** Each agent reports cost in its own unit: droid in Factory credits, claude as the CLI's USD estimate. The two are never added together. */
export type CostUnit = 'credits' | 'usd';
export const costUnitOf = (r: ResultView): CostUnit => (r.agent?.adapter === 'claude' ? 'usd' : 'credits');

export interface RunCost {
  unit: CostUnit;
  /** Sum of what was reported, or null when nothing was. */
  value: number | null;
  /** Every model the run used reported a figure. */
  complete: boolean;
}

export function runCost(r: ResultView): RunCost {
  const unit = costUnitOf(r);
  const seen = r.models?.seen ?? [];
  const vals = seen.map((m) => (unit === 'usd' ? m.costUsd : m.credits));
  return { unit, value: sum(vals), complete: seen.length > 0 && vals.every((v) => typeof v === 'number') };
}

const round = (n: number): string => String(Math.round(n * 1e6) / 1e6);
const money = (unit: CostUnit, n: number): string => (unit === 'usd' ? `$${round(n)}` : `${round(n)} credits`);

/** A total only when every attempt reported one; otherwise a labelled lower bound, never a bare partial sum. */
export function costCell(costs: RunCost[]): string {
  const unit = costs[0]?.unit ?? 'credits';
  const total = sum(costs.map((c) => c.value));
  const complete = costs.filter((c) => c.complete).length;
  if (total === null) return 'n/a';
  const note = unit === 'usd' ? ' (CLI estimate)' : '';
  if (complete === costs.length) return money(unit, total) + note;
  return `>= ${money(unit, total)}${note} (incomplete: ${complete}/${costs.length} attempts reported)`;
}
const secs = (ms: number | undefined): string => (ms === undefined ? '-' : String(Math.round(ms / 100) / 10));
export const agentSec = (r: ResultView): string => secs(r.timing?.agentMs);
export const gradingSec = (r: ResultView): string => secs(r.timing?.gradingMs);

/**
 * Adds what a run's models reported. A model that reported nothing is never counted as zero:
 * nothing reported at all is "unreported", and a partial sum is a labelled lower bound.
 */
function reportedTotal(vals: (number | null | undefined)[]): string {
  const total = sum(vals);
  if (total === null) return 'unreported';
  return vals.every((v) => typeof v === 'number') ? String(total) : `>= ${total}`;
}
export const callsCell = (r: ResultView): string => reportedTotal((r.models?.seen ?? []).map((m) => m.calls));
export const tokensCell = (r: ResultView): string => reportedTotal((r.models?.seen ?? []).map((m) => (typeof m.inputTokens === 'number' && typeof m.outputTokens === 'number' ? m.inputTokens + m.outputTokens : null)));
export const agentTestsCell = (r: ResultView): string => (r.riskSignals?.agentWroteTests === undefined ? '-' : r.riskSignals.agentWroteTests ? 'yes' : 'no');

function targetFraction(run: RunRecord, f2p: string[] | undefined, suiteDir: string | null): string {
  const t = run.result.target;
  if (!t) return '-';
  if (suiteDir && f2p && f2p.length > 0) {
    try {
      const j = JSON.parse(readFileSync(path.join(suiteDir, run.rel, 'tests', 'target.json'), 'utf8')) as { results?: Record<string, string> };
      return `${f2p.filter((id) => j.results?.[id] === 'pass').length}/${f2p.length}`;
    } catch {
      /* fall through to the coarse figure */
    }
  }
  return t.passed ? `${t.expected}/${t.expected}` : `?/${t.expected}`;
}

function regressionFraction(r: ResultView): string {
  const g = r.regression;
  if (!g) return '-';
  return `${Math.max(0, g.expected - g.failing.length - g.missing.length)}/${g.expected}`;
}

function verdictOf(runs: RunRecord[]): { text: string; graded: number } {
  const count = (o: OutcomeName) => runs.filter((r) => r.result.outcome === o).length;
  const graded = runs.length - count('harness_error');
  if (runs.length === 1) {
    const r = runs[0]!.result;
    return { text: r.outcome + (r.outcome !== 'pass' && r.reason ? ` (${r.reason})` : ''), graded };
  }
  if (graded === 0) return { text: `harness_error x${runs.length}`, graded };
  const rest = (['fail', 'invalid', 'harness_error'] as const).filter((o) => count(o) > 0).map((o) => `${count(o)} ${o}`);
  return { text: `${count('pass')}/${graded} pass` + (rest.length ? ` (${rest.join(', ')})` : ''), graded };
}

export interface TableRow {
  task: string;
  agent: string;
  verdict: string;
  f2p: string;
  p2p: string;
  agentTime: string;
  gradingTime: string;
  calls: string;
  tokens: string;
  agentTests: string;
  cost: string;
  models: string;
  files: string;
  flags: string;
  differential: string;
}
const COLUMNS: { key: keyof TableRow; header: string }[] = [
  { key: 'task', header: 'Task' },
  { key: 'agent', header: 'Agent' },
  { key: 'verdict', header: 'Verdict' },
  { key: 'f2p', header: 'F2P' },
  { key: 'p2p', header: 'P2P' },
  { key: 'agentTime', header: 'Agent (s)' },
  { key: 'gradingTime', header: 'Grading (s)' },
  { key: 'calls', header: 'Calls' },
  { key: 'tokens', header: 'Tokens (in+out)' },
  { key: 'agentTests', header: 'Agent tests' },
  { key: 'cost', header: 'Cost' },
  { key: 'models', header: 'Models' },
  { key: 'files', header: 'Files vs reference' },
  { key: 'flags', header: 'Flags' },
  { key: 'differential', header: 'Differential check (information only)' },
];
/** The differential column only appears when some run has a check, so reports of tasks without one are unchanged. */
const columnsFor = (rows: TableRow[]) => COLUMNS.filter((c) => c.key !== 'differential' || rows.some((r) => r.differential !== '-'));

export function buildRows(runs: RunRecord[], meta: SuiteMeta | null, suiteDir: string | null): { rows: TableRow[]; anecdotal: boolean } {
  const taskIds = meta ? meta.tasks.map((t) => t.id) : [...new Set(runs.map((r) => r.task))];
  const agentIds = meta ? meta.agents.map((a) => a.id) : [...new Set(runs.map((r) => r.agent))];
  const rows: TableRow[] = [];
  let anecdotal = false;
  for (const task of taskIds)
    for (const agent of agentIds) {
      const g = runs.filter((r) => r.task === task && r.agent === agent);
      if (g.length === 0) continue;
      const v = verdictOf(g);
      if (v.graded === 1) anecdotal = true;
      const f2p = meta?.tasks.find((t) => t.id === task)?.f2p;
      const per = (f: (r: RunRecord) => string) => g.map(f).join(', ');
      const flags = [...new Set(g.flatMap((r) => r.result.flags))].filter((f) => f !== 'network_assurance_limited');
      const models = [...new Set(g.flatMap((r) => (r.result.models?.seen ?? []).map((m) => `${m.id} (${m.role ?? 'unknown'})`)))];
      rows.push({
        task,
        agent,
        verdict: v.text,
        f2p: per((r) => targetFraction(r, f2p, suiteDir)),
        p2p: per((r) => regressionFraction(r.result)),
        agentTime: per((r) => agentSec(r.result)),
        gradingTime: per((r) => gradingSec(r.result)),
        calls: per((r) => callsCell(r.result)),
        tokens: per((r) => tokensCell(r.result)),
        agentTests: per((r) => agentTestsCell(r.result)),
        cost: costCell(g.map((r) => runCost(r.result))),
        models: models.join('; ') || 'none reported',
        files: per((r) => {
          const s = r.result.riskSignals;
          return s?.filesChanged === undefined ? '-' : `${s.filesChanged} changed, ${(s.filesOutsideReference ?? []).length} outside`;
        }),
        flags: flags.join(', ') || '-',
        differential: per((r) => (r.result.differential ? summarizeVariant(r.result.differential) : '-')),
      });
    }
  return { rows, anecdotal };
}

function pad(s: string, n: number): string {
  return s + ' '.repeat(Math.max(0, n - s.length));
}

/** Plain-text table for the terminal. */
export function renderTable(runs: RunRecord[], meta: SuiteMeta | null = null): string {
  const { rows } = buildRows(runs, meta, null);
  if (rows.length === 0) return '(no runs)\n';
  const cols = columnsFor(rows);
  const w = cols.map((c) => Math.max(c.header.length, ...rows.map((r) => cleanText(r[c.key]).length)));
  const line = (vals: string[]) => vals.map((v, i) => pad(cleanText(v), w[i]!)).join('  ').trimEnd();
  return [line(cols.map((c) => c.header)), line(w.map((n) => '-'.repeat(n))), ...rows.map((r) => line(cols.map((c) => r[c.key])))].join('\n') + '\n';
}

export function renderSummary(runs: RunRecord[], meta: SuiteMeta | null, opts: { suiteDir?: string; unreadable?: string[] } = {}): string {
  const out: string[] = [];
  out.push(`# Pilot summary${meta ? `: ${cleanText(meta.suiteRunId)}` : ''}`, '', NETWORK_NOTICE, '');
  out.push('`PASS` means "passes the team\'s tests", not "mergeable". Risk signals are signals, not a verdict.', '');
  const { rows, anecdotal } = buildRows(runs, meta, opts.suiteDir ?? null);
  if (anecdotal) out.push('**n=1 is anecdotal.** A single attempt says little about an agent; use `--repeats` to see variability.', '');

  out.push('## Results', '');
  if (rows.length === 0) out.push('No runs recorded.', '');
  else {
    const cols = columnsFor(rows);
    out.push('| ' + cols.map((c) => c.header).join(' | ') + ' |', '|' + cols.map(() => ' --- ').join('|') + '|');
    for (const r of rows) out.push('| ' + cols.map((c) => cell(r[c.key])).join(' | ') + ' |');
    if (cols.length > COLUMNS.length - 1) out.push('', 'The differential check compares the patched code with the maintainer fix on generated inputs. "Differs from reference" is information about behavior, never a fail: it does not change the verdict, the counts or the pass rate.');
    out.push('', 'Where a cell lists several values, they are the attempts in order. Agent time is the time the agent ran; grading time is the separate test run afterwards. Calls and tokens come from what each agent CLI reported; `unreported` means it reported none (never zero), and `>=` means only some models reported. Agent tests says whether the agent wrote or edited any test files (kept in `agent.tests.patch`, never graded). Cost is in the unit each agent reports: droid in Factory credits (`factory_credits`), claude as the CLI estimate in USD (`costUSD`, a list-price figure, not billing). `n/a` means none were reported. `>=` with "incomplete" means some attempts reported no cost, so the figure is a lower bound, not a total.', '');
  }

  out.push('## Counts', '', '| Agent | pass | fail | invalid | harness_error | pass rate |', '| --- | --- | --- | --- | --- | --- |');
  const agentIds = meta ? meta.agents.map((a) => a.id) : [...new Set(runs.map((r) => r.agent))];
  for (const a of agentIds) {
    const g = runs.filter((r) => r.agent === a);
    const c = (o: OutcomeName) => g.filter((r) => r.result.outcome === o).length;
    const n = g.length - c('harness_error');
    out.push(`| ${cell(a)} | ${c('pass')} | ${c('fail')} | ${c('invalid')} | ${c('harness_error')} | ${n === 0 ? 'n/a' : `${c('pass')}/${n}`} |`);
  }
  out.push('', 'The pass rate counts pass over pass, fail and invalid runs. `harness_error` runs are infrastructure faults and are excluded.', '');

  const bad = runs.filter((r) => r.result.outcome === 'invalid' || r.result.outcome === 'harness_error');
  out.push('## Invalid and harness_error runs', '');
  if (bad.length === 0) out.push('None.', '');
  else {
    for (const r of bad) out.push(`- ${cell(r.task)} / ${cell(r.agent)} attempt ${r.attempt}: ${r.result.outcome}${r.result.reason ? ` (${cell(r.result.reason)})` : ''}${r.result.reasons.length ? ': ' + cell(r.result.reasons.join('; ')) : ''}`);
    out.push('');
  }
  if (opts.unreadable && opts.unreadable.length > 0) out.push('## Unreadable results', '', ...opts.unreadable.map((u) => `- ${cell(u)}`), '');

  out.push('## Task eligibility', '');
  if (!meta) out.push('Not recorded for this run.', '');
  else {
    out.push('| Task | Eligible | Reason |', '| --- | --- | --- |');
    for (const t of meta.tasks) out.push(`| ${cell(t.id)} | ${t.eligible ? 'yes' : 'no'} | ${cell(t.problems.join('; ') || '-')} |`);
    out.push('');
  }
  return out.join('\n');
}

export function loadMeta(suiteDir: string): SuiteMeta | null {
  try {
    const j = JSON.parse(readFileSync(path.join(suiteDir, 'index.json'), 'utf8')) as { meta?: SuiteMeta };
    return j.meta ?? null;
  } catch {
    return null;
  }
}

/** Writes index.json and summary.md through the evidence writer and returns the summary text. */
export function writeReport(suiteDir: string, meta: SuiteMeta | null): string {
  const { runs, unreadable } = collectRuns(suiteDir);
  const w = new EvidenceWriter(suiteDir, new SecretRegistry());
  const summary = renderSummary(runs, meta, { suiteDir, unreadable });
  w.writeJson('index.json', {
    schema: 1,
    meta,
    runs: runs.map((r) => ({ task: r.task, agent: r.agent, attempt: r.attempt, path: r.rel, outcome: r.result.outcome, reason: r.result.reason ?? null, flags: r.result.flags })),
    unreadable,
  });
  w.writeText('summary.md', summary);
  return summary;
}

// ---- show ----

/** The newest attempt directory under a results root. */
export function findLastRun(resultsRoot: string): string | null {
  let best: { dir: string; t: number } | null = null;
  const walk = (dir: string, depth: number): void => {
    if (!existsSync(dir)) return;
    for (const e of readdirSync(dir)) {
      const p = path.join(dir, e);
      let st;
      try {
        st = statSync(p);
      } catch {
        continue;
      }
      if (depth === 4 && e === 'result.json') {
        if (!best || st.mtimeMs > best.t) best = { dir, t: st.mtimeMs };
      } else if (st.isDirectory() && depth < 4) walk(p, depth + 1);
    }
  };
  walk(resultsRoot, 0);
  return (best as { dir: string } | null)?.dir ?? null;
}

const read = (p: string): string | null => {
  try {
    return readFileSync(p, 'utf8');
  } catch {
    return null;
  }
};

const filesOf = (patch: string): string[] => [...new Set((patch.match(/^diff --git a\/(\S+)/gm) ?? []).map((l) => l.replace(/^diff --git a\//, '')))];

function clip(text: string, maxLines: number): string {
  const lines = cleanText(text).split('\n');
  return lines.length <= maxLines ? lines.join('\n') : lines.slice(0, maxLines).join('\n') + `\n... (${lines.length - maxLines} more lines in the file)`;
}

const short = (v: unknown, n = 100): string => {
  const s = typeof v === 'string' ? v : JSON.stringify(v) ?? '';
  return cleanText(s.length > n ? s.slice(0, n) + '...' : s);
};

/** Best effort and adapter-agnostic: tool calls from stream-json style transcripts. Unparseable lines are skipped. */
export function timelineOf(transcript: string): string[] {
  const out: string[] = [];
  for (const line of transcript.split('\n')) {
    if (!line.trim()) continue;
    let e: Record<string, unknown>;
    try {
      const v = JSON.parse(line) as unknown;
      if (!v || typeof v !== 'object') continue;
      e = v as Record<string, unknown>;
    } catch {
      continue;
    }
    const type = String(e.type ?? '');
    const name = e.name ?? e.toolName ?? e.tool_name ?? e.tool;
    if (['tool', 'tool_call', 'tool_use'].includes(type) && typeof name === 'string') {
      out.push(`tool ${cleanText(name)} ${short(e.input ?? e.parameters ?? '')}${e.isError ? ' [error]' : ''}`.trim());
      continue;
    }
    const content = (e.message as { content?: unknown } | undefined)?.content;
    if (Array.isArray(content))
      for (const c of content as Record<string, unknown>[]) {
        if (c?.type === 'tool_use') out.push(`tool ${short(c.name, 40)} ${short(c.input)}`);
        else if (c?.type === 'tool_result' && c.is_error) out.push('tool result [error]');
      }
  }
  return out;
}

export function renderShow(runDir: string): string {
  const rd = path.resolve(runDir);
  const raw = read(path.join(rd, 'result.json'));
  if (raw === null) throw new Error(`no result.json in ${rd}`);
  const r = ResultView.parse(JSON.parse(raw));
  const rel = path.relative(path.dirname(path.dirname(path.dirname(rd))), rd).split(path.sep);
  const meta = loadMeta(path.dirname(path.dirname(path.dirname(rd))));
  const taskMeta = meta?.tasks.find((t) => t.id === rel[0]);
  const o: string[] = [];
  const h = (t: string) => o.push('', `=== ${t} ===`);

  o.push(`Run: ${cleanText(rel.join('/'))}`, `Verdict: ${r.outcome}${r.reason ? ` (${cleanText(r.reason)})` : ''}`);
  for (const x of r.reasons) o.push(`  - ${cleanText(x)}`);
  if (r.gradedAt) o.push(`Graded at ${cleanText(r.gradedAt)}; would have passed: ${String(r.wouldHavePassed)} (never counted as a pass)`);
  if (r.rejectedToolCalls.length > 0) {
    o.push(`Tool calls the CLI rejected for invalid arguments (agent behavior, not a permission denial; grading went ahead): ${r.rejectedToolCalls.length}`);
    for (const x of r.rejectedToolCalls) o.push(`  - ${cleanText(x.tool)}: ${short(x.message, 160)}`);
  }
  if (r.claim) o.push(`Agent's claim (recorded, never graded): ${short(r.claim, 300)}`);

  h('Ticket');
  o.push(cleanText(read(path.join(rd, 'ticket.md')) ?? '(missing)').trimEnd());

  const agentPatch = read(path.join(rd, 'agent.patch'));
  const refPatch = read(path.join(rd, 'reference.patch'));
  h('Files: agent vs reference');
  const a = new Set(filesOf(agentPatch ?? ''));
  const f = new Set(filesOf(refPatch ?? ''));
  o.push(`both: ${[...a].filter((x) => f.has(x)).map(cleanText).join(', ') || '-'}`);
  o.push(`agent only: ${[...a].filter((x) => !f.has(x)).map(cleanText).join(', ') || '-'}`);
  o.push(`reference only: ${[...f].filter((x) => !a.has(x)).map(cleanText).join(', ') || '-'}`);
  h('Agent diff');
  o.push(agentPatch === null ? '(missing)' : agentPatch.trim() ? clip(agentPatch, 400) : '(empty)');
  h('Reference diff');
  o.push(refPatch === null ? '(missing)' : clip(refPatch, 400));

  h('Tests');
  const t = r.target;
  const g = r.regression;
  o.push(`target (F2P): ${t ? (t.passed ? 'passed' : 'failed') + (t.loadError ? ' (load error)' : '') + `, ${t.expected} expected` : 'not graded'}`);
  o.push(`regression (P2P): ${g ? `${regressionFraction(r)}${g.passed ? '' : ' failing'}` : 'not graded'}`);
  const rows: string[][] = [['Set', 'Test', 'Status']];
  for (const [set, file, ids] of [['F2P', 'target.json', taskMeta?.f2p], ['P2P', 'regression.json', taskMeta?.p2p]] as const) {
    const j = read(path.join(rd, 'tests', file));
    if (j === null) continue;
    let results: Record<string, string> = {};
    try {
      results = (JSON.parse(j) as { results?: Record<string, string> }).results ?? {};
    } catch {
      continue;
    }
    for (const id of ids && ids.length > 0 ? ids : Object.keys(results)) rows.push([set, id, results[id] ?? (set === 'P2P' && g?.missing.includes(id) ? 'missing' : 'not run')]);
  }
  if (g) for (const id of g.missing) if (!rows.some((x) => x[1] === id)) rows.push(['P2P', id, 'missing']);
  if (rows.length > 1) {
    const w = [0, 1, 2].map((i) => Math.max(...rows.map((x) => cleanText(x[i]!).length)));
    for (const x of rows) o.push(x.map((v, i) => pad(cleanText(v), w[i]!)).join('  ').trimEnd());
  } else o.push('(no per-test results)');

  h('Differential check (information only; never changes the verdict)');
  if (r.differential) {
    o.push(summarizeVariant(r.differential));
    if (r.differential.error) o.push(`error: ${short(r.differential.error, 300)}`);
    const dj = read(path.join(rd, 'differential.json'));
    if (dj !== null) {
      try {
        const d = JSON.parse(dj) as { variants?: { patched?: { examples?: { input: string; outcome: string; reference: string }[]; oracle?: { name: string; agree: number; disagree: number } } } };
        const v = d.variants?.patched;
        if (v?.oracle) o.push(`agrees with ${cleanText(v.oracle.name)} on ${v.oracle.agree} of ${v.oracle.agree + v.oracle.disagree} inputs`);
        for (const e of v?.examples ?? []) o.push(`  differs on ${short(e.input, 160)}: patched ${short(e.outcome, 120)}, reference ${short(e.reference, 120)}`);
      } catch {
        o.push('(differential.json is not readable)');
      }
    }
  } else o.push('(this task declares no differential check, or it did not run)');

  h('Agent tests');
  const at = r.agentTests;
  const list = (k: 'added' | 'appended' | 'edited' | 'deleted') => (at?.[k] ?? []).map(cleanText).join(', ') || '-';
  o.push(`wrote tests: ${agentTestsCell(r)} (kept in agent.tests.patch; never graded, the team's tests are used)`);
  o.push(`new test files: ${list('added')}`, `existing test files extended (lines added only): ${list('appended')}`, `existing tests changed or removed lines (tamper): ${list('edited')}`, `test files deleted (tamper): ${list('deleted')}`);

  h('Models and cost');
  o.push(`pinned: ${cleanText(r.models?.pinned ?? '-')}`);
  const seen = r.models?.seen ?? [];
  if (seen.length === 0) o.push('(no models reported)');
  const rc = runCost(r);
  for (const m of seen) o.push(`  ${cleanText(m.id)} [${cleanText(m.role ?? 'unknown')}] in=${m.inputTokens ?? 'null'} out=${m.outputTokens ?? 'null'} ${rc.unit === 'usd' ? `cost_usd=${m.costUsd ?? 'null'}` : `credits=${m.credits ?? 'null'}`}`);
  o.push(`total cost: ${costCell([rc])}`, `agent time: ${agentSec(r)}s`, `grading time: ${gradingSec(r)}s`, `model calls: ${callsCell(r)}`, `tokens (in+out): ${tokensCell(r)}`);

  h('Agent action timeline (best effort)');
  const tl = timelineOf(read(path.join(rd, 'transcript.jsonl')) ?? '');
  if (tl.length === 0) o.push('(no tool calls recognised in transcript.jsonl)');
  tl.slice(0, 200).forEach((x, i) => o.push(`${String(i + 1).padStart(3)}. ${x}`));
  if (tl.length > 200) o.push(`... ${tl.length - 200} more`);

  h('Flags');
  o.push(r.flags.length ? r.flags.map(cleanText).join(', ') : '-');
  return o.join('\n') + '\n';
}
