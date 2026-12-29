import { Annotation } from '@langchain/langgraph';
import type {
  Plan,
  PullRequestRef,
  RunInput,
  RunStatus,
  Ticket,
  Usage,
  Validation,
} from './types.js';

/** Feedback that sends the run back to Claude: a failing check or a reviewer's request. */
export interface Feedback {
  kind: 'fix' | 'revise';
  text: string;
}

const last = <T>() => Annotation<T | undefined>();

/**
 * Graph state. It is checkpointed after every node (that is what makes runs resumable), so it
 * holds no secrets: credentials are looked up per run from an in-memory store.
 */
export const AgentState = Annotation.Root({
  input: Annotation<RunInput>(),
  ticket: last<Ticket>(),
  workdir: last<string>(),
  baseBranch: last<string>(),
  branch: last<string>(),
  plan: last<Plan>(),
  summary: last<string>(),
  claudeSessionId: last<string>(),
  changedFiles: Annotation<string[]>({ reducer: (_, next) => next, default: () => [] }),
  feedback: last<Feedback | null>(),
  fixAttempts: Annotation<number>({ reducer: (_, next) => next, default: () => 0 }),
  validation: last<Validation>(),
  diffStat: last<string>(),
  pullRequest: last<PullRequestRef>(),
  usage: Annotation<Usage>({
    reducer: (a, b) => ({ costUsd: a.costUsd + b.costUsd, turns: a.turns + b.turns }),
    default: () => ({ costUsd: 0, turns: 0 }),
  }),
  status: Annotation<RunStatus>({ reducer: (_, next) => next, default: () => 'running' }),
  error: last<string>(),
});

export type AgentStateType = typeof AgentState.State;
export type AgentStateUpdate = typeof AgentState.Update;
