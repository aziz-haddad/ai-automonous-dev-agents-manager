import path from 'node:path';
import { interrupt, type LangGraphRunnableConfig } from '@langchain/langgraph';
import type { AgentDeps } from './deps.js';
import { customChecks } from './integrations/checks.js';
import { parseJiraIssue, ticketFromText } from './integrations/jira.js';
import { branchName, parseRepo } from './integrations/repo.js';
import { fixPrompt, implementPrompt, revisePrompt } from './prompts.js';
import type { AgentStateType, AgentStateUpdate } from './state.js';
import type { AgentEvent, CheckResult, ReviewDecision, Ticket } from './types.js';

export const DEFAULT_MAX_FIX_ATTEMPTS = 2;

/** What the dashboard (or CLI) receives when the run pauses for review. */
export interface ReviewRequest {
  kind: 'review';
  branch: string;
  diffStat: string;
  summary: string;
  checks?: { name: string; passed: boolean }[];
}

function context(config: LangGraphRunnableConfig) {
  const runId = config.configurable?.thread_id;
  if (typeof runId !== 'string') throw new Error('configurable.thread_id (the run id) is required');
  const emit = (event: AgentEvent) => config.writer?.(event);
  return { runId, emit, signal: config.signal };
}

function required<T>(value: T | undefined | null, name: string): T {
  if (value === undefined || value === null) throw new Error(`Missing ${name} in run state`);
  return value;
}

export function createNodes(deps: AgentDeps) {
  const maxFixAttempts = deps.defaults?.maxFixAttempts ?? DEFAULT_MAX_FIX_ATTEMPTS;

  return {
    async ingestTicket(
      state: AgentStateType,
      config: LangGraphRunnableConfig,
    ): Promise<AgentStateUpdate> {
      const { runId, emit } = context(config);
      emit({ type: 'phase', phase: 'ingest', message: 'Reading the task' });
      const { task } = state.input;
      let ticket: Ticket;
      if (task.kind === 'text') {
        ticket = ticketFromText(task.text);
      } else {
        const { key, baseUrl } = parseJiraIssue(task.issue);
        const jira = deps.credentials(runId).jira;
        const resolvedBase = baseUrl ?? jira?.baseUrl;
        if (!jira || !resolvedBase) {
          throw new Error('Jira credentials (email + API token) and a site URL are required.');
        }
        ticket = await deps.jira({ ...jira, baseUrl: resolvedBase }).getIssue(key);
      }
      emit({ type: 'log', message: `Task ${ticket.id}: ${ticket.title}` });
      return { ticket };
    },

    async prepareWorkspace(
      state: AgentStateType,
      config: LangGraphRunnableConfig,
    ): Promise<AgentStateUpdate> {
      const { runId, emit } = context(config);
      const repo = parseRepo(state.input.repo);
      const token = deps.credentials(runId).githubToken;
      emit({ type: 'phase', phase: 'workspace', message: `Cloning ${repo.owner}/${repo.name}` });
      const baseBranch =
        state.input.options?.baseBranch || (await deps.github.getDefaultBranch(repo, token));
      const workdir = path.join(deps.workspaceRoot, runId, repo.name);
      await deps.git.clone(repo, baseBranch, workdir, token);
      emit({ type: 'log', message: `Checked out ${baseBranch} in ${workdir}` });
      return { workdir, baseBranch };
    },

    async planTask(
      state: AgentStateType,
      config: LangGraphRunnableConfig,
    ): Promise<AgentStateUpdate> {
      const { runId, emit, signal } = context(config);
      const ticket = required(state.ticket, 'ticket');
      const workdir = required(state.workdir, 'workdir');
      emit({ type: 'phase', phase: 'plan', message: 'Planning the change with Claude' });
      const overview = await deps.readOverview(workdir);
      const apiKey = deps.credentials(runId).anthropicApiKey;
      const plan = await deps.planner.plan(ticket, overview, { apiKey, signal });
      const branch = branchName(ticket.id === 'spec' ? '' : ticket.id, plan.branchSlug);
      await deps.git.createBranch(workdir, branch);
      emit({
        type: 'log',
        message: `Plan: ${plan.summary}`,
        data: { steps: plan.steps, branch, prTitle: plan.prTitle },
      });
      return { plan, branch };
    },

    async implement(
      state: AgentStateType,
      config: LangGraphRunnableConfig,
    ): Promise<AgentStateUpdate> {
      const { runId, emit, signal } = context(config);
      const ticket = required(state.ticket, 'ticket');
      const plan = required(state.plan, 'plan');
      const workdir = required(state.workdir, 'workdir');
      const feedback = state.feedback;
      const prompt = !feedback
        ? implementPrompt(ticket, plan)
        : feedback.kind === 'fix'
          ? feedback.text
          : revisePrompt(feedback.text);
      emit({
        type: 'phase',
        phase: 'implement',
        message: feedback
          ? `Claude Code is ${feedback.kind === 'fix' ? 'fixing failing checks' : 'applying review feedback'}`
          : 'Claude Code is implementing the ticket',
      });
      const result = await deps.engine.implement({
        workdir,
        prompt,
        resumeSessionId: feedback ? state.claudeSessionId : undefined,
        apiKey: deps.credentials(runId).anthropicApiKey,
        signal,
        onEvent: emit,
      });
      const changedFiles = await deps.git.changedFiles(workdir);
      emit({
        type: 'log',
        message: `Claude finished in ${result.turns} turns ($${result.costUsd.toFixed(2)}); ${changedFiles.length} files changed`,
      });
      return {
        summary: result.summary,
        claudeSessionId: result.sessionId ?? state.claudeSessionId,
        changedFiles,
        feedback: null,
        usage: { costUsd: result.costUsd, turns: result.turns },
      };
    },

    async noChanges(_: AgentStateType, config: LangGraphRunnableConfig): Promise<AgentStateUpdate> {
      context(config).emit({ type: 'error', message: 'Claude made no changes; nothing to open.' });
      return { status: 'failed', error: 'Claude finished without changing any files.' };
    },

    async validate(
      state: AgentStateType,
      config: LangGraphRunnableConfig,
    ): Promise<AgentStateUpdate> {
      const { emit, signal } = context(config);
      const workdir = required(state.workdir, 'workdir');
      const configured = state.input.options?.checks;
      const checks = configured ? customChecks(configured) : await deps.detectChecks(workdir);
      if (checks.length === 0) {
        emit({ type: 'log', message: 'No checks configured or detected; skipping validation' });
        return { validation: { passed: true, checks: [] } };
      }

      emit({
        type: 'phase',
        phase: 'validate',
        message: `Validating before push: ${checks.map((c) => c.name).join(', ')}`,
      });
      const results: CheckResult[] = [];
      let setupFailed = false;
      for (const check of checks) {
        if (setupFailed) {
          results.push({ ...check, passed: false, skipped: true, output: '', durationMs: 0 });
          continue;
        }
        const started = Date.now();
        const run = await deps.runCommand(check.command, { cwd: workdir, signal });
        const passed = run.exitCode === 0 && !run.timedOut;
        const output = run.timedOut ? `Timed out.\n${run.output}` : run.output;
        results.push({
          name: check.name,
          command: check.command,
          passed,
          output,
          durationMs: Date.now() - started,
        });
        emit({
          type: passed ? 'log' : 'error',
          message: `${passed ? '✓' : '✗'} ${check.name} (\`${check.command}\`)`,
        });
        if (!passed && check.setup) setupFailed = true;
      }

      const validation = { passed: results.every((r) => r.passed), checks: results };
      if (validation.passed) return { validation };

      const limit = state.input.options?.maxFixAttempts ?? maxFixAttempts;
      if (state.fixAttempts < limit) {
        emit({
          type: 'log',
          message: `Checks failed (fix attempt ${state.fixAttempts + 1}/${limit}); sending the output back to Claude`,
        });
        return {
          validation,
          fixAttempts: state.fixAttempts + 1,
          feedback: {
            kind: 'fix',
            text: fixPrompt(results.filter((r) => !r.passed && !r.skipped)),
          },
        };
      }
      emit({
        type: 'error',
        message:
          state.input.options?.onCheckFailure === 'block'
            ? 'Checks still failing after the fix attempts; not pushing'
            : 'Checks still failing after the fix attempts; the PR will be a draft',
      });
      return { validation };
    },

    async blocked(state: AgentStateType): Promise<AgentStateUpdate> {
      const failed = state.validation?.checks.filter((c) => !c.passed).map((c) => c.name) ?? [];
      return { status: 'failed', error: `Checks failed before push: ${failed.join(', ')}` };
    },

    async review(
      state: AgentStateType,
      config: LangGraphRunnableConfig,
    ): Promise<AgentStateUpdate> {
      const { emit } = context(config);
      const workdir = required(state.workdir, 'workdir');
      const diffStat = await deps.git.diffStat(workdir);
      if (!state.input.options?.requireApproval) return { diffStat };

      emit({ type: 'phase', phase: 'review', message: 'Waiting for human approval' });
      // interrupt() checkpoints the run and stops here; the manager resumes it with
      // `new Command({ resume: decision })`, and this node runs again from the top.
      const decision = interrupt<ReviewRequest, ReviewDecision>({
        kind: 'review',
        branch: required(state.branch, 'branch'),
        diffStat,
        summary: state.summary ?? '',
        checks: state.validation?.checks.map(({ name, passed }) => ({ name, passed })),
      });
      if (decision.action === 'approve') {
        emit({ type: 'log', message: 'Approved by reviewer' });
        return { diffStat, status: 'running' };
      }
      if (decision.action === 'revise') {
        emit({ type: 'log', message: `Changes requested: ${decision.comment}` });
        return {
          diffStat,
          status: 'running',
          feedback: { kind: 'revise', text: decision.comment },
        };
      }
      emit({ type: 'log', message: `Rejected${decision.comment ? `: ${decision.comment}` : ''}` });
      return { diffStat, status: 'rejected', error: decision.comment };
    },

    async publish(
      state: AgentStateType,
      config: LangGraphRunnableConfig,
    ): Promise<AgentStateUpdate> {
      const { runId, emit } = context(config);
      const ticket = required(state.ticket, 'ticket');
      const plan = required(state.plan, 'plan');
      const workdir = required(state.workdir, 'workdir');
      const branch = required(state.branch, 'branch');
      const repo = parseRepo(state.input.repo);
      const options = state.input.options ?? {};
      const creds = deps.credentials(runId);

      emit({ type: 'phase', phase: 'publish', message: 'Committing and opening the pull request' });
      const ref = ticket.source === 'jira' ? `${ticket.id}: ` : '';
      await deps.git.commitAll(workdir, `${ref}${plan.prTitle}\n\n${plan.summary}`);

      if (options.dryRun) {
        emit({ type: 'log', message: `Dry run: committed on ${branch}, not pushed` });
        return { status: 'completed' };
      }

      await deps.git.push(workdir, branch, repo, creds.githubToken);
      const failing = state.validation ? !state.validation.passed : false;
      const pullRequest = await deps.github.createPullRequest(
        repo,
        {
          head: branch,
          base: required(state.baseBranch, 'baseBranch'),
          title: `${ref}${plan.prTitle}`,
          body: pullRequestBody(state),
          draft: Boolean(options.draftPr) || failing,
        },
        creds.githubToken,
      );
      emit({ type: 'log', message: `Opened PR #${pullRequest.number}`, data: { ...pullRequest } });

      if (ticket.source === 'jira' && creds.jira) {
        try {
          const base = ticket.url?.split('/browse/')[0] ?? creds.jira.baseUrl ?? '';
          await deps
            .jira({ ...creds.jira, baseUrl: base })
            .addComment(ticket.id, `DevAgent opened a pull request: ${pullRequest.url}`);
        } catch (err) {
          emit({ type: 'log', message: `Could not comment on ${ticket.id}: ${String(err)}` });
        }
      }
      return { pullRequest, status: 'completed' };
    },
  };
}

export function pullRequestBody(state: AgentStateType): string {
  const ticket = state.ticket;
  const lines = [state.summary?.trim() || '_No summary provided._', ''];
  if (ticket) {
    lines.push(
      '### Ticket',
      ticket.url ? `[${ticket.id}](${ticket.url}): ${ticket.title}` : ticket.title,
      '',
    );
  }
  if (state.plan) {
    lines.push('### Plan', ...state.plan.steps.map((s, i) => `${i + 1}. ${s}`), '');
  }
  const checks = state.validation?.checks ?? [];
  if (checks.length) {
    lines.push('### Checks (run before push)', '| Check | Command | Result |', '|---|---|---|');
    for (const c of checks) {
      const result = c.skipped ? '⏭️ skipped' : c.passed ? '✅ passed' : '❌ failed';
      lines.push(`| ${c.name} | \`${c.command}\` | ${result} |`);
    }
    if (!state.validation?.passed) {
      lines.push(
        '',
        `⚠️ Still failing after ${state.fixAttempts} fix attempts, so this PR is a draft.`,
      );
    }
    lines.push('');
  }
  lines.push(
    '---',
    `🤖 Opened by an autonomous dev agent (LangGraph + Claude Code) · ${state.usage.turns} turns · ~$${state.usage.costUsd.toFixed(2)}`,
  );
  return lines.join('\n');
}
