import { defineConfig } from 'vitest/config';

// Real droid and claude CLIs against the local stub model, dummy credentials only. Run by hand: npm run test:real-cli
export default defineConfig({
  test: {
    include: ['test/real-cli/**/*.real-cli.test.ts'],
    fileParallelism: false,
    testTimeout: 600_000,
    hookTimeout: 600_000,
  },
});
