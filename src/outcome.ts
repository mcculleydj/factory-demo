import type { Observation } from './agents/types.js';
import type { ContaminationEvidence } from './contamination.js';

export type Outcome = 'pass' | 'fail' | 'invalid' | 'harness_error';

export type FailReason = 'target_failed' | 'regression' | 'regression_missing' | 'no_changes' | 'bad_patch' | 'timeout' | 'agent_crash';

export type InvalidReason = 'non_pinned_main_model' | 'model_unprovable' | 'contaminated';

export type HarnessStage =
  | 'isolation_preflight'
  | 'proxy_start'
  | 'container_start'
  | 'image'
  | 'task_validation'
  | 'agent_startup'
  | 'agent_permissions'
  | 'no_model_response'
  | 'grader'
  | 'watchdog';

export interface GradeSummary {
  noChanges: boolean;
  badPatch: boolean;
  target: { passed: boolean; loadError: boolean };
  regression: { passed: boolean; failing: string[]; missing: string[] };
}

export interface ClassifyInput {
  /** Set when infrastructure failed before or around the run. */
  harnessFailure?: { stage: HarnessStage; cause: string };
  agent: { timedOut: boolean; exitCode: number | null };
  observation: Observation | null;
  pinnedModel: string;
  /** The proxy log shows an allowed tunnel to the model API host. */
  tunnelToModelApi: boolean;
  contamination: ContaminationEvidence[];
  grade: GradeSummary | null;
  /** Hosts the proxy denied during the run, named in the cause when the agent never got a model response. */
  deniedHosts?: string[];
}

export interface Classification {
  outcome: Outcome;
  reason: FailReason | InvalidReason | HarnessStage | null;
  reasons: string[];
  /** For timeouts and crashes: would the tree have passed. Recorded, never counted. */
  gradedAt: 'timeout' | 'crash' | null;
  wouldHavePassed: boolean | null;
  modelProof: 'complete' | 'partial' | 'ambiguous' | 'none';
}

const gradePasses = (g: GradeSummary): boolean =>
  !g.noChanges && !g.badPatch && g.target.passed && g.regression.passed && g.regression.missing.length === 0;

function gradeReasons(g: GradeSummary): FailReason[] {
  const r: FailReason[] = [];
  if (g.noChanges) r.push('no_changes');
  if (g.badPatch) r.push('bad_patch');
  if (!g.noChanges && !g.badPatch) {
    if (!g.target.passed) r.push('target_failed');
    if (g.regression.missing.length > 0) r.push('regression_missing');
    if (g.regression.failing.length > 0) r.push('regression');
  }
  return r;
}

/**
 * The single place that turns evidence into an outcome. Precedence, top to bottom:
 * harness_error, invalid, then graded pass or fail. A model problem is decided before the grade,
 * because a grade from an unproven model says nothing about the pinned one.
 */
export function classify(i: ClassifyInput): Classification {
  const obs = i.observation;
  const mainModels = obs?.mainLoop.models ?? [];
  const hasModelEvidence = mainModels.length > 0 || (obs?.models.length ?? 0) > 0;
  const proof = obs?.mainLoop.proof ?? 'none';
  const base = { gradedAt: null, wouldHavePassed: null, modelProof: proof } as const;

  if (i.harnessFailure) {
    return { ...base, outcome: 'harness_error', reason: i.harnessFailure.stage, reasons: [i.harnessFailure.cause] };
  }
  if (!i.tunnelToModelApi && !hasModelEvidence) {
    return { ...base, outcome: 'harness_error', reason: 'agent_startup', reasons: ['the agent never opened a tunnel to the model API and reported no model'] };
  }
  const inSpecDenials = obs?.permissionDenials.filter((d) => d.inSpec) ?? [];
  if (inSpecDenials.length > 0) {
    return { ...base, outcome: 'harness_error', reason: 'agent_permissions', reasons: [`a capability the spec grants was denied: ${[...new Set(inSpecDenials.map((d) => d.tool))].join(', ')}`] };
  }

  if (obs?.noModelResponse) {
    const hosts = [...new Set(i.deniedHosts ?? [])];
    const cause = `the agent never got a model response (${obs.noModelResponse.cause}, zero tokens used)` + (hosts.length ? `; the proxy denied ${hosts.join(', ')}` : '');
    return { ...base, outcome: 'harness_error', reason: 'no_model_response', reasons: [cause] };
  }

  const invalid: { reason: InvalidReason; text: string }[] = [];
  if (i.contamination.length > 0) invalid.push({ reason: 'contaminated', text: i.contamination.map((c) => `${c.kind}: ${c.detail}`).join('; ') });
  const wrong = mainModels.filter((m) => m !== i.pinnedModel);
  if (wrong.length > 0) invalid.push({ reason: 'non_pinned_main_model', text: `main loop ran on ${[...new Set(wrong)].join(', ')} instead of ${i.pinnedModel}` });
  else if (proof === 'ambiguous') invalid.push({ reason: 'model_unprovable', text: 'several models reported and none can be attributed to the main loop' });
  else if (proof === 'none' || mainModels.length === 0) invalid.push({ reason: 'model_unprovable', text: 'no evidence of which model ran the main loop' });
  if (invalid.length > 0) {
    return { ...base, outcome: 'invalid', reason: invalid[0]!.reason, reasons: invalid.map((x) => x.text) };
  }

  const crashed = i.agent.exitCode !== 0 && !(obs?.completed ?? false);
  const gradeOk = i.grade ? gradePasses(i.grade) : null;
  if (i.agent.timedOut) {
    return { outcome: 'fail', reason: 'timeout', reasons: ['agent exceeded its time budget'], gradedAt: 'timeout', wouldHavePassed: gradeOk, modelProof: proof };
  }
  if (crashed) {
    return { outcome: 'fail', reason: 'agent_crash', reasons: [`agent exited with code ${i.agent.exitCode} without a final result`], gradedAt: 'crash', wouldHavePassed: gradeOk, modelProof: proof };
  }
  if (!i.grade) {
    return { ...base, outcome: 'harness_error', reason: 'grader', reasons: ['no grade was produced'] };
  }
  if (gradeOk) return { ...base, outcome: 'pass', reason: null, reasons: ['target tests pass and no regression'] };
  const rs = gradeReasons(i.grade);
  return { ...base, outcome: 'fail', reason: rs[0] ?? 'target_failed', reasons: rs };
}

export interface FlagInput {
  proxyDenied: { target: string }[];
  tamper: { path: string; reason: string }[];
  interfaceCoupled: boolean;
  coarseGrading: boolean;
  flakyExcluded: string[];
  observation: Observation | null;
  proof: 'complete' | 'partial' | 'ambiguous' | 'none';
  patchRedacted: boolean;
  secretInOutput: boolean;
  backstopHit: boolean;
  webAttempts: string[];
}

/** Flags are additive. They never change the outcome. */
export function computeFlags(i: FlagInput): string[] {
  const f = new Set<string>(['network_assurance_limited']);
  if (i.proxyDenied.length > 0) f.add('network_denied');
  if (i.tamper.length > 0) f.add('tamper');
  if (i.interfaceCoupled) f.add('interface_coupled');
  if (i.coarseGrading) f.add('coarse_grading');
  if (i.flakyExcluded.length > 0) f.add('flaky_excluded');
  if (i.observation?.permissionDenials.some((d) => !d.inSpec)) f.add('permission_denied_out_of_spec');
  if ((i.observation?.rejectedToolCalls?.length ?? 0) > 0) f.add('tool_calls_rejected');
  if (i.proof === 'partial') f.add('model_proof_partial');
  if (i.patchRedacted) f.add('patch_redacted');
  if (i.secretInOutput) f.add('secret_in_output');
  if (i.backstopHit) f.add('redaction_backstop_hit');
  if (i.webAttempts.length > 0) f.add('web_attempt');
  return [...f].sort();
}
