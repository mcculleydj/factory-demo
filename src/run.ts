import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AgentAdapter, Capabilities, Observation } from './agents/types.js';
import type { AgentConfig, LoadedTask, TaskLock } from './config/schema.js';
import { Container } from './container.js';
import { loadDifferential, runDifferential, type DifferentialReport, type VariantReport } from './differential.js';
import { detectContamination, webAttemptSignals, type ContaminationEvidence, type ProxyEntry } from './contamination.js';
import { checkEnvPolicy, type RunMode } from './env-policy.js';
import { HarnessError } from './errors.js';
import { assertResultsIgnored, EvidenceWriter } from './evidence.js';
import { git, mustOk, run as runProc } from './exec.js';
import { grade, type GradeResult } from './grade.js';
import { homeOf, imageEnvNames } from './image.js';
import { startInfra, preflight, PROXY_ADDR, type Infra, type PreflightCheck } from './net.js';
import { classify, computeFlags, type Classification, type GradeSummary, type HarnessStage } from './outcome.js';
import { buildPatch, classifyTestChanges, diffEntries, sanitize, type Dropped, type TestChanges } from './patch.js';
import { SecretRegistry } from './redact.js';
import { stageFixTests } from './validate.js';
import { sha256 } from './util.js';

export const HARNESS_VERSION = '0.1.0';
export const RESULT_SCHEMA = 1;

export const PROMPT_TEMPLATE = (ticket: string): string =>
  `You are working in the repository at /work. Resolve the issue below by changing the source code. Do not modify existing tests.\n\n---\n${ticket}\n`;

export interface RunRequest {
  suiteRunId: string;
  task: LoadedTask;
  lock: TaskLock;
  imageTag: string;
  agent: AgentConfig;
  adapter: AgentAdapter;
  capabilities: Capabilities;
  attempt: number;
  mode: RunMode;
  resultsRoot: string;
  hostEnv: NodeJS.ProcessEnv;
  agentTimeoutSec?: number;
  hooks?: {
    /** Test only: route an allowlisted host name to host:port instead of the real host. */
    hostMap?: Record<string, string>;
    extraAllowedHosts?: string[];
    extraNetworks?: string[];
    proxyImage?: string;
    agentImage?: string;
    deniedHosts?: string[];
    /** Test only: do not run the task's differential check. */
    skipDifferential?: boolean;
  };
}

export interface RunOutcome {
  dir: string;
  classification: Classification;
  flags: string[];
  result: Record<string, unknown>;
  grade: GradeResult | null;
  observation: Observation | null;
}

const rid = (): string => Math.random().toString(36).slice(2, 10);

async function extractTree(c: Container, repoObjects: string, ignore: readonly string[], baseTree: string): Promise<{ gitRoot: string; workDir: string; tree: string; cleanup: () => void }> {
  const root = mkdtempSync(path.join(tmpdir(), 'pilot-tree-'));
  const workDir = path.join(root, 'work');
  const gitRoot = path.join(root, 'repo');
  mkdirSync(workDir);
  mkdirSync(gitRoot);
  await c.cpOut('/work/.', workDir);
  // The agent controls .git. It is never read on the host: a fresh git dir is built from the files only.
  rmSync(path.join(workDir, '.git'), { recursive: true, force: true });
  await mustOk(git(['init', '-q'], { cwd: gitRoot }), 'git init');
  mkdirSync(path.join(gitRoot, '.git', 'objects', 'info'), { recursive: true });
  writeFileSync(path.join(gitRoot, '.git', 'objects', 'info', 'alternates'), repoObjects + '\n');
  mkdirSync(path.join(gitRoot, '.git', 'info'), { recursive: true });
  writeFileSync(path.join(gitRoot, '.git', 'info', 'exclude'), ignore.join('\n') + '\n');
  const env = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const gd = ['--git-dir', path.join(gitRoot, '.git'), '--work-tree', workDir, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'];
  // Seed the index with the base tree: files the base tracks stay tracked even when an ignore rule
  // matches them, so they are neither dropped nor reported as deleted.
  await mustOk(git([...gd, 'read-tree', baseTree], { cwd: workDir, env }), 'git read-tree base');
  await mustOk(git([...gd, 'add', '-A'], { cwd: workDir, env }), 'git add agent tree');
  const wt = await mustOk(git([...gd, 'write-tree'], { cwd: workDir, env }), 'git write-tree');
  return { gitRoot, workDir, tree: wt.stdout.trim(), cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

async function objectsDirOf(repo: string): Promise<string> {
  // Ask git for the shared object store: in a linked worktree the git dir holds no objects.
  const r = await mustOk(git(['rev-parse', '--path-format=absolute', '--git-path', 'objects'], { cwd: repo }), 'git objects dir');
  return r.stdout.trim();
}

function proxyLogText(entries: ProxyEntry[]): string {
  return entries.map((e) => JSON.stringify(e)).join('\n') + (entries.length ? '\n' : '');
}

/** One task x agent x attempt. Everything that reaches results/ goes through the EvidenceWriter. */
export async function runOnce(req: RunRequest): Promise<RunOutcome> {
  const id = rid();
  const t = req.task;
  const cfg = t.config;
  const dir = path.join(req.resultsRoot, req.suiteRunId, cfg.id, req.agent.id, `attempt-${req.attempt}`);
  await assertResultsIgnored(req.resultsRoot);

  const registry = new SecretRegistry();
  let harnessFailure: { stage: HarnessStage; cause: string } | undefined;
  const secrets: Record<string, string> = {};
  let spec: ReturnType<AgentAdapter['buildCommand']> | null = null;
  try {
    spec = req.adapter.buildCommand({ model: req.agent.model, effort: req.agent.effort, capabilities: req.capabilities, promptPath: '/opt/pilot-agent/prompt.md', extraArgs: req.agent.args, mode: req.mode });
    for (const name of spec.secretEnv) {
      const v = req.hostEnv[name];
      if (v === undefined || v === '') throw new Error(`credential ${name} is not set in the host environment`);
      registry.register(name, v);
      secrets[name] = v;
    }
  } catch (e) {
    harnessFailure = { stage: 'isolation_preflight', cause: e instanceof Error ? e.message : String(e) };
  }
  const writer = new EvidenceWriter(dir, registry);

  let infra: Infra | null = null;
  let container: Container | null = null;
  let stdout = '';
  let stderr = '';
  let agentExit: number | null = null;
  let timedOut = false;
  let agentMs = 0;
  let proxyEntries: ProxyEntry[] = [];
  let proxyRaw = '';
  let attached: string[] = [];
  let checks: PreflightCheck[] = [];
  let preflightProxyEntries = 0;
  let tree: Awaited<ReturnType<typeof extractTree>> | null = null;
  let patchText = '';
  let referencePatch = '';
  let dropped: Dropped[] = [];
  let testChanges: TestChanges = { tamper: [], added: [], appended: [], edited: [], deleted: [] };
  let agentTestsPatch = '';
  let changedPaths: string[] = [];
  let deletedPaths: string[] = [];
  let noChanges = false;
  let gradeResult: GradeResult | null = null;
  let fixTestDir: string | null = null;
  let patchRedacted = false;
  let secretInOutput = false;
  const tmpDirs: string[] = [];

  try {
    if (!harnessFailure && spec) {
      if (req.lock.taskHash !== t.hash) throw new HarnessError('task_validation', 'task.lock.json does not match the task config; run validate again');
      // The lock was derived and the reference fix proven in this exact image; grading in another one proves nothing.
      if (req.lock.imageTag !== req.imageTag) throw new HarnessError('task_validation', `run image ${req.imageTag} is not the validated image ${req.lock.imageTag}; rebuild and validate again`);
      const envProblems = checkEnvPolicy({ mode: req.mode, specEnv: spec.env, secretEnv: spec.secretEnv, hostEnv: req.hostEnv, imageEnv: await imageEnvNames(req.hooks?.agentImage ?? req.imageTag) });
      if (envProblems.length > 0) throw new HarnessError('isolation_preflight', envProblems.join('; '));
      const allowedHosts = [...spec.allowedHosts, ...(req.hooks?.extraAllowedHosts ?? [])];
      infra = await startInfra({ runId: id, allowedHosts, hostMap: req.hooks?.hostMap, proxyImage: req.hooks?.proxyImage });
      const image = req.hooks?.agentImage ?? req.imageTag;
      const proxyUrl = `http://${PROXY_ADDR}`;
      const env: Record<string, string> = { HTTPS_PROXY: proxyUrl, https_proxy: proxyUrl, ...spec.env };
      try {
        container = await Container.create({ name: `pilot-agent-${id}`, image, network: infra.network, user: cfg.image.user, home: homeOf(cfg), env });
        await container.start();
        for (const n of req.hooks?.extraNetworks ?? []) await mustOk((await import('./exec.js')).docker(['network', 'connect', n, container.name]), 'connect extra network');
      } catch (e) {
        throw new HarnessError('container_start', e instanceof Error ? e.message : String(e));
      }
      const pf = await preflight({ container, infra, mode: req.mode, specEnv: spec.env, secretEnv: spec.secretEnv, imageEnvNames: await imageEnvNames(image), hostEnv: req.hostEnv, deniedHosts: req.hooks?.deniedHosts });
      checks = pf.checks;
      writer.writeJson('preflight.json', pf);
      if (!pf.ok) throw new HarnessError('isolation_preflight', 'failed: ' + pf.checks.filter((c) => !c.ok).map((c) => c.name).join('; '));

      const promptDir = mkdtempSync(path.join(tmpdir(), 'pilot-prompt-'));
      tmpDirs.push(promptDir);
      writeFileSync(path.join(promptDir, 'prompt.md'), PROMPT_TEMPLATE(t.ticketText));
      const byDir = new Map<string, { hostPath: string; name: string }[]>();
      for (const f of [...spec.files, { hostPath: path.join(promptDir, 'prompt.md'), containerPath: '/opt/pilot-agent/prompt.md' }]) {
        const d = path.dirname(f.containerPath);
        byDir.set(d, [...(byDir.get(d) ?? []), { hostPath: f.hostPath, name: path.basename(f.containerPath) }]);
      }
      for (const [d, files] of byDir) await container.stageDir(files, d);

      preflightProxyEntries = (await infra.proxyLog()).entries.length;
      const out = writer.appendStream('transcript.jsonl');
      const errS = writer.appendStream('agent.stderr.log');
      const started = Date.now();
      const timeoutMs = (req.agentTimeoutSec ?? cfg.timeoutSec) * 1000;
      const r = await container.exec(spec.argv, {
        env: secrets,
        cwd: '/work',
        timeoutMs,
        onStdout: (s) => out.write(s),
        onStderr: (s) => errS.write(s),
      });
      out.end();
      errS.end();
      agentMs = Date.now() - started;
      stdout = r.stdout;
      stderr = r.stderr;
      agentExit = r.code;
      timedOut = r.timedOut;
      if (r.truncated) throw new HarnessError('watchdog', 'agent output exceeded the capture limit, so the transcript is incomplete and cannot be classified');

      const log = await infra.proxyLog();
      // Entries before this point are the preflight's own probes, not the agent's traffic.
      proxyEntries = log.entries.slice(preflightProxyEntries);
      proxyRaw = log.raw;
      writer.writeText('preflight.proxy.log', proxyLogText(log.entries.slice(0, preflightProxyEntries)));
      attached = await container.networks();
      await container.kill();

      tree = await extractTree(container, await objectsDirOf(t.repoPath), cfg.image.ignore, req.lock.baseTree);
      const entries = await diffEntries(tree.gitRoot, req.lock.baseTree, tree.tree);
      changedPaths = entries.map((e) => e.path);
      deletedPaths = entries.filter((e) => e.status === 'D').map((e) => e.path);
      noChanges = entries.length === 0;
      const san = sanitize(entries, { testGlobs: [...cfg.tests.baseFiles, ...cfg.tests.targetFiles], protectedGlobs: cfg.protectedPaths });
      dropped = san.dropped;
      testChanges = await classifyTestChanges(tree.gitRoot, req.lock.baseTree, tree.tree, entries, dropped);
      // Evidence only: the grader never sees this patch.
      const testPaths = dropped.filter((d) => d.reason === 'test-file').map((d) => d.path);
      agentTestsPatch = await buildPatch(tree.gitRoot, req.lock.baseTree, entries, testPaths);
      if (Buffer.byteLength(agentTestsPatch) > cfg.maxPatchBytes) agentTestsPatch = '';
      patchText = await buildPatch(tree.gitRoot, req.lock.baseTree, entries, san.kept);
      referencePatch = (await mustOk(git(['diff', '--binary', '--no-renames', req.lock.baseCommit, req.lock.fixCommit], { cwd: t.repoPath }), 'reference diff')).stdout;

      if (Buffer.byteLength(patchText) > cfg.maxPatchBytes) {
        gradeResult = { summary: { noChanges: false, badPatch: true, target: { passed: false, loadError: false }, regression: { passed: false, failing: [], missing: [] } }, regression: { ran: false, files: [], results: {}, logs: '' }, target: { ran: false, files: [], results: {}, logs: '' }, patchApplyLog: `patch is ${Buffer.byteLength(patchText)} bytes, over the ${cfg.maxPatchBytes} byte limit`, durationMs: 0 };
        patchText = '';
      } else if (noChanges) {
        gradeResult = null;
      } else {
        const targetFiles = (await mustOk(git(['ls-tree', '-r', '--name-only', '-z', req.lock.fixCommit], { cwd: t.repoPath }), 'ls-tree')).stdout.split('\0').filter(Boolean);
        const { matchesAny } = await import('./glob.js');
        fixTestDir = await stageFixTests(t.repoPath, req.lock.fixCommit, targetFiles.filter((f) => matchesAny(f, cfg.tests.targetFiles)));
        gradeResult = await grade({ task: cfg, lock: req.lock, imageTag: req.imageTag, runId: id, patch: patchText, fixTestDir });
      }
    }
  } catch (e) {
    if (e instanceof HarnessError) harnessFailure = { stage: e.stage, cause: e.message };
    else harnessFailure = { stage: container ? 'grader' : 'container_start', cause: e instanceof Error ? e.message : String(e) };
  } finally {
    // The agent endpoint must be gone before the network can be removed.
    await Promise.allSettled([container?.remove()]);
    await Promise.allSettled([infra?.stop()]);
    tree?.cleanup();
    if (fixTestDir) rmSync(fixTestDir, { recursive: true, force: true });
    for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
  }

  // Information only. Runs after grading in its own containers; nothing below reads it except the evidence writer.
  let differential: DifferentialReport | null = null;
  let differentialResult: VariantReport | null = null;
  if (!harnessFailure && patchText && referencePatch && !req.hooks?.skipDifferential) {
    try {
      const d = loadDifferential(t);
      if (d) {
        differential = await runDifferential({ task: t, differential: d, imageTag: req.imageTag, runId: id, referencePatch, variants: [{ id: 'patched', patch: patchText }] });
        differentialResult = differential.variants.patched ?? null;
      }
    } catch (e) {
      differentialResult = { status: 'check_error', error: e instanceof Error ? e.message : String(e) };
    }
  }

  const observation = stdout || stderr || agentExit !== null ? req.adapter.parseEvents(stdout, stderr, { code: agentExit, timedOut }) : null;
  const allowed = spec?.allowedHosts ?? [];
  const contamination: ContaminationEvidence[] = harnessFailure
    ? []
    : detectContamination({ observation, proxyLog: proxyEntries, allowedHosts: allowed, upstreamIds: [req.lock.fixCommit], attachedNetworks: attached, expectedNetworks: infra ? [infra.network] : attached });
  const tunnel = proxyEntries.some((e) => e.kind === 'connect' && e.verdict === 'allowed' && allowed.includes(e.target.replace(/:\d+$/, '')));
  const gradeSummary: GradeSummary | null = noChanges
    ? { noChanges: true, badPatch: false, target: { passed: false, loadError: false }, regression: { passed: false, failing: [], missing: [] } }
    : (gradeResult?.summary ?? null);
  const classification = classify({
    harnessFailure,
    agent: { timedOut, exitCode: agentExit },
    observation,
    pinnedModel: req.agent.model,
    tunnelToModelApi: tunnel,
    contamination,
    grade: gradeSummary,
    deniedHosts: proxyEntries.filter((e) => e.verdict === 'denied').map((e) => e.target),
  });

  // ---- evidence ----
  writer.writeText('ticket.md', t.ticketText);
  if (referencePatch) writer.writeText('reference.patch', referencePatch);
  if (!harnessFailure || patchText) {
    patchRedacted = writer.writeText('agent.patch', patchText);
    if (patchRedacted) secretInOutput = true;
  }
  if (agentTestsPatch) writer.writeText('agent.tests.patch', agentTestsPatch);
  if (differential) writer.writeJson('differential.json', differential);
  writer.writeText('proxy.log', proxyLogText(proxyEntries));
  if (gradeResult) {
    writer.writeJson('tests/regression.json', { ...gradeResult.regression, logs: undefined });
    writer.writeText('tests/regression.log', gradeResult.regression.logs);
    writer.writeJson('tests/target.json', { ...gradeResult.target, logs: undefined });
    writer.writeText('tests/target.log', gradeResult.target.logs);
    if (gradeResult.patchApplyLog) writer.writeText('tests/patch-apply.log', gradeResult.patchApplyLog);
  }
  if (registry.names.length > 0 && (writer.redactor.changed(stdout) || writer.redactor.changed(stderr))) secretInOutput = true;

  const denied = proxyEntries.filter((e) => e.verdict === 'denied');
  const buildResult = (backstopHit: boolean): Record<string, unknown> => {
    const flags = computeFlags({
      proxyDenied: denied.map((d) => ({ target: d.target })),
      tamper: testChanges.tamper.map((d) => ({ path: d.path, reason: d.reason })),
      interfaceCoupled: req.lock.interfaceCoupled,
      coarseGrading: req.lock.coarseGrading,
      flakyExcluded: req.lock.flakyDropped,
      observation,
      proof: classification.modelProof,
      patchRedacted,
      secretInOutput,
      backstopHit,
      webAttempts: webAttemptSignals(observation, allowed[0] ?? 'none.invalid'),
    });
    const refFiles = new Set((referencePatch.match(/^diff --git a\/(\S+)/gm) ?? []).map((l) => l.replace(/^diff --git a\//, '')));
    return {
      schema: RESULT_SCHEMA,
      outcome: classification.outcome,
      reason: classification.reason,
      reasons: classification.reasons,
      gradedAt: classification.gradedAt,
      wouldHavePassed: classification.wouldHavePassed,
      flags,
      task: { id: cfg.id, lockHash: sha256(JSON.stringify(req.lock)) },
      agent: { id: req.agent.id, adapter: req.agent.adapter, pinnedModel: req.agent.model, effort: req.agent.effort ?? null },
      attempt: req.attempt,
      target: gradeSummary ? { passed: gradeSummary.target.passed, expected: req.lock.f2p.length, loadError: gradeSummary.target.loadError } : null,
      regression: gradeSummary ? { passed: gradeSummary.regression.passed, expected: req.lock.p2p.length, failing: gradeSummary.regression.failing, missing: gradeSummary.regression.missing } : null,
      models: { pinned: req.agent.model, seen: observation?.models ?? [], mainLoop: observation?.mainLoop ?? null },
      timing: { agentMs, gradingMs: gradeResult?.durationMs ?? 0 },
      claim: observation?.claim ?? null,
      contamination,
      network: { denied: denied.map((d) => ({ target: d.target, reason: d.reason })), attachedNetworks: attached },
      permissionDenials: observation?.permissionDenials ?? [],
      rejectedToolCalls: observation?.rejectedToolCalls ?? [],
      tamper: testChanges.tamper,
      agentTests: { added: testChanges.added, appended: testChanges.appended, edited: testChanges.edited, deleted: testChanges.deleted },
      preflight: { ok: checks.length > 0 && checks.every((c) => c.ok), failed: checks.filter((c) => !c.ok).map((c) => c.name) },
      riskSignals: {
        filesChanged: changedPaths.length,
        filesOutsideReference: changedPaths.filter((p) => !refFiles.has(p)),
        deletions: deletedPaths.length,
        agentWroteTests: testChanges.added.length + testChanges.appended.length + testChanges.edited.length > 0,
        patchBytes: Buffer.byteLength(patchText),
        referencePatchBytes: Buffer.byteLength(referencePatch),
      },
      parity: { capabilities: req.capabilities, projectContextFiles: 'off', argv: spec?.argv ?? null },
      reproduction: { imageTag: req.imageTag, baseTree: req.lock.baseTree, harnessVersion: HARNESS_VERSION, taskHash: t.hash },
      humanBaseline: cfg.humanBaseline ?? null,
      review: null,
      differential: differentialResult,
    };
  };
  writer.writeJson('result.json', buildResult(false));
  const hits = writer.backstopScan();
  let backstopHit = false;
  if (hits.length > 0) {
    backstopHit = true;
    console.error(`WARNING: redaction backstop found ${hits.length} registered secret value(s) in the bundle; scrubbing`);
    for (const h of new Set(hits.map((x) => x.file))) writer.scrubFile(h);
  }
  const result = buildResult(backstopHit);
  writer.writeJson('result.json', result);

  return { dir, classification, flags: result.flags as string[], result, grade: gradeResult, observation };
}
