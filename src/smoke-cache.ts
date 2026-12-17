import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { Capabilities } from './agents/types.js';
import type { AgentConfig } from './config/schema.js';
import { EvidenceWriter } from './evidence.js';
import { SecretRegistry } from './redact.js';
import { sha256, stableStringify } from './util.js';

export const SMOKE_CACHE_FILE = 'smoke-cache.json';

interface Entry {
  passed: boolean;
  at: string;
  adapter: string;
  cliVersion: string;
}

/** Hash of every setting that changes what the smoke test would observe. Agent id and training cutoff do not. */
export function smokeConfigHash(agent: Pick<AgentConfig, 'adapter' | 'model' | 'effort' | 'args'>, capabilities: Capabilities, projectContextFiles: 'off' | 'on'): string {
  return sha256(stableStringify({ adapter: agent.adapter, model: agent.model, effort: agent.effort ?? null, args: agent.args, capabilities, projectContextFiles }));
}

export const smokeKey = (adapter: string, cliVersion: string, configHash: string): string => sha256(stableStringify({ adapter, cliVersion, configHash }));

/** A pass is cached per CLI version and config hash. Only a recorded pass counts as fresh. */
export class SmokeCache {
  private constructor(
    private readonly root: string,
    private entries: Record<string, Entry>,
  ) {}

  static load(root: string): SmokeCache {
    const file = path.join(path.resolve(root), SMOKE_CACHE_FILE);
    let entries: Record<string, Entry> = {};
    try {
      if (existsSync(file)) {
        const j = JSON.parse(readFileSync(file, 'utf8')) as { entries?: Record<string, Entry> };
        if (j.entries && typeof j.entries === 'object') entries = j.entries;
      }
    } catch {
      // A damaged cache means no smoke pass is on record, so a suite run is refused until smoke runs again.
    }
    return new SmokeCache(root, entries);
  }

  isFresh(key: string): boolean {
    return this.entries[key]?.passed === true;
  }

  record(key: string, e: Omit<Entry, 'at'> & { at?: string }): void {
    this.entries[key] = { ...e, at: e.at ?? new Date().toISOString() };
    new EvidenceWriter(this.root, new SecretRegistry()).writeJson(SMOKE_CACHE_FILE, { schema: 1, entries: this.entries });
  }
}
