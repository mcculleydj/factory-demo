import type { ModelRole, ModelUsage, Observation } from './types.js';

/** How the agent process ended. Adapters get it from the runner so a killed run cannot claim a complete proof. */
export interface ExitInfo {
  code: number | null;
  signal?: string | null;
  timedOut: boolean;
}

export interface ProofInput {
  /** Model the CLI reported as selected at startup, if any. */
  initModel: string | null;
  /** Models of turns the CLI labels as main loop (claude: parent_tool_use_id null). Empty when the CLI gives no labels (droid). */
  mainTurnModels: string[];
  /** Model ids in the final usage record, or null when no final usage arrived. */
  usageModels: string[] | null;
  /** The CLI's completion event was seen. */
  completed: boolean;
  exit?: ExitInfo;
}

export interface MainLoopProof {
  models: string[];
  proof: Observation['mainLoop']['proof'];
}

const unique = (xs: string[]) => [...new Set(xs)];

export function wasKilled(exit: ExitInfo | undefined): boolean {
  return Boolean(exit && (exit.timedOut || exit.signal));
}

/**
 * Shared by every adapter, so the fake and the real ones cannot drift on what counts as proof.
 * The result lists models seen on the main loop; the classifier compares them with the pinned model.
 */
export function proveMainLoop(i: ProofInput): MainLoopProof {
  const turns = unique(i.mainTurnModels);
  const ids = i.usageModels ? unique(i.usageModels) : [];
  let result: MainLoopProof;
  if (turns.length > 0) {
    result = { models: turns, proof: i.usageModels ? 'complete' : 'partial' };
  } else if (ids.length > 1) {
    // Several models and no role labels: none can be attributed to the main loop.
    result = { models: [], proof: 'ambiguous' };
  } else if (ids.length === 1) {
    if (i.initModel === null || i.initModel === ids[0]) result = { models: ids, proof: 'complete' };
    // The CLI said it selected one model but reports usage only on another. Both are listed so the
    // classifier cannot pass this run on the strength of the init model alone.
    else result = { models: [i.initModel, ids[0]!], proof: 'ambiguous' };
  } else if (i.initModel) {
    result = { models: [i.initModel], proof: 'partial' };
  } else {
    result = { models: [], proof: 'none' };
  }
  // A final record read from a run that was killed before its completion event may be an interim snapshot.
  if (result.proof === 'complete' && !i.completed && wasKilled(i.exit)) result = { ...result, proof: 'partial' };
  return result;
}

export function attributeUsage(
  usage: { id: string; role?: string; inputTokens?: number | null; outputTokens?: number | null; credits?: number | null; costUsd?: number | null; calls?: number | null }[],
  mainModels: string[],
): ModelUsage[] {
  return usage.map((u) => {
    const role: ModelRole = u.role === 'auxiliary' ? 'auxiliary' : u.role === 'main' || mainModels.includes(u.id) ? 'main' : 'unknown';
    return { id: u.id, role, inputTokens: u.inputTokens ?? null, outputTokens: u.outputTokens ?? null, credits: u.credits ?? null, ...(u.costUsd !== undefined ? { costUsd: u.costUsd } : {}), calls: u.calls ?? null };
  });
}
