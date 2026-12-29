import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import {
  type AgentEvent,
  type AgentStateType,
  type DevAgentGraph,
  type GraphInput,
  parseRepo,
  type ReviewDecision,
  type ReviewRequest,
  type RunCredentials,
  type RunInput,
  type RunStatus,
  resumeWith,
  startWith,
} from '@devagents/agent';
import type { SecretStore } from './secrets.js';
import type { RunRecord, RunStore, StoredEvent } from './store.js';

export type ManagerEvent =
  { kind: 'run'; run: RunRecord } | { kind: 'event'; runId: string; event: StoredEvent };

const TERMINAL: RunStatus[] = ['completed', 'failed', 'rejected', 'cancelled'];

export interface RunManagerOptions {
  graph: DevAgentGraph;
  store: RunStore;
  secrets: SecretStore;
  maxConcurrentRuns: number;
  workspaceRoot: string;
  keepWorkspaces?: boolean;
  /** Stop a run that executes longer than this (public demo). Waiting for review doesn't count. */
  maxRunMs?: number;
  /** Cancel runs left waiting for review longer than this, so their keys leave memory. */
  reviewTimeoutMs?: number;
}

export interface CreateOptions {
  /** Visitor session id in the public demo. */
  owner?: string;
  /** Whether missing keys may fall back to the server's defaults (never for visitors). */
  useDefaults?: boolean;
}

function initialTitle(input: RunInput): string {
  if (input.task.kind === 'jira') return input.task.issue.split('/').pop() ?? input.task.issue;
  const first = input.task.text.trim().split('\n')[0] ?? '';
  return first.replace(/^#+\s*/, '').slice(0, 120) || 'Untitled task';
}

/**
 * Runs many agents at once. Each run is one LangGraph thread (thread_id = run id), so it can
 * pause for review, survive restarts via the checkpointer, and be resumed later. A fixed number
 * of runs execute concurrently; the rest wait in a FIFO queue. Runs waiting for review don't
 * hold a slot.
 */
export class RunManager extends EventEmitter<{ change: [ManagerEvent] }> {
  private readonly queue: { id: string; payload: GraphInput }[] = [];
  private readonly active = new Map<string, AbortController>();

  constructor(private readonly opts: RunManagerOptions) {
    super();
  }

  create(
    input: RunInput,
    credentials: RunCredentials = {},
    { owner, useDefaults = true }: CreateOptions = {},
  ): RunRecord {
    const repo = parseRepo(input.repo);
    const id = randomUUID();
    this.opts.secrets.set(id, credentials, { useDefaults });
    const run = this.opts.store.insert({
      id,
      title: initialTitle(input),
      repo: `${repo.owner}/${repo.name}`,
      input,
      status: 'queued',
      owner,
    });
    this.emit('change', { kind: 'run', run });
    this.enqueue(id, startWith(input));
    return run;
  }

  decide(id: string, decision: ReviewDecision): RunRecord {
    const run = this.require(id);
    if (run.status !== 'awaiting_approval') {
      throw new ConflictError(`Run ${id} is ${run.status}, not awaiting approval`);
    }
    const updated = this.patch(id, { status: 'queued', review: undefined });
    this.enqueue(id, resumeWith(decision));
    return updated;
  }

  cancel(id: string): RunRecord {
    const run = this.require(id);
    if (TERMINAL.includes(run.status)) return run;
    const index = this.queue.findIndex((q) => q.id === id);
    if (index >= 0) this.queue.splice(index, 1);
    this.active.get(id)?.abort();
    return this.finish(id, { status: 'cancelled', error: 'Cancelled by user' });
  }

  setShowcase(id: string, showcase: boolean): RunRecord {
    this.require(id);
    return this.patch(id, { showcase });
  }

  /** Cancels runs that have waited for review longer than `reviewTimeoutMs`. */
  expireStaleReviews(now = Date.now()): number {
    const timeout = this.opts.reviewTimeoutMs;
    if (!timeout) return 0;
    let expired = 0;
    for (const run of this.opts.store.withStatus('awaiting_approval')) {
      if (now - Date.parse(run.updatedAt) < timeout) continue;
      this.addEvent(run.id, { type: 'error', message: 'Review timed out; the run was cancelled' });
      this.finish(run.id, {
        status: 'cancelled',
        error: `No review decision within ${Math.round(timeout / 60_000)} minutes`,
      });
      expired++;
    }
    return expired;
  }

  /** On boot: resume runs that were executing or queued when the process stopped. */
  recover(): void {
    for (const run of this.opts.store.withStatus('running', 'queued')) {
      const creds = this.opts.secrets.resolve(run.id);
      if (!creds.anthropicApiKey || !creds.githubToken) {
        this.finish(run.id, {
          status: 'failed',
          error:
            "The manager restarted and this run's keys (kept in memory only) are gone. Use “Run again” and enter them again.",
        });
        continue;
      }
      this.addEvent(run.id, {
        type: 'log',
        message: 'Manager restarted; resuming from the last checkpoint',
      });
      this.patch(run.id, { status: 'queued' });
      // A null input tells LangGraph to continue the thread from its latest checkpoint.
      this.enqueue(run.id, null);
    }
  }

  stats() {
    return {
      active: this.active.size,
      queued: this.queue.length,
      max: this.opts.maxConcurrentRuns,
    };
  }

  /** Resolves once nothing is queued or running (used by tests and graceful shutdown). */
  async idle(): Promise<void> {
    while (this.active.size > 0 || this.queue.length > 0) {
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  private enqueue(id: string, payload: GraphInput): void {
    this.queue.push({ id, payload });
    this.pump();
  }

  private pump(): void {
    while (this.active.size < this.opts.maxConcurrentRuns && this.queue.length > 0) {
      const next = this.queue.shift();
      if (!next) break;
      const controller = new AbortController();
      this.active.set(next.id, controller);
      void this.execute(next.id, next.payload, controller.signal).finally(() => {
        this.active.delete(next.id);
        this.pump();
      });
    }
  }

  private async execute(id: string, payload: GraphInput, signal: AbortSignal): Promise<void> {
    const config = { configurable: { thread_id: id } };
    this.patch(id, { status: 'running' });
    let timedOut = false;
    const timer = this.opts.maxRunMs
      ? setTimeout(() => {
          timedOut = true;
          this.active.get(id)?.abort();
        }, this.opts.maxRunMs)
      : undefined;
    try {
      const stream = await this.opts.graph.stream(payload, {
        ...config,
        signal,
        streamMode: ['custom', 'updates'],
      });
      for await (const [mode, chunk] of stream) {
        if (mode === 'custom') this.onAgentEvent(id, chunk as AgentEvent);
        else this.onUpdate(id, chunk as Record<string, Partial<AgentStateType>>);
      }
      if (signal.aborted) return;

      const snapshot = await this.opts.graph.getState(config);
      const values = snapshot.values as AgentStateType;
      const pending = snapshot.tasks.flatMap((t) => t.interrupts)[0];
      const usage = { costUsd: values.usage?.costUsd ?? 0, turns: values.usage?.turns ?? 0 };
      if (pending) {
        this.patch(id, {
          ...usage,
          status: 'awaiting_approval',
          phase: 'review',
          review: pending.value as ReviewRequest,
        });
        return;
      }
      this.finish(id, {
        ...usage,
        status: values.status === 'running' ? 'completed' : values.status,
        prUrl: values.pullRequest?.url,
        error: values.error,
      });
    } catch (err) {
      if (signal.aborted && !timedOut) return;
      const message = err instanceof Error ? err.message : String(err);
      this.addEvent(id, { type: 'error', message });
      this.finish(id, { status: 'failed', error: message });
    } finally {
      clearTimeout(timer);
      if (timedOut) {
        const minutes = Math.round((this.opts.maxRunMs ?? 0) / 60_000);
        this.addEvent(id, {
          type: 'error',
          message: `Stopped: runs are limited to ${minutes} minutes`,
        });
        this.finish(id, { status: 'failed', error: `Time limit of ${minutes} minutes reached` });
      }
    }
  }

  private onAgentEvent(id: string, event: AgentEvent): void {
    this.addEvent(id, event);
    if (event.type === 'phase' && event.phase) this.patch(id, { phase: event.phase });
  }

  private onUpdate(id: string, update: Record<string, Partial<AgentStateType>>): void {
    for (const values of Object.values(update)) {
      if (!values) continue;
      const patch: Partial<RunRecord> = {};
      if (values.ticket) patch.title = values.ticket.title;
      if (values.branch) patch.branch = values.branch;
      if (values.pullRequest) patch.prUrl = values.pullRequest.url;
      if (Object.keys(patch).length) this.patch(id, patch);
    }
  }

  private finish(id: string, patch: Partial<RunRecord>): RunRecord {
    const run = this.patch(id, { ...patch, review: undefined });
    this.opts.secrets.delete(id);
    if (!this.opts.keepWorkspaces) {
      void rm(path.join(this.opts.workspaceRoot, id), { recursive: true, force: true });
    }
    return run;
  }

  private patch(id: string, patch: Partial<RunRecord>): RunRecord {
    const run = this.opts.store.update(id, patch);
    this.emit('change', { kind: 'run', run });
    return run;
  }

  private addEvent(id: string, event: AgentEvent): void {
    const stored = this.opts.store.addEvent(id, event);
    this.emit('change', { kind: 'event', runId: id, event: stored });
  }

  private require(id: string): RunRecord {
    const run = this.opts.store.get(id);
    if (!run) throw new NotFoundError(`Run ${id} not found`);
    return run;
  }
}

export class NotFoundError extends Error {}
export class ConflictError extends Error {}
