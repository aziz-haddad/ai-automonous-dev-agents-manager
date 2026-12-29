import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { RunCredentials, RunInput } from '@devagents/agent';
import { type Context, Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { secureHeaders } from 'hono/secure-headers';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import { RateLimiter } from './rateLimit.js';
import { ConflictError, type ManagerEvent, NotFoundError, type RunManager } from './runManager.js';
import type { RunRecord, RunStore } from './store.js';

const ADMIN_COOKIE = 'devagents_session';
const VISITOR_COOKIE = 'devagents_visitor';

/** Who is calling: the owner of the deployment, or an anonymous public-demo visitor. */
export type Identity = { role: 'admin' } | { role: 'visitor'; id: string };

const optionalString = z
  .string()
  .trim()
  .transform((s) => s || undefined)
  .optional();

const AccessSchema = z
  .object({
    anthropicApiKey: optionalString,
    githubToken: optionalString,
    jiraEmail: optionalString,
    jiraApiToken: optionalString,
    jiraBaseUrl: optionalString,
  })
  .optional();

export const CreateRunSchema = z.object({
  repo: z.string().trim().min(3),
  task: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('jira'), issue: z.string().trim().min(3) }),
    z.object({ kind: z.literal('text'), text: z.string().trim().min(10).max(50_000) }),
  ]),
  access: AccessSchema,
  options: z
    .object({
      baseBranch: optionalString,
      checks: z.array(z.string().trim()).max(20).optional(),
      onCheckFailure: z.enum(['draft', 'block']).optional(),
      requireApproval: z.boolean().optional(),
      draftPr: z.boolean().optional(),
      dryRun: z.boolean().optional(),
      maxFixAttempts: z.number().int().min(0).max(5).optional(),
    })
    .optional(),
});

const DecisionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('approve') }),
  z.object({ action: z.literal('reject'), comment: z.string().trim().optional() }),
  z.object({ action: z.literal('revise'), comment: z.string().trim().min(3) }),
]);

function toCredentials(access: z.infer<typeof AccessSchema>): RunCredentials {
  return {
    anthropicApiKey: access?.anthropicApiKey,
    githubToken: access?.githubToken,
    jira:
      access?.jiraEmail && access.jiraApiToken
        ? { email: access.jiraEmail, apiToken: access.jiraApiToken, baseUrl: access.jiraBaseUrl }
        : undefined,
  };
}

function sameToken(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function canView(run: RunRecord, who: Identity): boolean {
  return who.role === 'admin' || run.owner === who.id || run.showcase;
}

export function canControl(run: RunRecord, who: Identity): boolean {
  return who.role === 'admin' || run.owner === who.id;
}

/** A run as the caller may see it: the owner session id never leaves the server. */
export function viewRun(run: RunRecord, who: Identity) {
  const { owner: _owner, ...rest } = run;
  return { ...rest, access: canControl(run, who) ? ('owner' as const) : ('viewer' as const) };
}

/** Fly.io puts the real client address in Fly-Client-IP; fall back to X-Forwarded-For. */
function clientIp(c: Context): string {
  return (
    c.req.header('fly-client-ip') ??
    c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ??
    'unknown'
  );
}

export interface DemoLimits {
  runsPerHour: number;
  maxRunMinutes: number;
  reviewTimeoutMinutes: number;
}

export interface AppOptions {
  manager: RunManager;
  store: RunStore;
  managerToken?: string;
  secureCookies?: boolean;
  /** Anyone may use the dashboard with their own keys; MANAGER_TOKEN then means admin. */
  publicDemo?: DemoLimits;
  /** What the server can fall back to when an admin run brings no credentials of its own. */
  defaults: { anthropic: boolean; github: boolean; jira: boolean; model: string };
}

type Env = { Variables: { identity: Identity } };

const NO_DEFAULTS = { anthropic: false, github: false, jira: false };

export function createApp({
  manager,
  store,
  managerToken,
  secureCookies,
  publicDemo,
  defaults,
}: AppOptions) {
  const app = new Hono<Env>();
  app.use(secureHeaders());
  const perVisitor = new RateLimiter(publicDemo?.runsPerHour ?? 0, 60 * 60_000);
  const perIp = new RateLimiter((publicDemo?.runsPerHour ?? 0) * 2, 60 * 60_000);

  const isAdmin = (c: Context<Env>) => {
    if (!managerToken) return !publicDemo; // no token configured: open dev mode
    const header = c.req.header('authorization')?.replace(/^Bearer\s+/i, '');
    const token = header ?? getCookie(c, ADMIN_COOKIE);
    return Boolean(token && sameToken(token, managerToken));
  };

  app.onError((err, c) => {
    if (err instanceof NotFoundError) return c.json({ error: err.message }, 404);
    if (err instanceof ConflictError) return c.json({ error: err.message }, 409);
    if (err instanceof z.ZodError) {
      return c.json({ error: 'Invalid request', issues: err.issues }, 400);
    }
    console.error(err);
    return c.json({ error: err.message }, 500);
  });

  app.get('/api/health', (c) => c.json({ ok: true }));

  app.post('/api/session', async (c) => {
    const { token } = z.object({ token: z.string() }).parse(await c.req.json());
    if (managerToken && !sameToken(token, managerToken)) {
      return c.json({ error: 'Wrong token' }, 401);
    }
    setCookie(c, ADMIN_COOKIE, token, {
      httpOnly: true,
      sameSite: 'Strict',
      secure: secureCookies,
      path: '/',
      maxAge: 60 * 60 * 24 * 7,
    });
    return c.json({ ok: true });
  });

  app.delete('/api/session', (c) => {
    deleteCookie(c, ADMIN_COOKIE, { path: '/' });
    return c.json({ ok: true });
  });

  // Resolve the caller. Private mode: admin or 401. Public demo: admin, or an anonymous visitor
  // session kept in an HttpOnly cookie (created on the first request).
  app.use('/api/*', async (c, next) => {
    if (isAdmin(c)) {
      c.set('identity', { role: 'admin' });
      return next();
    }
    if (!publicDemo) return c.json({ error: 'Unauthorized' }, 401);
    let id = getCookie(c, VISITOR_COOKIE);
    if (!id || !/^[0-9a-f-]{36}$/.test(id)) {
      id = randomUUID();
      setCookie(c, VISITOR_COOKIE, id, {
        httpOnly: true,
        sameSite: 'Lax',
        secure: secureCookies,
        path: '/',
        maxAge: 60 * 60 * 24 * 30,
      });
    }
    c.set('identity', { role: 'visitor', id });
    return next();
  });

  /** Looks a run up for the caller; a run they may not see is reported as not found. */
  const visibleRun = (c: Context<Env>): RunRecord => {
    const run = store.get(c.req.param('id') ?? '');
    if (!run || !canView(run, c.get('identity'))) throw new NotFoundError('Run not found');
    return run;
  };

  /** Like visibleRun, but showcase runs are read-only for visitors. */
  const controllableRun = (c: Context<Env>): RunRecord | undefined => {
    const run = visibleRun(c);
    return canControl(run, c.get('identity')) ? run : undefined;
  };

  const readOnly = (c: Context<Env>) => c.json({ error: 'This is a read-only showcase run' }, 403);

  app.get('/api/info', (c) => {
    const who = c.get('identity');
    return c.json({
      mode: publicDemo ? 'demo' : 'private',
      role: who.role,
      // Visitors never use the server's keys, so for them there are no defaults.
      defaults: who.role === 'admin' ? defaults : { ...NO_DEFAULTS, model: defaults.model },
      limits: publicDemo,
      concurrency: manager.stats(),
    });
  });

  app.get('/api/runs', (c) => {
    const who = c.get('identity');
    const runs = who.role === 'admin' ? store.list() : store.listVisible(who.id);
    return c.json({ runs: runs.map((r) => viewRun(r, who)), concurrency: manager.stats() });
  });

  app.post('/api/runs', async (c) => {
    const who = c.get('identity');
    const body = CreateRunSchema.parse(await c.req.json());
    const input: RunInput = { repo: body.repo, task: body.task, options: body.options };
    const credentials = toCredentials(body.access);
    const fallback = who.role === 'admin' ? defaults : NO_DEFAULTS;
    if (!credentials.anthropicApiKey && !fallback.anthropic) {
      return c.json({ error: 'A Claude API key is required.' }, 400);
    }
    if (!credentials.githubToken && !fallback.github) {
      return c.json({ error: 'A GitHub token is required.' }, 400);
    }
    if (body.task.kind === 'jira' && !credentials.jira && !fallback.jira) {
      return c.json({ error: 'Jira email and API token are required for a Jira task.' }, 400);
    }

    if (who.role === 'visitor' && publicDemo) {
      if (store.countActive(who.id) > 0) {
        return c.json({ error: 'The demo runs one agent per visitor at a time.' }, 429);
      }
      if (!perVisitor.allow(who.id) || !perIp.allow(clientIp(c))) {
        return c.json(
          { error: `The demo allows ${publicDemo.runsPerHour} runs per hour. Try again later.` },
          429,
        );
      }
    }

    try {
      const run = manager.create(input, credentials, {
        owner: who.role === 'visitor' ? who.id : undefined,
        useDefaults: who.role === 'admin',
      });
      return c.json({ run: viewRun(run, who) }, 201);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.get('/api/runs/:id', (c) => {
    const run = visibleRun(c);
    return c.json({ run: viewRun(run, c.get('identity')), events: store.events(run.id) });
  });

  app.post('/api/runs/:id/decision', async (c) => {
    const run = controllableRun(c);
    if (!run) return readOnly(c);
    const decision = DecisionSchema.parse(await c.req.json());
    return c.json({ run: viewRun(manager.decide(run.id, decision), c.get('identity')) });
  });

  app.post('/api/runs/:id/cancel', (c) => {
    const run = controllableRun(c);
    if (!run) return readOnly(c);
    return c.json({ run: viewRun(manager.cancel(run.id), c.get('identity')) });
  });

  app.post('/api/runs/:id/showcase', async (c) => {
    if (c.get('identity').role !== 'admin') return c.json({ error: 'Admins only' }, 403);
    const { showcase } = z.object({ showcase: z.boolean() }).parse(await c.req.json());
    const run = visibleRun(c);
    return c.json({ run: viewRun(manager.setShowcase(run.id, showcase), c.get('identity')) });
  });

  /** One stream per dashboard, filtered to the runs this caller may see. */
  app.get('/api/stream', (c) => {
    const who = c.get('identity');
    return streamSSE(c, async (stream) => {
      const send = (event: ManagerEvent) => {
        const run = event.kind === 'run' ? event.run : store.get(event.runId);
        if (!run || !canView(run, who)) return;
        const payload = event.kind === 'run' ? { kind: 'run', run: viewRun(run, who) } : event;
        void stream.writeSSE({ event: event.kind, data: JSON.stringify(payload) });
      };
      manager.on('change', send);
      const ping = setInterval(() => void stream.writeSSE({ event: 'ping', data: '' }), 25_000);
      await new Promise<void>((resolve) => stream.onAbort(resolve));
      clearInterval(ping);
      manager.off('change', send);
    });
  });

  return app;
}
