import { describe, expect, it } from 'vitest';
import { createDevAgentGraph, resumeWith, startWith } from './graph.js';
import { createFakeDeps } from './testing/fakes.js';
import type { AgentEvent, RunInput } from './types.js';

const SPEC: RunInput = {
  repo: 'acme/web',
  task: { kind: 'text', text: '# Dark mode\nAdd a dark mode toggle.' },
};

async function run(
  graph: ReturnType<typeof createDevAgentGraph>,
  input: Parameters<typeof startWith>[0] | ReturnType<typeof resumeWith>,
  threadId = 'run-1',
) {
  const config = { configurable: { thread_id: threadId } };
  const events: AgentEvent[] = [];
  const payload = 'repo' in (input ?? {}) ? startWith(input as RunInput) : input;
  for await (const [mode, chunk] of await graph.stream(payload as ReturnType<typeof resumeWith>, {
    ...config,
    streamMode: ['custom', 'updates'],
  })) {
    if (mode === 'custom') events.push(chunk as AgentEvent);
  }
  const state = await graph.getState(config);
  return { state, events, interrupts: state.tasks.flatMap((t) => t.interrupts) };
}

describe('dev agent graph', () => {
  it('goes from a text spec to an opened pull request', async () => {
    const { deps } = createFakeDeps();
    const { state, events } = await run(createDevAgentGraph(deps), SPEC);

    expect(state.values.status).toBe('completed');
    expect(state.values.pullRequest).toEqual({
      number: 7,
      url: 'https://github.com/acme/web/pull/7',
    });
    expect(deps.git.clone).toHaveBeenCalledWith(
      { owner: 'acme', name: 'web' },
      'main',
      '/tmp/devagent-test/run-1/web',
      'ghp_test',
    );
    expect(deps.git.createBranch).toHaveBeenCalledWith(
      '/tmp/devagent-test/run-1/web',
      'devagent/dark-mode-toggle',
    );
    const pr = deps.github.createPullRequest.mock.calls[0]?.[1];
    expect(pr).toMatchObject({ head: 'devagent/dark-mode-toggle', base: 'main', draft: false });
    expect(pr?.body).toContain('Done (call 1)');
    expect(events.map((e) => e.phase).filter(Boolean)).toEqual([
      'ingest',
      'workspace',
      'plan',
      'implement',
      'publish',
    ]);
    expect(events).toContainEqual({ type: 'tool', message: 'Edit: src/App.tsx' });
  });

  it("gives Claude the run's own API key for planning and coding", async () => {
    const { deps, engineCalls } = createFakeDeps();
    await run(createDevAgentGraph(deps), SPEC);
    expect(deps.planner.plan.mock.calls[0]?.[2]).toMatchObject({ apiKey: 'sk-ant-test' });
    expect(engineCalls[0]?.apiKey).toBe('sk-ant-test');
  });

  it('validates with the checks detected from the repo before pushing', async () => {
    const { deps } = createFakeDeps({
      detected: [
        { name: 'install', command: 'npm ci', setup: true },
        { name: 'test', command: 'npm run test' },
      ],
    });
    const { state, events } = await run(createDevAgentGraph(deps), SPEC);

    expect(deps.runCommand.mock.calls.map((c) => c[0])).toEqual(['npm ci', 'npm run test']);
    expect(state.values.validation?.passed).toBe(true);
    expect(events.map((e) => e.phase).filter(Boolean)).toContain('validate');
    const order = (fn: { mock: { invocationCallOrder: number[] } }) =>
      fn.mock.invocationCallOrder[0] ?? 0;
    expect(order(deps.runCommand)).toBeLessThan(order(deps.git.push));
    expect(deps.github.createPullRequest.mock.calls[0]?.[1].body).toContain(
      '| test | `npm run test` | ✅ passed |',
    );
  });

  it("uses the run's own checks instead of detecting them", async () => {
    const { deps } = createFakeDeps({ detected: [{ name: 'lint', command: 'npm run lint' }] });
    await run(createDevAgentGraph(deps), { ...SPEC, options: { checks: ['make ci'] } });
    expect(deps.detectChecks).not.toHaveBeenCalled();
    expect(deps.runCommand.mock.calls.map((c) => c[0])).toEqual(['make ci']);
  });

  it('feeds failing checks back into the same Claude session', async () => {
    const { deps, engineCalls } = createFakeDeps({
      checkResults: [
        { exitCode: 1, output: 'FAIL App.test.tsx', timedOut: false },
        { exitCode: 0, output: 'ok', timedOut: false },
      ],
    });
    const { state } = await run(createDevAgentGraph(deps), {
      ...SPEC,
      options: { checks: ['npm test'] },
    });

    expect(engineCalls).toHaveLength(2);
    expect(engineCalls[1]?.resumeSessionId).toBe('sess-1');
    expect(engineCalls[1]?.prompt).toContain('FAIL App.test.tsx');
    expect(state.values.validation?.passed).toBe(true);
    expect(state.values.usage).toEqual({ costUsd: 1, turns: 8 });
    expect(deps.github.createPullRequest.mock.calls[0]?.[1].draft).toBe(false);
  });

  it('skips the remaining checks when setup fails', async () => {
    const { deps, engineCalls } = createFakeDeps({
      detected: [
        { name: 'install', command: 'npm ci', setup: true },
        { name: 'test', command: 'npm test' },
      ],
      checkResults: [{ exitCode: 1, output: 'ERESOLVE', timedOut: false }],
    });
    await run(createDevAgentGraph(deps), { ...SPEC, options: { maxFixAttempts: 1 } });
    expect(deps.runCommand.mock.calls[0]?.[0]).toBe('npm ci');
    expect(engineCalls[1]?.prompt).toContain('ERESOLVE');
    expect(engineCalls[1]?.prompt).not.toContain('name="test"');
  });

  it('opens a draft PR when checks keep failing after the fix attempts', async () => {
    const failing = { exitCode: 1, output: 'FAIL', timedOut: false };
    const { deps, engineCalls } = createFakeDeps({ checkResults: [failing, failing, failing] });
    const { state } = await run(createDevAgentGraph(deps), {
      ...SPEC,
      options: { checks: ['npm test'], maxFixAttempts: 2 },
    });

    expect(engineCalls).toHaveLength(3);
    expect(state.values.status).toBe('completed');
    const pr = deps.github.createPullRequest.mock.calls[0]?.[1];
    expect(pr?.draft).toBe(true);
    expect(pr?.body).toContain('Still failing after 2 fix attempts');
  });

  it('does not push at all when checks fail in block mode', async () => {
    const failing = { exitCode: 1, output: 'FAIL', timedOut: false };
    const { deps } = createFakeDeps({ checkResults: [failing, failing] });
    const { state } = await run(createDevAgentGraph(deps), {
      ...SPEC,
      options: { checks: ['npm test'], maxFixAttempts: 1, onCheckFailure: 'block' },
    });

    expect(state.values.status).toBe('failed');
    expect(state.values.error).toBe('Checks failed before push: checks');
    expect(deps.git.commitAll).not.toHaveBeenCalled();
    expect(deps.git.push).not.toHaveBeenCalled();
  });

  it('pauses for review and resumes on approval', async () => {
    const { deps } = createFakeDeps();
    const graph = createDevAgentGraph(deps);
    const paused = await run(graph, { ...SPEC, options: { requireApproval: true } });

    expect(paused.interrupts).toHaveLength(1);
    expect(paused.interrupts[0]?.value).toMatchObject({
      kind: 'review',
      branch: 'devagent/dark-mode-toggle',
      diffStat: ' src/App.tsx | 10 +++++-----',
    });
    expect(deps.git.push).not.toHaveBeenCalled();

    const done = await run(graph, resumeWith({ action: 'approve' }));
    expect(done.state.values.status).toBe('completed');
    expect(deps.git.push).toHaveBeenCalledOnce();
  });

  it('sends review comments back to Claude and validates again before asking', async () => {
    const { deps, engineCalls } = createFakeDeps({
      detected: [{ name: 'test', command: 'npm test' }],
    });
    const graph = createDevAgentGraph(deps);
    await run(graph, { ...SPEC, options: { requireApproval: true } });
    expect(deps.runCommand).toHaveBeenCalledTimes(1);

    const again = await run(graph, resumeWith({ action: 'revise', comment: 'Use CSS variables' }));
    expect(engineCalls).toHaveLength(2);
    expect(engineCalls[1]?.prompt).toContain('Use CSS variables');
    expect(deps.runCommand).toHaveBeenCalledTimes(2);
    expect(again.interrupts[0]?.value).toMatchObject({ checks: [{ name: 'test', passed: true }] });
    expect(deps.git.push).not.toHaveBeenCalled();
  });

  it('stops without pushing when the reviewer rejects', async () => {
    const { deps } = createFakeDeps();
    const graph = createDevAgentGraph(deps);
    await run(graph, { ...SPEC, options: { requireApproval: true } });
    const { state } = await run(graph, resumeWith({ action: 'reject', comment: 'Out of scope' }));

    expect(state.values.status).toBe('rejected');
    expect(state.values.error).toBe('Out of scope');
    expect(deps.git.commitAll).not.toHaveBeenCalled();
  });

  it('fails when Claude changes nothing', async () => {
    const { deps } = createFakeDeps({ changedFiles: [] });
    const { state } = await run(createDevAgentGraph(deps), SPEC);
    expect(state.values.status).toBe('failed');
    expect(deps.git.push).not.toHaveBeenCalled();
  });

  it('reads Jira tickets from a URL and links the PR back to the issue', async () => {
    const { deps, tracker } = createFakeDeps();
    const { state } = await run(createDevAgentGraph(deps), {
      repo: 'https://github.com/acme/web',
      task: { kind: 'jira', issue: 'https://acme.atlassian.net/browse/WEB-42' },
    });

    expect(deps.jira).toHaveBeenCalledWith(
      expect.objectContaining({ baseUrl: 'https://acme.atlassian.net', email: 'me@acme.com' }),
    );
    expect(tracker.getIssue).toHaveBeenCalledWith('WEB-42');
    expect(state.values.branch).toBe('devagent/web-42-dark-mode-toggle');
    expect(deps.github.createPullRequest.mock.calls[0]?.[1].title).toBe(
      'WEB-42: Add dark mode toggle',
    );
    expect(tracker.addComment).toHaveBeenCalledWith('WEB-42', expect.stringContaining('/pull/7'));
  });

  it('commits but does not push on a dry run', async () => {
    const { deps } = createFakeDeps();
    const { state } = await run(createDevAgentGraph(deps), { ...SPEC, options: { dryRun: true } });
    expect(state.values.status).toBe('completed');
    expect(deps.git.commitAll).toHaveBeenCalledOnce();
    expect(deps.git.push).not.toHaveBeenCalled();
  });

  it('never stores credentials in the checkpointed state', async () => {
    const { deps } = createFakeDeps();
    const { state } = await run(createDevAgentGraph(deps), SPEC);
    const serialised = JSON.stringify(state.values);
    expect(serialised).not.toContain('ghp_test');
    expect(serialised).not.toContain('sk-ant-test');
    expect(serialised).not.toContain('jira-token');
  });
});
