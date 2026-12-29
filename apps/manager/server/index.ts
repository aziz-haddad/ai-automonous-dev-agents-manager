import { mkdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createDefaultDeps,
  createDevAgentGraph,
  DEFAULT_MODEL,
  envCredentials,
  loadDotEnv,
} from '@devagents/agent';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { RunManager } from './runManager.js';
import { SecretStore } from './secrets.js';
import { RunStore } from './store.js';

loadDotEnv();
const config = loadConfig();
mkdirSync(config.dataDir, { recursive: true });
const workspaceRoot = path.join(config.dataDir, 'workspaces');

const defaults = envCredentials();
const secrets = new SecretStore(defaults);
const store = new RunStore(path.join(config.dataDir, 'runs.db'));
const model = process.env.CLAUDE_MODEL ?? DEFAULT_MODEL;
const graph = createDevAgentGraph(
  createDefaultDeps({
    credentials: (runId) => secrets.resolve(runId),
    workspaceRoot,
    model,
    claude: {
      maxBudgetUsd: process.env.MAX_BUDGET_USD ? Number(process.env.MAX_BUDGET_USD) : undefined,
    },
  }),
  SqliteSaver.fromConnString(path.join(config.dataDir, 'checkpoints.db')),
);

const manager = new RunManager({
  graph,
  store,
  secrets,
  maxConcurrentRuns: config.maxConcurrentRuns,
  workspaceRoot,
  keepWorkspaces: config.keepWorkspaces,
  maxRunMs: config.publicDemo && config.publicDemo.maxRunMinutes * 60_000,
  reviewTimeoutMs: config.publicDemo && config.publicDemo.reviewTimeoutMinutes * 60_000,
});

const app = createApp({
  manager,
  store,
  managerToken: config.managerToken,
  secureCookies: config.production,
  publicDemo: config.publicDemo,
  defaults: {
    anthropic: Boolean(
      defaults.anthropicApiKey ||
        process.env.ANTHROPIC_AUTH_TOKEN ||
        process.env.CLAUDE_CODE_OAUTH_TOKEN,
    ),
    github: Boolean(defaults.githubToken),
    jira: Boolean(defaults.jira),
    model,
  },
});

// In production the built dashboard is served from the same origin as the API.
const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dist-web');
app.use('/*', serveStatic({ root: path.relative(process.cwd(), webRoot) }));
app.get('*', async (c) => {
  try {
    return c.html(await readFile(path.join(webRoot, 'index.html'), 'utf8'));
  } catch {
    return c.text('Dashboard not built. Run `npm run dev` and open http://localhost:5173', 404);
  }
});

manager.recover();
if (config.publicDemo) setInterval(() => manager.expireStaleReviews(), 60_000).unref();
serve({ fetch: app.fetch, port: config.port }, ({ port }) => {
  console.log(
    `Dev agents manager on http://localhost:${port} (max ${config.maxConcurrentRuns} concurrent runs)`,
  );
  if (!config.managerToken) console.warn('MANAGER_TOKEN is not set: the API is open (dev only).');
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    // Runs in progress resume from their last checkpoint on the next boot.
    store.close();
    process.exit(0);
  });
}
