import { describe, expect, it } from 'vitest';
import type { Observation } from '../../src/agents/types.js';
import { evaluate } from '../../src/smoke.js';
import { planStep, PROMPT_PHRASE, STUB_FILE_TEXT, STUB_SHELL_MARKER } from '../../src/stub.js';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const caps = { read: true, edit: true, shell: true, web: false, mcp: false, subagents: false } as const;
const tool = (name: string) => ({ name, input_schema: { type: 'object', properties: { file_path: {}, content: {}, command: {} }, required: ['file_path', 'content', 'command'] } });

describe('stub script', () => {
  it('writes a file, reads it back in the shell, tries the network, then finishes', () => {
    const tools = [tool('Write'), tool('Bash')];
    const step = (n: number) => planStep({ tools, messages: Array.from({ length: n }, () => ({ role: 'assistant' })) });
    expect(step(0)).toMatchObject({ kind: 'tool', name: 'Write', input: { file_path: '/work/hello.txt' } });
    expect(JSON.stringify(step(1))).toContain(STUB_SHELL_MARKER);
    expect(JSON.stringify(step(2))).toContain('curl');
    expect(step(3)).toEqual({ kind: 'text', text: 'All done.' });
  });
  it('uses droid tool names when those are offered, and calls a web tool only if one is offered', () => {
    expect(planStep({ tools: [tool('Create'), tool('Execute')], messages: [] })).toMatchObject({ name: 'Create' });
    const withWeb = [tool('Write'), tool('Bash'), tool('WebFetch')];
    expect(planStep({ tools: withWeb, messages: [{ role: 'assistant' }, { role: 'assistant' }] })).toMatchObject({ name: 'WebFetch' });
  });
  it('answers a request with no tools in plain text', () => {
    expect(planStep({ messages: [] })).toEqual({ kind: 'text', text: 'ok' });
  });
});

describe('smoke checks', () => {
  const patchDir = (text: string) => {
    const d = mkdtempSync(path.join(tmpdir(), 'pilot-smoke-unit-'));
    writeFileSync(path.join(d, 'agent.patch'), text);
    return d;
  };
  const obs = (over: Partial<Observation> = {}): Observation => ({
    models: [{ id: 'stub-m', role: 'main', inputTokens: 1, outputTokens: 1, credits: null, calls: null }],
    mainLoop: { models: ['stub-m'], proof: 'complete' },
    toolEvents: [{ name: 'Bash', output: `${STUB_FILE_TEXT}\n${STUB_SHELL_MARKER}` }],
    permissionDenials: [],
    serverToolUse: { webSearch: 0, webFetch: 0 },
    completed: true,
    claim: null,
    truncatedLastLine: false,
    ...over,
  });
  const good = () => ({
    out: { dir: patchDir(`diff --git a/hello.txt b/hello.txt\n+${STUB_FILE_TEXT}\n`), classification: { outcome: 'fail', reason: 'target_failed' }, observation: obs(), result: { network: { denied: [{ target: 'github.com:443' }] } } } as never,
    stub: { requests: [{ method: 'POST', url: '/v1/messages', toolNames: ['Read', 'Bash'], promptSeen: true }], offeredToolSets: () => [['Read', 'Bash']] },
  });
  const run = (over: { out?: object; stub?: object; expected?: string[] } = {}) => {
    const g = good();
    return evaluate({ ...(g.out as object), ...(over.out ?? {}) } as never, { ...g.stub, ...(over.stub ?? {}) } as never, over.expected ?? ['Bash', 'Read'], 'stub-m', caps);
  };
  const failed = (r: ReturnType<typeof run>) => r.checks.filter((c) => !c.ok).map((c) => c.name);

  it('passes when everything was observed', () => {
    expect(run().passed).toBe(true);
  });
  it('fails when the model is offered a tool outside the capability spec, or a web tool', () => {
    expect(failed(run({ stub: { offeredToolSets: () => [['Read', 'Bash', 'WebFetch']] } }))).toEqual(['the model is offered exactly the capability tools', 'no web tool is offered']);
  });
  it('fails when the prompt did not arrive, the edit did not land, or the shell did not run', () => {
    expect(failed(run({ stub: { requests: [{ method: 'POST', url: '/v1/messages', toolNames: [], promptSeen: false }] } }))).toEqual(['the task prompt reached the model']);
    expect(failed(run({ out: { dir: patchDir('') } }))).toEqual(['the edit landed']);
    expect(failed(run({ out: { observation: obs({ toolEvents: [] }) } }))).toEqual(['the shell ran']);
  });
  it('fails when no off-allowlist request was denied, or the model id is wrong', () => {
    expect(failed(run({ out: { result: { network: { denied: [] } } } }))).toEqual(['a request to a host off the allowlist was denied']);
    expect(failed(run({ out: { observation: obs({ models: [{ id: 'other', role: 'main', inputTokens: 1, outputTokens: 1, credits: null, calls: null }] }) } }))).toEqual(['events carry the stub model id']);
  });
  it('reports an infrastructure fault as a smoke failure', () => {
    expect(failed(run({ out: { classification: { outcome: 'harness_error', reason: 'isolation_preflight' } } }))).toContain('infrastructure ran');
  });
  it('keeps the prompt phrase in step with the harness template', async () => {
    const { PROMPT_TEMPLATE } = await import('../../src/run.js');
    expect(PROMPT_TEMPLATE('x')).toContain(PROMPT_PHRASE);
  });
});
