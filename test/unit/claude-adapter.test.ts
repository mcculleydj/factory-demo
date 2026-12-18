import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ClaudeAdapter, claudeTools } from '../../src/agents/claude.js';

const fx = (n: string) => readFileSync(path.resolve(__dirname, '../fixtures/stage0', n), 'utf8');
const caps = { read: true, edit: true, shell: true, web: false, mcp: false, subagents: false } as const;
const build = (over: Partial<Parameters<ClaudeAdapter['buildCommand']>[0]> = {}) =>
  new ClaudeAdapter().buildCommand({ model: 'claude-x', capabilities: caps, promptPath: '/opt/pilot-agent/prompt.md', extraArgs: [], mode: 'real', ...over });

const turn = (model: string, parent: string | null = null) =>
  JSON.stringify({ type: 'assistant', message: { model, role: 'assistant', content: [{ type: 'text', text: 'hi' }] }, parent_tool_use_id: parent });
const init = (model: string) => JSON.stringify({ type: 'system', subtype: 'init', model });
const result = (modelUsage: Record<string, object>, extra: object = {}) =>
  JSON.stringify({ type: 'result', result: 'ok', modelUsage, permission_denials: [], usage: { server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 } }, ...extra });
const mu = { inputTokens: 10, outputTokens: 5, costUSD: 0.1 };

describe('claude adapter: no model response', () => {
  const zeroUsage = { input_tokens: 0, output_tokens: 0, server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 } };
  const failed = (extra: object) => JSON.stringify({ type: 'result', subtype: 'success', is_error: true, usage: zeroUsage, modelUsage: {}, permission_denials: [], ...extra });
  const parse = (r: string) => new ClaudeAdapter().parseEvents([init('claude-x'), r].join('\n'), '', { code: 1, timedOut: false });
  it('treats a rejected key with zero tokens as auth_error', () => {
    expect(parse(failed({ api_error_status: 401, result: 'Invalid API key' })).noModelResponse).toEqual({ cause: 'auth_error' });
  });
  it('treats a connection failure with zero tokens as model_provider_unreachable', () => {
    expect(parse(failed({ result: 'Unable to connect to API (ECONNREFUSED)' })).noModelResponse).toEqual({ cause: 'model_provider_unreachable' });
  });
  it('does not when a model turn happened or tokens were used', () => {
    const o = new ClaudeAdapter().parseEvents([init('claude-x'), turn('claude-x'), failed({ result: 'Unable to connect to API' })].join('\n'), '', { code: 1, timedOut: false });
    expect(o.noModelResponse).toBeUndefined();
    expect(parse(failed({ api_error_status: 401, result: 'x', usage: { ...zeroUsage, input_tokens: 5 } })).noModelResponse).toBeUndefined();
  });
  it('does not on a normal result', () => {
    expect(parse(result({ 'claude-x': mu })).noModelResponse).toBeUndefined();
  });
});

describe('claude adapter: buildCommand', () => {
  it('sets permission, tool and context flags explicitly and keeps credentials out of argv', () => {
    const c = build({ effort: 'high' });
    expect(c.argv).toEqual([
      'sh', '-c', 'prompt=$1; shift; exec claude "$@" < "$prompt"', 'claude-prompt', '/opt/pilot-agent/prompt.md',
      '-p', '--model', 'claude-x', '--effort', 'high', '--output-format', 'stream-json', '--verbose',
      '--dangerously-skip-permissions', '--tools', 'Read,Glob,Grep,Edit,Write,Bash', '--setting-sources', '',
    ]);
    expect(c.env).toEqual({ CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' });
    expect(c.secretEnv).toEqual(['ANTHROPIC_API_KEY']);
    expect(c.allowedHosts).toEqual(['api.anthropic.com']);
  });
  it('maps capabilities to the offered tool list', () => {
    expect(claudeTools({ read: true, edit: false, shell: false })).toEqual(['Read', 'Glob', 'Grep']);
    expect(build({ capabilities: { ...caps, shell: false } }).argv.join(' ')).not.toContain('Bash');
  });
  it('only smoke mode sets ANTHROPIC_BASE_URL, and it needs options', () => {
    expect(() => build({ mode: 'smoke' })).toThrow(/smoke/);
    const a = new ClaudeAdapter({ smoke: { baseUrl: 'http://stub:8080', host: 'stub' } });
    const c = a.buildCommand({ model: 'm', capabilities: caps, promptPath: '/p', extraArgs: [], mode: 'smoke' });
    expect(c.env.ANTHROPIC_BASE_URL).toBe('http://stub:8080');
    expect(c.allowedHosts).toEqual(['stub']);
    expect(build().env.ANTHROPIC_BASE_URL).toBeUndefined();
  });
});

describe('claude adapter: parseEvents on Stage 0 fixtures', () => {
  const a = new ClaudeAdapter();
  it('parses the success stream', () => {
    const o = a.parseEvents(fx('claude-success.jsonl'), '', { code: 0, timedOut: false });
    expect(o.completed).toBe(true);
    expect(o.mainLoop).toEqual({ models: ['claude-sonnet-4-5'], proof: 'complete' });
    expect(o.models).toEqual([{ id: 'claude-sonnet-4-5', role: 'main', inputTokens: 500, outputTokens: 100, credits: null, costUsd: 0.003, calls: null }]);
    expect(o.toolEvents.map((t) => t.name)).toEqual(['Write', 'Bash', 'Bash', 'Bash']);
    expect(o.toolEvents[1]!.output).toContain('hello from stub');
    expect(o.permissionDenials).toEqual([]);
    expect(o.serverToolUse).toEqual({ webSearch: 0, webFetch: 0 });
  });
  it('reads denials from result.permission_denials even though the run succeeded', () => {
    const o = a.parseEvents(fx('claude-permission-denied.jsonl'), '', { code: 0, timedOut: false });
    expect(o.completed).toBe(true);
    expect(o.permissionDenials.length).toBeGreaterThan(0);
    expect(o.permissionDenials.every((d) => d.inSpec)).toBe(true);
    expect(o.toolEvents.some((t) => t.isError)).toBe(true);
  });
});

describe('claude adapter: contradictory final model usage', () => {
  const a = new ClaudeAdapter();
  it('a main turn on another model alongside the pinned one is listed so the classifier can invalidate it', () => {
    const o = a.parseEvents([init('pinned'), turn('pinned'), turn('fallback'), result({ pinned: mu, fallback: mu })].join('\n'), '');
    expect(o.mainLoop.models).toEqual(['pinned', 'fallback']);
  });
  it('turns labelled pinned but final usage naming only another model is ambiguous, not complete', () => {
    const o = a.parseEvents([init('pinned'), turn('pinned'), result({ other: mu })].join('\n'), '', { code: 0, timedOut: false });
    expect(o.mainLoop.proof).toBe('ambiguous');
    expect(o.mainLoop.models).toEqual(['pinned']);
  });
  it('sub-agent turns on another model are not main-loop evidence', () => {
    const o = a.parseEvents([init('pinned'), turn('pinned'), turn('helper', 'toolu_1'), result({ pinned: mu, helper: mu })].join('\n'), '');
    expect(o.mainLoop).toEqual({ models: ['pinned'], proof: 'complete' });
    expect(o.models.find((m) => m.id === 'helper')!.role).toBe('unknown');
  });
  it('a killed run with no result event is partial, even with main turns', () => {
    const o = a.parseEvents([init('pinned'), turn('pinned')].join('\n'), '', { code: null, signal: 'SIGKILL', timedOut: true });
    expect(o.completed).toBe(false);
    expect(o.mainLoop.proof).toBe('partial');
  });
  it('a truncated final line is flagged and never completes the run', () => {
    const o = a.parseEvents([init('pinned'), turn('pinned'), '{"type":"result","modelUs'].join('\n'), '', { code: null, signal: 'SIGKILL', timedOut: true });
    expect(o.truncatedLastLine).toBe(true);
    expect(o.completed).toBe(false);
    expect(o.mainLoop.proof).toBe('partial');
  });
  it('no turns and several unlabelled usage models cannot be attributed', () => {
    const o = a.parseEvents([init('pinned'), result({ pinned: mu, other: mu })].join('\n'), '');
    expect(o.mainLoop).toEqual({ models: [], proof: 'ambiguous' });
  });
});

describe('claude adapter: server tool use and out-of-spec denials', () => {
  it('reports server-side search and fetch counters and out-of-spec denials', () => {
    const out = [init('m'), turn('m'), result({ m: mu }, { usage: { server_tool_use: { web_search_requests: 2, web_fetch_requests: 1 } }, permission_denials: [{ tool_name: 'WebFetch' }] })].join('\n');
    const o = new ClaudeAdapter().parseEvents(out, '');
    expect(o.serverToolUse).toEqual({ webSearch: 2, webFetch: 1 });
    expect(o.permissionDenials).toEqual([{ tool: 'WebFetch', inSpec: false }]);
  });
});

describe('claude adapter: invalid-input tool errors', () => {
  it('a tool result that is an input-validation error is not a permission denial', () => {
    const lines = [
      JSON.stringify({ type: 'system', subtype: 'init', model: 'm' }),
      JSON.stringify({ type: 'assistant', parent_tool_use_id: null, message: { model: 'm', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }] } }),
      JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: '<tool_use_error>InputValidationError: file_path is required</tool_use_error>' }] } }),
      JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok', permission_denials: [], modelUsage: { m: { inputTokens: 1, outputTokens: 1, costUSD: 0 } } }),
    ].join('\n');
    const o = new ClaudeAdapter().parseEvents(lines, '', { code: 0, timedOut: false });
    expect(o.permissionDenials).toEqual([]);
    expect(o.toolEvents[0]!.isError).toBe(true);
  });
});
