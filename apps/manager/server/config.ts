import path from 'node:path';

export interface ManagerConfig {
  port: number;
  dataDir: string;
  /** Login token for the dashboard and API. Required in production. */
  managerToken?: string;
  maxConcurrentRuns: number;
  keepWorkspaces: boolean;
  production: boolean;
  /** PUBLIC_DEMO=true: open to anyone with their own keys; MANAGER_TOKEN unlocks admin. */
  publicDemo?: { runsPerHour: number; maxRunMinutes: number; reviewTimeoutMinutes: number };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ManagerConfig {
  const production = env.NODE_ENV === 'production';
  const managerToken = env.MANAGER_TOKEN || undefined;
  if (production && (!managerToken || managerToken.length < 16)) {
    throw new Error('MANAGER_TOKEN (16+ characters) is required when NODE_ENV=production.');
  }
  return {
    port: Number(env.PORT ?? 8080),
    dataDir: path.resolve(env.DATA_DIR ?? './data'),
    managerToken,
    maxConcurrentRuns: Math.max(1, Number(env.MAX_CONCURRENT_RUNS ?? 3)),
    keepWorkspaces: env.KEEP_WORKSPACES === 'true',
    production,
    publicDemo:
      env.PUBLIC_DEMO === 'true'
        ? {
            runsPerHour: Number(env.DEMO_RUNS_PER_HOUR ?? 3),
            maxRunMinutes: Number(env.DEMO_MAX_RUN_MINUTES ?? 30),
            reviewTimeoutMinutes: Number(env.DEMO_REVIEW_TIMEOUT_MINUTES ?? 60),
          }
        : undefined,
  };
}
