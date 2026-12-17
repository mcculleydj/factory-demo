import { defineConfig } from 'vitest/config';

// Docker tests share one daemon and a shared network/proxy, so files run one at a time.
export default defineConfig({
  test: {
    include: ['test/**/*.docker.test.ts'],
    fileParallelism: false,
    testTimeout: 300_000,
    hookTimeout: 600_000,
  },
});
