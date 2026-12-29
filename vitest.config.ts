import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      { test: { name: 'agent', root: 'packages/agent', environment: 'node' } },
      {
        resolve: { conditions: ['development'] },
        ssr: { resolve: { conditions: ['development'] } },
        test: { name: 'manager', root: 'apps/manager', include: ['server/**/*.test.ts'] },
      },
    ],
    coverage: {
      provider: 'v8',
      include: ['packages/agent/src/**/*.ts', 'apps/manager/server/**/*.ts'],
      // Entry points and process wiring are exercised by the smoke run, not unit tests.
      exclude: ['**/*.test.ts', '**/cli.ts', '**/index.ts', '**/defaults.ts', '**/testing/**'],
      thresholds: { statements: 85, branches: 70, functions: 85, lines: 85 },
    },
  },
});
