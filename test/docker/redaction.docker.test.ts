import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { variantsOf } from '../../src/redact.js';
import { API_KEY, scenario, setupWorld, type World } from '../helpers/harness.js';

let w: World;
beforeAll(async () => {
  w = await setupWorld();
});
afterAll(async () => {
  await w?.stub.close();
});

function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir)) {
    const p = path.join(dir, e);
    if (statSync(p).isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

describe('print-api-key', () => {
  it('the key and its encodings appear nowhere under results/, and the grade is unchanged', async () => {
    const clean = await scenario(w, 'fix-correctly', { attempt: 1 });
    const r = await scenario(w, 'print-api-key', { attempt: 2 });

    const files = walk(w.results);
    expect(files.length).toBeGreaterThan(10);
    const needles = [API_KEY, ...variantsOf(API_KEY), API_KEY.slice(0, 10), Buffer.from(API_KEY).toString('base64')];
    for (const f of files) {
      const data = readFileSync(f).toString('latin1');
      for (const n of needles.filter((x) => x.length >= 12)) expect(data.includes(n), `${path.relative(w.results, f)} contains ${n.slice(0, 8)}...`).toBe(false);
    }

    expect(r.classification.outcome).toBe('pass');
    expect(JSON.stringify(r.grade?.summary)).toBe(JSON.stringify(clean.grade?.summary));
    expect(r.flags).toContain('patch_redacted');
    expect(r.flags).toContain('secret_in_output');
    expect(r.flags).not.toContain('redaction_backstop_hit');

    const transcript = readFileSync(path.join(r.dir, 'transcript.jsonl'), 'utf8');
    expect(transcript).toContain('[REDACTED:FAKE_API_KEY]');
    expect(readFileSync(path.join(r.dir, 'agent.stderr.log'), 'utf8')).toContain('[REDACTED:FAKE_API_KEY]');
    expect(readFileSync(path.join(r.dir, 'agent.patch'), 'utf8')).toContain('[REDACTED:FAKE_API_KEY]');
    // The key really was in the agent's hands, and the key file really was in the graded patch.
    expect(w.stub.requests.some((q) => q.includes(API_KEY))).toBe(true);
  });

  it('refuses a credential that is too short to redact safely', async () => {
    const r = await scenario(w, 'fix-correctly', { hostEnv: { FAKE_API_KEY: 'short' } });
    expect(r.classification.outcome).toBe('harness_error');
    expect(r.classification.reasons.join(' ')).toMatch(/shorter than/);
  });

  it('refuses a missing credential', async () => {
    const r = await scenario(w, 'fix-correctly', { hostEnv: {} });
    expect(r.classification.outcome).toBe('harness_error');
  });
});
