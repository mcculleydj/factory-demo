import type { HarnessStage } from './outcome.js';

/** Infrastructure failed. Never an agent result. */
export class HarnessError extends Error {
  constructor(
    readonly stage: HarnessStage,
    message: string,
  ) {
    super(message);
    this.name = 'HarnessError';
  }
}
