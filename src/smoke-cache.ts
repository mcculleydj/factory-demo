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

export const DEFAULT_SMOKE_MAX_AGE_DAYS = 7;
export const DAY_MS = 86_400_000;

export interface SmokeCacheOptions {
  /** A pass older than this no longer unlocks a run. */
  maxAgeMs?: number;
  now?: () => number;
}

/** A pass is cached per CLI version and config hash. Only a recorded pass that is not older than the max age counts as fresh. */
export class SmokeCache {
  private constructor(
    private readonly root: string,
    private entries: Record<string, Entry>,
    private readonly maxAgeMs: number,
    private readonly now: () => number,
  ) {}

  static load(root: string, opts: SmokeCacheOptions = {}): SmokeCache {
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
    return new SmokeCache(root, entries, opts.maxAgeMs ?? DEFAULT_SMOKE_MAX_AGE_DAYS * DAY_MS, opts.now ?? Date.now);
  }

  isFresh(key: string): boolean {
    const e = this.entries[key];
    if (e?.passed !== true) return false;
    const at = Date.parse(e.at);
    // An unreadable or future timestamp cannot show the pass is recent, so it does not count.
    if (!Number.isFinite(at)) return false;
    const age = this.now() - at;
    return age >= 0 && age <= this.maxAgeMs;
  }

  record(key: string, e: Omit<Entry, 'at'> & { at?: string }): void {
    this.entries[key] = { ...e, at: e.at ?? new Date(this.now()).toISOString() };
    new EvidenceWriter(this.root, new SecretRegistry()).writeJson(SMOKE_CACHE_FILE, { schema: 1, entries: this.entries });
  }
}
