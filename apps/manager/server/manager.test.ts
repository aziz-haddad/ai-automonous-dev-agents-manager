import { mkdtemp, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDevAgentGraph } from '@devagents/agent';
import { createFakeDeps } from '@devagents/agent/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from './app.js';
import { RunManager } from './runManager.js';
import { SecretStore } from './secrets.js';
import { RunStore } from './store.js';

const TOKEN = 'test-token-0123456789';
const SPEC = { kind: 'text', text: '# Add search\nAdd a search box to the header.' } as const;

async function setup(opts: { maxConcurrentRuns?: number; githubDefault?: boolean } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'devagents-manager-'));
  const fakes = createFakeDeps();
  const secrets = new SecretStore(
    opts.githubDefault ? { githubToken: 'ghp_default', anthropicApiKey: 'sk-ant-default' } : {},
  );
  const deps = { ...fakes.deps, credentials: (id: string) => secrets.resolve(id) };
  const store = new RunStore(path.join(dir, 'runs.db'));
  const manager = new RunManager({
    graph: createDevAgentGraph(deps),
    store,
    secrets,
    maxConcurrentRuns: opts.maxConcurrentRuns ?? 3,
    workspaceRoot: path.join(dir, 'ws'),
  });
  const app = createApp({
    manager,
    store,
    managerToken: TOKEN,
    defaults: {
      anthropic: Boolean(opts.githubDefault),
      github: Boolean(opts.githubDefault),
      jira: false,
      model: 'claude-opus-5-5',
    },
  });
  const api = (method: string, url: string, body?: unknown, auth = true) =>
    app.request(url, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(auth ? { Authorization: `Bearer ${TOKEN}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  stores.push(store);
  return { dir, fakes, deps, store, manager, api, app };
}

const stores: RunStore[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
});

describe('manager API', () => {
  it('requires the manager token, by header or session cookie', async () => {
    const { api, app } = await setup();
    expect((await api('GET', '/api/runs', undefined, false)).status).toBe(401);
    expect((await api('GET', '/api/health', undefined, false)).status).toBe(200);

    const wrong = await app.request('/api/session', {
      method: 'POST',
      body: JSON.stringify({ token: 'nope' }),
    });
    expect(wrong.status).toBe(401);
    const login = await app.request('/api/session', {
      method: 'POST',
      body: JSON.stringify({ token: TOKEN }),
    });
    const cookie = login.headers.get('set-cookie')?.split(';')[0] ?? '';
    expect(cookie).toMatch(/^devagents_session=/);
    expect((await app.request('/api/runs', { headers: { Cookie: cookie } })).status).toBe(200);
  });

  it('validates the request and requires GitHub access', async () => {
    const { api } = await setup();
    expect((await api('POST', '/api/runs', { repo: 'acme/web' })).status).toBe(400);
    const noKey = await api('POST', '/api/runs', { repo: 'acme/web', task: SPEC });
    expect(await noKey.json()).toEqual({
      error: 'A Claude API key is required (the server has no default).',
    });
    const noToken = await api('POST', '/api/runs', {
      repo: 'acme/web',
      task: SPEC,
      access: { anthropicApiKey: 'sk-ant-x' },
    });
    expect(await noToken.json()).toEqual({
      error: 'A GitHub token is required (the server has no default).',
    });
    const badRepo = await api('POST', '/api/runs', {
      repo: 'not a repo',
      task: SPEC,
      access: { githubToken: 'ghp_x', anthropicApiKey: 'sk-ant-x' },
    });
    expect(badRepo.status).toBe(400);
  });

  it("runs an agent from the API to an opened PR using the run's own token", async () => {
    const { api, manager, deps, store, dir } = await setup();
    const res = await api('POST', '/api/runs', {
      repo: 'https://github.com/acme/web',
      task: SPEC,
      access: { githubToken: 'ghp_run_token', anthropicApiKey: 'sk-ant-run-key' },
    });
    expect(res.status).toBe(201);
    const { run } = (await res.json()) as { run: { id: string } };
    await manager.idle();

    const detail = (await (await api('GET', `/api/runs/${run.id}`)).json()) as {
      run: { status: string; prUrl: string; title: string; repo: string };
      events: { message: string }[];
    };
    expect(detail.run).toMatchObject({
      status: 'completed',
      prUrl: 'https://github.com/acme/web/pull/7',
      title: 'Add search',
      repo: 'acme/web',
    });
    expect(detail.events.map((e) => e.message)).toContain('Opened PR #7');
    expect(deps.git.push).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      expect.anything(),
      'ghp_run_token',
    );
    expect(deps.engine.implement.mock.calls[0]?.[0].apiKey).toBe('sk-ant-run-key');

    store.close();
    stores.length = 0;
    const db = await readFile(path.join(dir, 'runs.db'));
    expect(db.includes('ghp_run_token')).toBe(false);
    expect(db.includes('sk-ant-run-key')).toBe(false);
  });

  it("pauses for approval and resumes on the reviewer's decision", async () => {
    const { api, manager } = await setup({ githubDefault: true });
    const created = await api('POST', '/api/runs', {
      repo: 'acme/web',
      task: SPEC,
      options: { requireApproval: true },
    });
    const { run } = (await created.json()) as { run: { id: string } };
    await manager.idle();

    const paused = (await (await api('GET', `/api/runs/${run.id}`)).json()) as {
      run: { status: string; review: { kind: string } };
    };
    expect(paused.run.status).toBe('awaiting_approval');
    expect(paused.run.review.kind).toBe('review');

    expect((await api('POST', `/api/runs/${run.id}/decision`, { action: 'revise' })).status).toBe(
      400,
    );
    await api('POST', `/api/runs/${run.id}/decision`, { action: 'approve' });
    await manager.idle();
    const done = (await (await api('GET', `/api/runs/${run.id}`)).json()) as {
      run: { status: string; review?: unknown };
    };
    expect(done.run.status).toBe('completed');
    expect(done.run.review).toBeUndefined();
    expect((await api('POST', `/api/runs/${run.id}/decision`, { action: 'approve' })).status).toBe(
      409,
    );
  });

  it('limits concurrency and queues the rest', async () => {
    const { manager, deps, store } = await setup({ maxConcurrentRuns: 1, githubDefault: true });
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const original = deps.engine.implement.getMockImplementation();
    deps.engine.implement.mockImplementationOnce(async (req) => {
      await gate;
      if (!original) throw new Error('no impl');
      return original(req);
    });

    const a = manager.create({ repo: 'acme/web', task: SPEC });
    const b = manager.create({ repo: 'acme/api', task: SPEC });
    await new Promise((r) => setTimeout(r, 50));
    expect(manager.stats()).toEqual({ active: 1, queued: 1, max: 1 });

    const cancelled = manager.cancel(b.id);
    expect(cancelled.status).toBe('cancelled');
    release();
    await manager.idle();
    expect(manager.stats()).toEqual({ active: 0, queued: 0, max: 1 });
    expect(store.get(a.id)?.status).toBe('completed');
  });

  it('fails runs on restart when their in-memory keys are gone', async () => {
    const { manager, store } = await setup();
    store.insert({
      id: 'r1',
      title: 't',
      repo: 'acme/web',
      input: { repo: 'acme/web', task: SPEC },
      status: 'running',
    });
    manager.recover();
    await manager.idle();
    expect(store.get('r1')?.status).toBe('failed');
    expect(store.get('r1')?.error).toMatch(/Run again/);
  });

  it('marks a run failed with the error when a node throws', async () => {
    const { manager, deps, store } = await setup({ githubDefault: true });
    deps.github.getDefaultBranch.mockRejectedValueOnce(new Error('Bad credentials'));
    const run = manager.create({ repo: 'acme/web', task: SPEC });
    await manager.idle();
    expect(store.get(run.id)).toMatchObject({ status: 'failed', error: 'Bad credentials' });
  });
});
