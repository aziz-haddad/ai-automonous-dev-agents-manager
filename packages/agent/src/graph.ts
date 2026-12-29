import {
  type BaseCheckpointSaver,
  Command,
  END,
  MemorySaver,
  START,
  StateGraph,
} from '@langchain/langgraph';
import type { AgentDeps } from './deps.js';
import { createNodes } from './nodes.js';
import { AgentState, type AgentStateType, type AgentStateUpdate } from './state.js';
import type { ReviewDecision, RunInput } from './types.js';

/**
 * ticket → clone → plan → Claude Code → validate ⟲ → (human review ⟲) → commit/push/PR
 *
 * Two loops send work back to Claude: failing checks, and a reviewer asking for changes. Both
 * re-enter `implement`, and `implement` only ever leads to `validate`, so the code that gets
 * pushed has always been through the checks.
 */
export function createDevAgentGraph(
  deps: AgentDeps,
  checkpointer: BaseCheckpointSaver = new MemorySaver(),
) {
  const nodes = createNodes(deps);

  return new StateGraph(AgentState)
    .addNode('ingestTicket', nodes.ingestTicket)
    .addNode('prepareWorkspace', nodes.prepareWorkspace)
    .addNode('planTask', nodes.planTask)
    .addNode('implement', nodes.implement)
    .addNode('noChanges', nodes.noChanges)
    .addNode('validate', nodes.validate)
    .addNode('blocked', nodes.blocked)
    .addNode('review', nodes.review)
    .addNode('publish', nodes.publish)
    .addEdge(START, 'ingestTicket')
    .addEdge('ingestTicket', 'prepareWorkspace')
    .addEdge('prepareWorkspace', 'planTask')
    .addEdge('planTask', 'implement')
    .addConditionalEdges('implement', afterImplement, ['validate', 'noChanges'])
    .addEdge('noChanges', END)
    .addConditionalEdges('validate', afterValidate, ['implement', 'review', 'blocked'])
    .addEdge('blocked', END)
    .addConditionalEdges('review', afterReview, ['implement', 'publish', END])
    .addEdge('publish', END)
    .compile({ checkpointer });
}

export type DevAgentGraph = ReturnType<typeof createDevAgentGraph>;

export function afterImplement(state: AgentStateType): 'validate' | 'noChanges' {
  return state.changedFiles.length > 0 ? 'validate' : 'noChanges';
}

export function afterValidate(state: AgentStateType): 'implement' | 'review' | 'blocked' {
  if (state.feedback) return 'implement';
  const failed = state.validation && !state.validation.passed;
  return failed && state.input.options?.onCheckFailure === 'block' ? 'blocked' : 'review';
}

export function afterReview(state: AgentStateType): 'implement' | 'publish' | typeof END {
  if (state.status === 'rejected') return END;
  return state.feedback ? 'implement' : 'publish';
}

export type DevAgentNode =
  | typeof START
  | 'ingestTicket'
  | 'prepareWorkspace'
  | 'planTask'
  | 'implement'
  | 'noChanges'
  | 'validate'
  | 'blocked'
  | 'review'
  | 'publish';

/** What `graph.stream()` accepts: a new run, a resume after review, or null to continue. */
export type GraphInput =
  AgentStateUpdate | Command<ReviewDecision, AgentStateUpdate, DevAgentNode> | null;

export const startWith = (input: RunInput): GraphInput => ({ input });

/** Resumes a run paused in the review node with the reviewer's decision. */
export const resumeWith = (decision: ReviewDecision): GraphInput =>
  new Command<ReviewDecision, AgentStateUpdate, DevAgentNode>({ resume: decision });
