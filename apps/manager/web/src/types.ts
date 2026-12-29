/** The API contract as the dashboard sees it (mirrors server/store.ts and the agent types). */
export type RunStatus =
  'queued' | 'running' | 'awaiting_approval' | 'completed' | 'failed' | 'rejected' | 'cancelled';

export type TaskSource = { kind: 'jira'; issue: string } | { kind: 'text'; text: string };

export interface RunOptions {
  baseBranch?: string;
  checks?: string[];
  onCheckFailure?: 'draft' | 'block';
  requireApproval?: boolean;
  draftPr?: boolean;
  dryRun?: boolean;
  maxFixAttempts?: number;
}

export interface ReviewRequest {
  kind: 'review';
  branch: string;
  diffStat: string;
  summary: string;
  checks?: { name: string; passed: boolean }[];
}

export interface Run {
  id: string;
  title: string;
  repo: string;
  input: { repo: string; task: TaskSource; options?: RunOptions };
  status: RunStatus;
  phase?: string;
  prUrl?: string;
  branch?: string;
  error?: string;
  costUsd: number;
  turns: number;
  review?: ReviewRequest;
  showcase: boolean;
  /** 'viewer' for showcase runs a public-demo visitor didn't start. */
  access: 'owner' | 'viewer';
  createdAt: string;
  updatedAt: string;
}

export interface RunEvent {
  id: number;
  runId: string;
  at: string;
  type: 'phase' | 'log' | 'tool' | 'claude' | 'error';
  phase?: string;
  message: string;
}

export interface Access {
  anthropicApiKey?: string;
  githubToken?: string;
  jiraEmail?: string;
  jiraApiToken?: string;
  jiraBaseUrl?: string;
}

export interface ServerInfo {
  mode: 'demo' | 'private';
  role: 'admin' | 'visitor';
  limits?: { runsPerHour: number; maxRunMinutes: number; reviewTimeoutMinutes: number };
  defaults: { anthropic: boolean; github: boolean; jira: boolean; model: string };
  concurrency: { active: number; queued: number; max: number };
}

export type Decision =
  | { action: 'approve' }
  | { action: 'reject'; comment?: string }
  | { action: 'revise'; comment: string };
