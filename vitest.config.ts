import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    exclude: ['**/*.docker.test.ts', '**/*.real-cli.test.ts', 'node_modules/**'],
    testTimeout: 30_000,
  },
});
