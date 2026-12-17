import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    exclude: ['**/*.docker.test.ts', '**/*.real-cli.test.ts', 'node_modules/**'],
    globalSetup: ['test/helpers/guard-global.ts'],
    setupFiles: ['test/helpers/guard-setup.ts'],
    testTimeout: 30_000,
  },
});
