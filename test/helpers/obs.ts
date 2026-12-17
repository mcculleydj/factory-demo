import type { Observation } from '../../src/agents/types.js';

export const PINNED = 'model-pinned';

export function obs(over: Partial<Observation> = {}): Observation {
  return {
    models: [{ id: PINNED, role: 'main', inputTokens: 1, outputTokens: 1, credits: null, calls: 1 }],
    mainLoop: { models: [PINNED], proof: 'complete' },
    toolEvents: [],
    permissionDenials: [],
    serverToolUse: { webSearch: 0, webFetch: 0 },
    completed: true,
    claim: null,
    truncatedLastLine: false,
    ...over,
  };
}
