import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SuiteConfig, TaskConfig, loadTask, taskHash } from '../../src/config/schema.js';

const task = {
  id: 't1',
  repo: '.',
  baseCommit: 'abcdef1',
  fixCommit: 'abcdef2',
  fixMergedAt: '2026-01-01',
  ticket: 'ticket.md',
  image: { base: 'node:22' },
  tests: { baseFiles: ['test/*.js'], targetFiles: ['test/*.js'], command: 'node --test {file}', format: 'junit' },
};

describe('config schema', () => {
  it('applies defaults', () => {
    const t = TaskConfig.parse(task);
    expect(t.image.setup).toBe('true');
    expect(t.timeoutSec).toBe(1800);
    expect(t.tests.timeoutSec).toBe(300);
  });
  it('rejects a bad id and an unknown format', () => {
    expect(TaskConfig.safeParse({ ...task, id: 'a b' }).success).toBe(false);
    expect(TaskConfig.safeParse({ ...task, tests: { ...task.tests, format: 'tap' } }).success).toBe(false);
  });
  it('rejects capability sets that enable web, mcp or sub-agents', () => {
    const suite = { agents: [{ id: 'a', adapter: 'fake', model: 'm', trainingCutoff: '2025-01-01' }], tasks: ['x'] };
    expect(SuiteConfig.safeParse(suite).success).toBe(true);
    expect(SuiteConfig.safeParse({ ...suite, capabilities: { web: true } }).success).toBe(false);
    expect(SuiteConfig.parse(suite).projectContextFiles).toBe('off');
    expect(SuiteConfig.parse(suite).repeats).toBe(1);
  });
  it('task hash changes with the ticket and the config', () => {
    const t = TaskConfig.parse(task);
    expect(taskHash(t, 'a')).not.toBe(taskHash(t, 'b'));
    expect(taskHash(t, 'a')).toBe(taskHash({ ...t }, 'a'));
    expect(taskHash(t, 'a')).not.toBe(taskHash({ ...t, fixCommit: 'abcdef3' }, 'a'));
  });
  it('loads a task from disk', () => {
    const d = mkdtempSync(path.join(tmpdir(), 'pilot-cfg-'));
    writeFileSync(path.join(d, 'task.json'), JSON.stringify(task));
    writeFileSync(path.join(d, 'ticket.md'), 'it breaks');
    const l = loadTask(path.join(d, 'task.json'));
    expect(l.ticketText).toBe('it breaks');
    expect(l.lockPath.endsWith('task.lock.json')).toBe(true);
  });
});
