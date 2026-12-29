/** Where the task comes from: a Jira issue (key or browse URL) or a free-text specification. */
export type TaskSource = { kind: 'jira'; issue: string } | { kind: 'text'; text: string };

/** The normalised task the agent works on, whatever its source. */
export interface Ticket {
  id: string;
  title: string;
  description: string;
  url?: string;
  source: TaskSource['kind'];
}

export interface RepoRef {
  owner: string;
  name: string;
}

/** Per-run options. Everything here is persisted, so it must never hold secrets. */
export interface RunOptions {
  baseBranch?: string;
  /**
   * Commands the validate node runs before anything is pushed, e.g. `["npm ci", "npm test"]`.
   * When omitted the checks are detected from the repo (install + lint/typecheck/test scripts).
   * Pass an empty array to skip validation.
   */
  checks?: string[];
  /** When checks still fail after the fix attempts: open a draft PR (default) or don't push. */
  onCheckFailure?: 'draft' | 'block';
  /** Pause before pushing so a human can approve, request changes or reject in the dashboard. */
  requireApproval?: boolean;
  draftPr?: boolean;
  /** Skip push and PR creation (handy for local demos). */
  dryRun?: boolean;
  maxFixAttempts?: number;
}

export interface RunInput {
  repo: string;
  task: TaskSource;
  options?: RunOptions;
}

/** Secrets for one run. Kept in memory only, never in graph state, checkpoints or the database. */
export interface RunCredentials {
  /** Claude API key for this run (planning + the Claude Code session). */
  anthropicApiKey?: string;
  githubToken?: string;
  jira?: { baseUrl?: string; email: string; apiToken: string };
}

export interface Plan {
  summary: string;
  steps: string[];
  branchSlug: string;
  prTitle: string;
}

export interface CheckResult {
  name: string;
  command: string;
  passed: boolean;
  /** Not run because a setup check before it failed. */
  skipped?: boolean;
  output: string;
  durationMs: number;
}

export interface Validation {
  passed: boolean;
  checks: CheckResult[];
}

export type ReviewDecision =
  | { action: 'approve' }
  | { action: 'reject'; comment?: string }
  | { action: 'revise'; comment: string };

export interface PullRequestRef {
  number: number;
  url: string;
}

export interface Usage {
  costUsd: number;
  turns: number;
}

export type RunStatus =
  'queued' | 'running' | 'awaiting_approval' | 'completed' | 'failed' | 'rejected' | 'cancelled';

/** Progress events streamed from the graph (LangGraph `custom` stream mode). */
export interface AgentEvent {
  type: 'phase' | 'log' | 'tool' | 'claude' | 'error';
  message: string;
  phase?: string;
  data?: Record<string, unknown>;
}
