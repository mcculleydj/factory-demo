import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DroidAdapter, droidTools } from '../../src/agents/droid.js';

const fx = (n: string) => readFileSync(path.resolve(__dirname, '../fixtures/stage0', n), 'utf8');
const caps = { read: true, edit: true, shell: true, web: false, mcp: false, subagents: false } as const;
const build = (over: Partial<Parameters<DroidAdapter['buildCommand']>[0]> = {}) =>
  new DroidAdapter().buildCommand({ model: 'claude-x', capabilities: caps, promptPath: '/opt/pilot-agent/prompt.md', extraArgs: [], mode: 'real', ...over });

const init = (model: string) => JSON.stringify({ type: 'system', subtype: 'init', model });
const completion = (byModel: Record<string, object>, extra: object = {}) =>
  JSON.stringify({ type: 'completion', finalText: 'ok', usage: { by_model: byModel }, tool_call_counts: {}, ...extra });
const entry = { input_tokens: 10, output_tokens: 5, factory_credits: 0.5, model_calls: 2 };

describe('droid adapter: no model response', () => {
  const zero = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, factory_credits: 0, thinking_tokens: 0, by_model: {} };
  const loopErr = JSON.stringify({ type: 'error', source: 'agent_loop', message: 'Your request to the LLM failed due to network issues. Please try again later.', error_code: 'network_error' });
  const cliErr = (over: object = {}) => JSON.stringify({ type: 'error', source: 'cli', message: 'Your request to the LLM failed due to network issues. Please try again later.', error_code: 'network_error', turnAssistantMessageCount: 0, usage: zero, tool_call_counts: {}, completion_reason: 'model_provider_unreachable', ...over });
  it('reads the evidence-shaped run (init, then network_error with zero tokens) as no model response', () => {
    const o = new DroidAdapter().parseEvents([init('claude-x'), loopErr, cliErr()].join('\n'), '', { code: 1, timedOut: false });
    expect(o.completed).toBe(false);
    expect(o.noModelResponse).toEqual({ cause: 'model_provider_unreachable (network_error)' });
  });
  it('reads an auth_error the same way', () => {
    const o = new DroidAdapter().parseEvents([init('claude-x'), cliErr({ error_code: 'auth_error', completion_reason: 'auth_error' })].join('\n'), '', { code: 1, timedOut: false });
    expect(o.noModelResponse).toEqual({ cause: 'auth_error' });
  });
  it('does not when tokens were used or assistant turns happened', () => {
    const used = { ...zero, input_tokens: 40, by_model: { 'claude-x': { input_tokens: 40 } } };
    expect(new DroidAdapter().parseEvents([init('claude-x'), cliErr({ usage: used })].join('\n'), '', { code: 1, timedOut: false }).noModelResponse).toBeUndefined();
    expect(new DroidAdapter().parseEvents([init('claude-x'), cliErr({ turnAssistantMessageCount: 3 })].join('\n'), '', { code: 1, timedOut: false }).noModelResponse).toBeUndefined();
  });
});

describe('droid adapter: buildCommand', () => {
  it('sets permission, tool and context flags explicitly and keeps credentials out of argv', () => {
    const c = build({ effort: 'high' });
    expect(c.argv).toEqual([
      'droid', 'exec', '-m', 'claude-x', '-r', 'high', '--skip-permissions-unsafe',
      '--only-tools', 'Read,Glob,Grep,LS,Create,Edit,Execute',
      '--require-folder-trust', '--no-telemetry', '--no-cloud-sync', '-o', 'stream-json', '--cwd', '/work', '-f', '/opt/pilot-agent/prompt.md',
    ]);
    expect(c.secretEnv).toEqual(['FACTORY_API_KEY']);
    expect(c.allowedHosts).toEqual(['api.factory.ai', 'prem.factory.ai']);
    expect(Object.keys(c.env).some((k) => k.startsWith('FACTORY_API_BASE_URL'))).toBe(false);
  });
  it('maps capabilities to the offered tool list', () => {
    expect(droidTools({ read: true, edit: false, shell: false })).toEqual(['Read', 'Glob', 'Grep', 'LS']);
    expect(build({ capabilities: { ...caps, shell: false } }).argv.join(' ')).not.toContain('Execute');
  });
  it('only smoke mode sets FACTORY_API_BASE_URL, and it needs options', () => {
    expect(() => build({ mode: 'smoke' })).toThrow(/smoke/);
    const a = new DroidAdapter({ smoke: { baseUrl: 'http://stub:8080', host: 'stub', settingsPath: '/opt/s.json' } });
    const c = a.buildCommand({ model: 'custom:stub', capabilities: caps, promptPath: '/p', extraArgs: [], mode: 'smoke' });
    expect(c.env).toEqual({ FACTORY_API_BASE_URL: 'http://stub:8080' });
    expect(c.argv).toContain('--settings');
    expect(c.allowedHosts).toEqual(['stub']);
  });
});

describe('droid adapter: parseEvents on Stage 0 fixtures', () => {
  const a = new DroidAdapter();
  it('parses the success stream', () => {
    const o = a.parseEvents(fx('droid-success.jsonl'), '', { code: 0, timedOut: false });
    expect(o.completed).toBe(true);
    expect(o.claim).toBe('All done.');
    expect(o.mainLoop).toEqual({ models: ['custom:stub'], proof: 'complete' });
    expect(o.models).toEqual([{ id: 'custom:stub', role: 'main', inputTokens: 500, outputTokens: 100, credits: 0, calls: 5 }]);
    expect(o.toolEvents.map((t) => t.name)).toEqual(['Create', 'Execute', 'Execute', 'Execute']);
    expect(o.toolEvents[0]!.isError).toBe(false);
    expect(o.permissionDenials).toEqual([]);
    expect(o.truncatedLastLine).toBe(false);
  });
  it('records isError tool results without calling them permission denials', () => {
    const o = a.parseEvents(fx('droid-default-autonomy.jsonl'), '');
    expect(o.toolEvents[0]!.isError).toBe(true);
    expect(o.toolEvents[0]!.output).toContain('No such file');
    expect(o.permissionDenials).toEqual([]);
  });
});

describe('droid adapter: contradictory final model usage', () => {
  const a = new DroidAdapter();
  it('init on the pinned model but usage only on another model is not proven', () => {
    const o = a.parseEvents([init('pinned'), completion({ other: entry })].join('\n'), '', { code: 0, timedOut: false });
    expect(o.mainLoop.proof).toBe('ambiguous');
    // both listed so a classifier comparing with the pinned model cannot pass on the init event alone
    expect(o.mainLoop.models).toEqual(['pinned', 'other']);
    expect(o.models.map((m) => m.id)).toEqual(['other']);
  });
  it('init on the pinned model with a second model in usage is ambiguous with nothing attributed', () => {
    const o = a.parseEvents([init('pinned'), completion({ pinned: entry, other: entry })].join('\n'), '');
    expect(o.mainLoop).toEqual({ models: [], proof: 'ambiguous' });
    expect(o.models.every((m) => m.role === 'unknown')).toBe(true);
  });
  it('a killed run without completion is only partially proven and never complete', () => {
    const o = a.parseEvents(init('pinned') + '\n', '', { code: null, signal: 'SIGKILL', timedOut: true });
    expect(o.completed).toBe(false);
    expect(o.mainLoop).toEqual({ models: ['pinned'], proof: 'partial' });
  });
  it('a truncated final line is flagged and the completion event is not invented', () => {
    const o = a.parseEvents(init('pinned') + '\n{"type":"completion","usa', '', { code: null, signal: 'SIGKILL', timedOut: true });
    expect(o.truncatedLastLine).toBe(true);
    expect(o.completed).toBe(false);
    expect(o.mainLoop.proof).toBe('partial');
  });
  it('a completed run with no usage entries has only the init model as evidence', () => {
    const o = a.parseEvents([init('pinned'), completion({})].join('\n'), '');
    expect(o.mainLoop).toEqual({ models: ['pinned'], proof: 'partial' });
  });
});

describe('droid adapter: refusals', () => {
  it('reads tool_call_counts.refused and marks out-of-spec tools', () => {
    const out = [init('m'), completion({ m: entry }, { tool_call_counts: { Edit: { calls: 2, failed: 0, refused: 2 }, WebSearch: { calls: 1, failed: 0, refused: 1 }, Read: { calls: 3, failed: 0, refused: 0 } } })].join('\n');
    const o = new DroidAdapter().parseEvents(out, '');
    expect(o.permissionDenials).toEqual([
      { tool: 'Edit', inSpec: true }, { tool: 'Edit', inSpec: true }, { tool: 'WebSearch', inSpec: false },
    ]);
  });
});

describe('droid adapter: rejected-arguments calls vs denials', () => {
  const call = (id: string, tool: string) => JSON.stringify({ type: 'tool_call', id, toolId: tool, toolName: tool, parameters: {} });
  const err = (id: string, tool: string, message: string) => JSON.stringify({ type: 'tool_result', id, toolId: tool, isError: true, error: { type: 'tool_error', message } });
  const rejectedMsg = 'Error: Tool call rejected, nothing was run: its arguments (56 characters) were complete but not valid JSON. Re-send the call.';
  const counts = (n: Record<string, number>) => ({ tool_call_counts: Object.fromEntries(Object.entries(n).map(([k, v]) => [k, { calls: v, failed: 0, refused: v }])) });

  it('a refused call whose result is a rejected-arguments error is recorded, not a denial', () => {
    const out = [init('m'), call('a', 'Read'), err('a', 'Read', rejectedMsg), completion({ m: entry }, counts({ Read: 1 }))].join('\n');
    const o = new DroidAdapter().parseEvents(out, '');
    expect(o.permissionDenials).toEqual([]);
    expect(o.rejectedToolCalls).toEqual([{ tool: 'Read', message: expect.stringContaining('Tool call rejected, nothing was run') }]);
  });
  it('a refused call with any other error text stays an in-spec denial', () => {
    const out = [init('m'), call('a', 'Edit'), err('a', 'Edit', 'Error: permission denied by policy'), completion({ m: entry }, counts({ Edit: 1 }))].join('\n');
    const o = new DroidAdapter().parseEvents(out, '');
    expect(o.permissionDenials).toEqual([{ tool: 'Edit', inSpec: true }]);
    expect(o.rejectedToolCalls).toEqual([]);
  });
  it('only as many refusals are excused as there are rejected results; the rest stay denials', () => {
    const out = [init('m'), call('a', 'Read'), err('a', 'Read', rejectedMsg), completion({ m: entry }, counts({ Read: 2 }))].join('\n');
    expect(new DroidAdapter().parseEvents(out, '').permissionDenials).toEqual([{ tool: 'Read', inSpec: true }]);
  });
  it('a rejected result for one tool does not excuse a refusal of another', () => {
    const out = [init('m'), call('a', 'Read'), err('a', 'Read', rejectedMsg), completion({ m: entry }, counts({ Read: 1, Edit: 1 }))].join('\n');
    expect(new DroidAdapter().parseEvents(out, '').permissionDenials).toEqual([{ tool: 'Edit', inSpec: true }]);
  });
});
