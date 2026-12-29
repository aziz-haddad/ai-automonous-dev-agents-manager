import type { CodingEngine } from './engine/claudeCode.js';
import type { Planner } from './engine/planner.js';
import type { Check } from './integrations/checks.js';
import type { WorkspaceGit } from './integrations/git.js';
import type { GitHubService } from './integrations/github.js';
import type { JiraAuth } from './integrations/jira.js';
import type { CommandResult } from './integrations/shell.js';
import type { RunCredentials, Ticket } from './types.js';

export interface TicketTracker {
  getIssue(key: string): Promise<Ticket>;
  addComment(key: string, text: string): Promise<void>;
}

/** Everything the graph talks to. Injected so tests can swap in fakes. */
export interface AgentDeps {
  planner: Planner;
  engine: CodingEngine;
  git: WorkspaceGit;
  github: GitHubService;
  jira: (auth: JiraAuth) => TicketTracker;
  runCommand: (
    command: string,
    opts: { cwd: string; timeoutMs?: number; signal?: AbortSignal },
  ) => Promise<CommandResult>;
  readOverview: (dir: string) => Promise<string>;
  detectChecks: (dir: string) => Promise<Check[]>;
  /** Secrets for a run, by run id (the LangGraph thread id). */
  credentials: (runId: string) => RunCredentials;
  workspaceRoot: string;
  defaults?: { maxFixAttempts?: number };
}
