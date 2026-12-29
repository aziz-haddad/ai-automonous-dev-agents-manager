import { query, type SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { sanitizedEnv } from '../integrations/shell.js';
import { IMPLEMENTER_APPEND } from '../prompts.js';
import type { AgentEvent } from '../types.js';

export interface CodingRequest {
  workdir: string;
  prompt: string;
  /** Continue the Claude Code session of an earlier attempt, so fixes keep their context. */
  resumeSessionId?: string;
  /** Overrides the server's ANTHROPIC_API_KEY for this session. */
  apiKey?: string;
  signal?: AbortSignal;
  onEvent: (event: AgentEvent) => void;
}

export interface CodingResult {
  summary: string;
  sessionId?: string;
  costUsd: number;
  turns: number;
}

export interface CodingEngine {
  implement(request: CodingRequest): Promise<CodingResult>;
}

export interface ClaudeCodeOptions {
  model: string;
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  maxTurns?: number;
  maxBudgetUsd?: number;
}

/** Claude's own credentials are the only secrets passed into the session. */
const CLAUDE_ENV = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_OAUTH_TOKEN',
];

function describeToolUse(name: string, input: unknown): string {
  const i = (input ?? {}) as Record<string, unknown>;
  const detail = i.command ?? i.file_path ?? i.path ?? i.pattern ?? i.description ?? '';
  return detail ? `${name}: ${String(detail).slice(0, 200)}` : name;
}

/** Turns the Agent SDK's message stream into dashboard events. */
export function toEvents(message: SDKMessage): AgentEvent[] {
  if (message.type === 'assistant' && message.parent_tool_use_id === null) {
    const events: AgentEvent[] = [];
    for (const block of message.message.content) {
      if (block.type === 'text' && block.text.trim()) {
        events.push({ type: 'claude', message: block.text.trim() });
      } else if (block.type === 'tool_use') {
        events.push({ type: 'tool', message: describeToolUse(block.name, block.input) });
      }
    }
    return events;
  }
  if (message.type === 'system' && message.subtype === 'init') {
    return [{ type: 'log', message: `Claude Code session ${message.session_id} started` }];
  }
  return [];
}

/**
 * Runs Claude Code headless with the cloned repository as its working directory, so it sees the
 * repo's CLAUDE.md, can edit files and run the project's own tooling.
 */
export class ClaudeCodeEngine implements CodingEngine {
  constructor(private readonly options: ClaudeCodeOptions) {}

  async implement(request: CodingRequest): Promise<CodingResult> {
    const abortController = new AbortController();
    request.signal?.addEventListener('abort', () => abortController.abort(), { once: true });

    const claudeEnv: Record<string, string> = request.apiKey
      ? { ANTHROPIC_API_KEY: request.apiKey }
      : Object.fromEntries(
          CLAUDE_ENV.flatMap((k) => (process.env[k] ? [[k, process.env[k] as string]] : [])),
        );

    const session = query({
      prompt: request.prompt,
      options: {
        cwd: request.workdir,
        model: this.options.model,
        effort: this.options.effort ?? 'high',
        maxTurns: this.options.maxTurns ?? 150,
        maxBudgetUsd: this.options.maxBudgetUsd,
        resume: request.resumeSessionId,
        // Unattended run in a throwaway checkout inside the container: no one is there to approve
        // tool calls. Secrets are stripped from the environment and the git token is not on disk.
        permissionMode: 'bypassPermissions',
        allowDangerouslySkipPermissions: true,
        // 'project' loads the target repo's CLAUDE.md and .claude/settings.json (including hooks),
        // so only point the agent at repositories you trust.
        settingSources: ['project'],
        systemPrompt: { type: 'preset', preset: 'claude_code', append: IMPLEMENTER_APPEND },
        env: sanitizedEnv({ ...claudeEnv, CLAUDE_AGENT_SDK_CLIENT_APP: 'devagents/0.1.0' }),
        abortController,
      },
    });

    let sessionId: string | undefined;
    for await (const message of session) {
      sessionId = message.session_id ?? sessionId;
      for (const event of toEvents(message)) request.onEvent(event);
      if (message.type === 'result') {
        if (message.subtype !== 'success' || message.is_error) {
          const reason = message.subtype === 'success' ? message.result : message.subtype;
          throw new Error(`Claude Code stopped without finishing: ${reason}`);
        }
        return {
          summary: message.result,
          sessionId,
          costUsd: message.total_cost_usd,
          turns: message.num_turns,
        };
      }
    }
    throw new Error('Claude Code ended without a result.');
  }
}
