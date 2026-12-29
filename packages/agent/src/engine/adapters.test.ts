import type Anthropic from '@anthropic-ai/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JIRA_TICKET, PLAN } from '../testing/fakes.js';

const query = vi.fn();
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: (...args: unknown[]) => query(...args),
}));

const pulls = { create: vi.fn() };
const repos = { get: vi.fn() };
vi.mock('@octokit/rest', () => ({
  Octokit: vi.fn(function (this: { pulls: typeof pulls; repos: typeof repos }) {
    this.pulls = pulls;
    this.repos = repos;
  }),
}));

const { ClaudeCodeEngine } = await import('./claudeCode.js');
const { ClaudePlanner } = await import('./planner.js');
const { OctokitGitHub } = await import('../integrations/github.js');

/** The options of the first `query()` call. */
function queryCall() {
  const call = query.mock.calls[0]?.[0];
  if (!call) throw new Error('query() was not called');
  return call as {
    prompt: string;
    options: Record<string, unknown> & { abortController: AbortController };
  };
}

async function* messages(...items: unknown[]) {
  for (const item of items) yield item;
}

describe('ClaudeCodeEngine', () => {
  beforeEach(() => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-server');
    vi.stubEnv('GITHUB_TOKEN', 'ghp_server');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    query.mockReset();
  });

  it('runs Claude Code in the repo checkout and returns its summary', async () => {
    query.mockReturnValue(
      messages(
        { type: 'system', subtype: 'init', session_id: 'sess-9' },
        {
          type: 'result',
          subtype: 'success',
          is_error: false,
          result: 'All done',
          total_cost_usd: 0.42,
          num_turns: 6,
          session_id: 'sess-9',
        },
      ),
    );
    const onEvent = vi.fn();
    const result = await new ClaudeCodeEngine({ model: 'claude-opus-5-5' }).implement({
      workdir: '/work/web',
      prompt: 'Do it',
      apiKey: 'sk-ant-run',
      onEvent,
    });

    expect(result).toEqual({ summary: 'All done', sessionId: 'sess-9', costUsd: 0.42, turns: 6 });
    const { prompt, options } = queryCall();
    expect(prompt).toBe('Do it');
    expect(options).toMatchObject({
      cwd: '/work/web',
      model: 'claude-opus-5-5',
      permissionMode: 'bypassPermissions',
      settingSources: ['project'],
    });
    const env = options.env as Record<string, string | undefined>;
    expect(env.ANTHROPIC_API_KEY).toBe('sk-ant-run');
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(onEvent).toHaveBeenCalledWith({
      type: 'log',
      message: 'Claude Code session sess-9 started',
    });
  });

  it('falls back to the server key and resumes an earlier session', async () => {
    query.mockReturnValue(
      messages({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'ok',
        total_cost_usd: 0,
        num_turns: 1,
        session_id: 's',
      }),
    );
    await new ClaudeCodeEngine({ model: 'm' }).implement({
      workdir: '/w',
      prompt: 'p',
      resumeSessionId: 'sess-1',
      onEvent: () => {},
    });
    const { options } = queryCall();
    expect(options.resume).toBe('sess-1');
    expect((options.env as Record<string, string>).ANTHROPIC_API_KEY).toBe('sk-ant-server');
  });

  it('throws when Claude Code stops early or ends without a result', async () => {
    const engine = new ClaudeCodeEngine({ model: 'm' });
    const req = { workdir: '/w', prompt: 'p', onEvent: () => {} };
    query.mockReturnValueOnce(
      messages({ type: 'result', subtype: 'error_max_turns', is_error: true, session_id: 's' }),
    );
    await expect(engine.implement(req)).rejects.toThrow('error_max_turns');
    query.mockReturnValueOnce(messages());
    await expect(engine.implement(req)).rejects.toThrow('without a result');
  });

  it('aborts the session when the run is cancelled', async () => {
    query.mockReturnValue(messages());
    const controller = new AbortController();
    await new ClaudeCodeEngine({ model: 'm' })
      .implement({ workdir: '/w', prompt: 'p', signal: controller.signal, onEvent: () => {} })
      .catch(() => {});
    const { options } = queryCall();
    controller.abort();
    expect(options.abortController.signal.aborted).toBe(true);
  });
});

describe('ClaudePlanner', () => {
  function client(response: unknown) {
    const parse = vi.fn(async () => response);
    return { parse, client: { beta: { messages: { parse } } } as unknown as Anthropic };
  }

  it('asks for a structured plan with refusal fallbacks enabled', async () => {
    const { parse, client: c } = client({ stop_reason: 'end_turn', parsed_output: PLAN });
    const plan = await new ClaudePlanner('claude-opus-5-5', c).plan(JIRA_TICKET, '<files/>');
    expect(plan).toEqual(PLAN);
    const [params] = parse.mock.calls[0] as unknown as [Record<string, unknown>];
    expect(params).toMatchObject({
      model: 'claude-opus-5-5',
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
    });
    expect(params.messages).toEqual([
      { role: 'user', content: expect.stringContaining('<ticket id="WEB-42"') },
    ]);
  });

  it('reports refusals and missing output', async () => {
    await expect(
      new ClaudePlanner('m', client({ stop_reason: 'refusal' }).client).plan(JIRA_TICKET, ''),
    ).rejects.toThrow('declined');
    await expect(
      new ClaudePlanner('m', client({ stop_reason: 'end_turn', parsed_output: null }).client).plan(
        JIRA_TICKET,
        '',
      ),
    ).rejects.toThrow('no plan');
  });
});

describe('OctokitGitHub', () => {
  const repo = { owner: 'acme', name: 'web' };

  it('returns the default branch when the token can push', async () => {
    repos.get.mockResolvedValueOnce({
      data: { default_branch: 'develop', permissions: { push: true } },
    });
    expect(await new OctokitGitHub().getDefaultBranch(repo, 't')).toBe('develop');
  });

  it('refuses tokens without push access, and missing tokens', async () => {
    repos.get.mockResolvedValueOnce({
      data: { default_branch: 'main', permissions: { push: false } },
    });
    await expect(new OctokitGitHub().getDefaultBranch(repo, 't')).rejects.toThrow('cannot push');
    await expect(new OctokitGitHub().getDefaultBranch(repo)).rejects.toThrow('token is required');
  });

  it('opens the pull request', async () => {
    pulls.create.mockResolvedValueOnce({
      data: { number: 3, html_url: 'https://github.com/acme/web/pull/3' },
    });
    const pr = await new OctokitGitHub().createPullRequest(
      repo,
      { head: 'devagent/x', base: 'main', title: 'T', body: 'B', draft: true },
      't',
    );
    expect(pr).toEqual({ number: 3, url: 'https://github.com/acme/web/pull/3' });
    expect(pulls.create).toHaveBeenCalledWith(
      expect.objectContaining({ owner: 'acme', repo: 'web', draft: true }),
    );
  });
});
