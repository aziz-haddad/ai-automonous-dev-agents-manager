import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDevAgentGraph } from '@devagents/agent';
import { createFakeDeps } from '@devagents/agent/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from './app.js';
import { RateLimiter } from './rateLimit.js';
import { RunManager } from './runManager.js';
import { SecretStore } from './secrets.js';
import { RunStore } from './store.js';

const TOKEN = 'admin-token-0123456789';
const KEYS = { anthropicApiKey: 'sk-ant-visitor', githubToken: 'ghp_visitor' };
const SPEC = { kind: 'text', text: '# Add search\nAdd a search box to the header.' } as const;
const stores: RunStore[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
});

async function setup(
  opts: { maxRunMs?: number; reviewTimeoutMs?: number; runsPerHour?: number } = {},
) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'devagents-demo-'));
  const fakes = createFakeDeps();
  // The server has default keys: visitors must still never be able to use them.
  const secrets = new SecretStore({ anthropicApiKey: 'sk-ant-SERVER', githubToken: 'ghp_SERVER' });
  const deps = { ...fakes.deps, credentials: (id: string) => secrets.resolve(id) };
  const store = new RunStore(path.join(dir, 'runs.db'));
  stores.push(store);
  const manager = new RunManager({
    graph: createDevAgentGraph(deps),
    store,
    secrets,
    maxConcurrentRuns: 3,
    workspaceRoot: path.join(dir, 'ws'),
    maxRunMs: opts.maxRunMs,
    reviewTimeoutMs: opts.reviewTimeoutMs,
  });
  const app = createApp({
    manager,
    store,
    managerToken: TOKEN,
    publicDemo: { runsPerHour: opts.runsPerHour ?? 3, maxRunMinutes: 30, reviewTimeoutMinutes: 60 },
    defaults: { anthropic: true, github: true, jira: false, model: 'claude-opus-5-5' },
  });

  /** A browser: keeps the visitor cookie it is given, like a real one. */
  function browser(opts: { admin?: boolean; ip?: string } = {}) {
    let cookie = '';
    return async (method: string, url: string, body?: unknown) => {
      const res = await app.request(url, {
        method,
        headers: {
          'Content-Type': 'application/json',
          'Fly-Client-IP': opts.ip ?? '203.0.113.1',
          ...(cookie ? { Cookie: cookie } : {}),
          ...(opts.admin ? { Authorization: `Bearer ${TOKEN}` } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const set = res.headers.get('set-cookie');
      if (set) cookie = set.split(';')[0] ?? '';
      return res;
    };
  }
  return { fakes, deps, store, manager, browser };
}

async function json<T>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

describe('public demo mode', () => {
  it('lets visitors in without a token, as visitors with no server defaults', async () => {
    const { browser } = await setup();
    const alice = browser();
    const info = await json<{ mode: string; role: string; defaults: Record<string, unknown> }>(
      await alice('GET', '/api/info'),
    );
    expect(info).toMatchObject({ mode: 'demo', role: 'visitor' });
    expect(info.defaults).toMatchObject({ anthropic: false, github: false });

    const admin = browser({ admin: true });
    expect(await json(await admin('GET', '/api/info'))).toMatchObject({
      role: 'admin',
      defaults: { anthropic: true },
    });
  });

  it("never lets a visitor's run borrow the server's keys", async () => {
    const { browser, manager, deps } = await setup();
    const alice = browser();
    const noKeys = await alice('POST', '/api/runs', { repo: 'acme/web', task: SPEC });
    expect(noKeys.status).toBe(400);

    await alice('POST', '/api/runs', { repo: 'acme/web', task: SPEC, access: KEYS });
    await manager.idle();
    expect(deps.engine.implement.mock.calls[0]?.[0].apiKey).toBe('sk-ant-visitor');
    expect(deps.git.push.mock.calls[0]?.[3]).toBe('ghp_visitor');
  });

  it('keeps each visitor to their own runs', async () => {
    const { browser, manager } = await setup();
    const alice = browser();
    const bob = browser({ ip: '203.0.113.2' });
    const created = await json<{ run: { id: string; access: string; owner?: string } }>(
      await alice('POST', '/api/runs', {
        repo: 'acme/web',
        task: SPEC,
        access: KEYS,
        options: { requireApproval: true },
      }),
    );
    expect(created.run.access).toBe('owner');
    expect(created.run.owner).toBeUndefined(); // session ids never leave the server
    await manager.idle();
    const id = created.run.id;

    expect((await json<{ runs: unknown[] }>(await bob('GET', '/api/runs'))).runs).toHaveLength(0);
    expect((await bob('GET', `/api/runs/${id}`)).status).toBe(404);
    expect((await bob('POST', `/api/runs/${id}/decision`, { action: 'approve' })).status).toBe(404);
    expect((await bob('POST', `/api/runs/${id}/cancel`)).status).toBe(404);

    expect((await json<{ runs: unknown[] }>(await alice('GET', '/api/runs'))).runs).toHaveLength(1);
    expect((await alice('POST', `/api/runs/${id}/decision`, { action: 'approve' })).status).toBe(
      200,
    );
    await manager.idle();

    const admin = browser({ admin: true });
    expect((await json<{ runs: unknown[] }>(await admin('GET', '/api/runs'))).runs).toHaveLength(1);
  });

  it('shows showcase runs to everyone, read-only', async () => {
    const { browser, manager } = await setup();
    const admin = browser({ admin: true });
    const { run } = await json<{ run: { id: string } }>(
      await admin('POST', '/api/runs', {
        repo: 'acme/web',
        task: SPEC,
        options: { requireApproval: true },
      }),
    );
    await manager.idle();

    const visitor = browser();
    expect((await visitor('POST', `/api/runs/${run.id}/showcase`, { showcase: true })).status).toBe(
      403,
    );
    expect((await visitor('GET', `/api/runs/${run.id}`)).status).toBe(404);

    await admin('POST', `/api/runs/${run.id}/showcase`, { showcase: true });
    const seen = await json<{ run: { access: string; showcase: boolean }; events: unknown[] }>(
      await visitor('GET', `/api/runs/${run.id}`),
    );
    expect(seen.run).toMatchObject({ access: 'viewer', showcase: true });
    expect(seen.events.length).toBeGreaterThan(0);
    const decide = await visitor('POST', `/api/runs/${run.id}/decision`, { action: 'approve' });
    expect(decide.status).toBe(403);
    expect((await visitor('POST', `/api/runs/${run.id}/cancel`)).status).toBe(403);
  });

  it('allows one active run per visitor and rate-limits runs per hour', async () => {
    const { browser, manager } = await setup({ runsPerHour: 2 });
    const alice = browser();
    const start = (options = {}) =>
      alice('POST', '/api/runs', { repo: 'acme/web', task: SPEC, access: KEYS, options });

    expect((await start({ requireApproval: true })).status).toBe(201);
    await manager.idle();
    const busy = await start();
    expect(busy.status).toBe(429);
    expect(await json(busy)).toEqual({ error: 'The demo runs one agent per visitor at a time.' });

    const { runs } = await json<{ runs: { id: string }[] }>(await alice('GET', '/api/runs'));
    await alice('POST', `/api/runs/${runs[0]?.id}/cancel`);
    expect((await start()).status).toBe(201);
    await manager.idle();
    expect((await start()).status).toBe(429);
  });

  it('stops runs that exceed the time limit', async () => {
    const { manager, store, deps } = await setup({ maxRunMs: 30 });
    deps.engine.implement.mockImplementationOnce(
      (req) =>
        new Promise((_, reject) =>
          req.signal?.addEventListener('abort', () => reject(new Error('aborted'))),
        ),
    );
    const run = manager.create({ repo: 'acme/web', task: SPEC }, KEYS, { owner: 'v1' });
    await manager.idle();
    expect(store.get(run.id)).toMatchObject({
      status: 'failed',
      error: 'Time limit of 0 minutes reached',
    });
  });

  it('cancels runs left waiting for review', async () => {
    const { manager, store } = await setup({ reviewTimeoutMs: 60_000 });
    const run = manager.create(
      { repo: 'acme/web', task: SPEC, options: { requireApproval: true } },
      KEYS,
      { owner: 'v1', useDefaults: false },
    );
    await manager.idle();
    expect(manager.expireStaleReviews()).toBe(0);
    expect(manager.expireStaleReviews(Date.now() + 61_000)).toBe(1);
    expect(store.get(run.id)?.status).toBe('cancelled');
  });
});

describe('RateLimiter', () => {
  it('allows `limit` hits per window per key', () => {
    const limiter = new RateLimiter(2, 1000);
    expect([limiter.allow('a', 0), limiter.allow('a', 1), limiter.allow('a', 2)]).toEqual([
      true,
      true,
      false,
    ]);
    expect(limiter.allow('b', 2)).toBe(true);
    expect(limiter.allow('a', 1001)).toBe(true);
    expect(new RateLimiter(0, 1000).allow('a')).toBe(true);
  });
});
