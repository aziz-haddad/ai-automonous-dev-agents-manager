import os from 'node:os';
import path from 'node:path';
import type { AgentDeps } from './deps.js';
import { ClaudeCodeEngine, type ClaudeCodeOptions } from './engine/claudeCode.js';
import { ClaudePlanner } from './engine/planner.js';
import { detectChecks } from './integrations/checks.js';
import { SimpleWorkspaceGit } from './integrations/git.js';
import { OctokitGitHub } from './integrations/github.js';
import { JiraClient } from './integrations/jira.js';
import { readRepoOverview } from './integrations/overview.js';
import { runCommand } from './integrations/shell.js';
import type { RunCredentials } from './types.js';

export const DEFAULT_MODEL = 'claude-opus-5-5';

export interface DefaultDepsOptions {
  credentials: (runId: string) => RunCredentials;
  workspaceRoot?: string;
  model?: string;
  claude?: Partial<ClaudeCodeOptions>;
  gitIdentity?: { name: string; email: string };
}

/** Credentials from environment variables, used when a run doesn't bring its own. */
export function envCredentials(env: NodeJS.ProcessEnv = process.env): RunCredentials {
  return {
    anthropicApiKey: env.ANTHROPIC_API_KEY || undefined,
    githubToken: env.GITHUB_TOKEN || env.GH_TOKEN || undefined,
    jira:
      env.JIRA_EMAIL && env.JIRA_API_TOKEN
        ? { baseUrl: env.JIRA_BASE_URL, email: env.JIRA_EMAIL, apiToken: env.JIRA_API_TOKEN }
        : undefined,
  };
}

export function createDefaultDeps(options: DefaultDepsOptions): AgentDeps {
  const model = options.model ?? process.env.CLAUDE_MODEL ?? DEFAULT_MODEL;
  return {
    planner: new ClaudePlanner(model),
    engine: new ClaudeCodeEngine({ model, ...options.claude }),
    git: new SimpleWorkspaceGit(
      options.gitIdentity ?? {
        name: 'DevAgent',
        email: 'devagent@users.noreply.github.com',
      },
    ),
    github: new OctokitGitHub(),
    jira: (auth) => new JiraClient(auth),
    runCommand,
    readOverview: readRepoOverview,
    detectChecks,
    credentials: options.credentials,
    workspaceRoot: options.workspaceRoot ?? path.join(os.tmpdir(), 'devagent-workspaces'),
  };
}
