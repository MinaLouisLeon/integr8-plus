import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: { '~': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  test: {
    // The release scripts' own tests run here too: they decide what the updater is offered.
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx', 'scripts/**/*.test.mjs'],
    environment: 'node',
    setupFiles: ['./src/testing/setup.ts'],
    // A test may wait up to 5 s for an element (setup.ts), so the test itself needs
    // longer than vitest's default 5 s or a busy machine fails it at the edge.
    testTimeout: 20_000,
  },
});
