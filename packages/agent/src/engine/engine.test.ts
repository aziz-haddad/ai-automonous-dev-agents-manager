import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { describe, expect, it } from 'vitest';
import { pullRequestBody } from '../nodes.js';
import type { AgentStateType } from '../state.js';
import { PLAN } from '../testing/fakes.js';
import { toEvents } from './claudeCode.js';

describe('toEvents', () => {
  it('turns Claude Code assistant messages into dashboard events', () => {
    const message = {
      type: 'assistant',
      parent_tool_use_id: null,
      session_id: 's',
      message: {
        content: [
          { type: 'text', text: ' Looking at the header ' },
          { type: 'tool_use', id: 't', name: 'Bash', input: { command: 'npm test' } },
          { type: 'tool_use', id: 'u', name: 'TodoWrite', input: {} },
        ],
      },
    } as unknown as SDKMessage;
    expect(toEvents(message)).toEqual([
      { type: 'claude', message: 'Looking at the header' },
      { type: 'tool', message: 'Bash: npm test' },
      { type: 'tool', message: 'TodoWrite' },
    ]);
  });

  it('ignores subagent and unrelated messages', () => {
    const sub = { type: 'assistant', parent_tool_use_id: 'x', message: { content: [] } };
    expect(toEvents(sub as unknown as SDKMessage)).toEqual([]);
    expect(toEvents({ type: 'user' } as unknown as SDKMessage)).toEqual([]);
  });
});

describe('pullRequestBody', () => {
  it('includes summary, ticket link, plan, verification and cost', () => {
    const body = pullRequestBody({
      summary: 'Added a toggle.',
      ticket: {
        id: 'WEB-1',
        title: 'Dark',
        description: '',
        url: 'https://j/browse/WEB-1',
        source: 'jira',
      },
      plan: PLAN,
      validation: {
        passed: true,
        checks: [{ name: 'test', command: 'npm test', passed: true, output: '', durationMs: 1 }],
      },
      usage: { costUsd: 1.234, turns: 9 },
      fixAttempts: 0,
    } as AgentStateType);
    expect(body).toContain('Added a toggle.');
    expect(body).toContain('[WEB-1](https://j/browse/WEB-1): Dark');
    expect(body).toContain('1. Add a theme context');
    expect(body).toContain('| test | `npm test` | ✅ passed |');
    expect(body).toContain('9 turns · ~$1.23');
  });
});
