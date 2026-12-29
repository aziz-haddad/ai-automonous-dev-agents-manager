import { timingSafeEqual } from 'node:crypto';
import type { RunCredentials, RunInput } from '@devagents/agent';
import { Hono, type MiddlewareHandler } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { secureHeaders } from 'hono/secure-headers';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import { ConflictError, type ManagerEvent, NotFoundError, type RunManager } from './runManager.js';
import type { RunStore } from './store.js';

const COOKIE = 'devagents_session';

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

export interface AppOptions {
  manager: RunManager;
  store: RunStore;
  managerToken?: string;
  secureCookies?: boolean;
  /** What the server can fall back to when a run brings no credentials of its own. */
  defaults: { anthropic: boolean; github: boolean; jira: boolean; model: string };
}

export function createApp({ manager, store, managerToken, secureCookies, defaults }: AppOptions) {
  const app = new Hono();
  app.use(secureHeaders());

  const requireAuth: MiddlewareHandler = async (c, next) => {
    if (!managerToken) return next();
    const header = c.req.header('authorization')?.replace(/^Bearer\s+/i, '');
    const token = header ?? getCookie(c, COOKIE);
    if (!token || !sameToken(token, managerToken)) return c.json({ error: 'Unauthorized' }, 401);
    return next();
  };

  app.onError((err, c) => {
    if (err instanceof NotFoundError) return c.json({ error: err.message }, 404);
    if (err instanceof ConflictError) return c.json({ error: err.message }, 409);
    if (err instanceof z.ZodError)
      return c.json({ error: 'Invalid request', issues: err.issues }, 400);
    console.error(err);
    return c.json({ error: err.message }, 500);
  });

  app.get('/api/health', (c) => c.json({ ok: true }));

  app.post('/api/session', async (c) => {
    const { token } = z.object({ token: z.string() }).parse(await c.req.json());
    if (managerToken && !sameToken(token, managerToken)) {
      return c.json({ error: 'Wrong token' }, 401);
    }
    setCookie(c, COOKIE, token, {
      httpOnly: true,
      sameSite: 'Strict',
      secure: secureCookies,
      path: '/',
      maxAge: 60 * 60 * 24 * 7,
    });
    return c.json({ ok: true });
  });

  app.delete('/api/session', (c) => {
    deleteCookie(c, COOKIE, { path: '/' });
    return c.json({ ok: true });
  });

  app.use('/api/*', requireAuth);

  app.get('/api/info', (c) => c.json({ defaults, concurrency: manager.stats() }));

  app.get('/api/runs', (c) => c.json({ runs: store.list(), concurrency: manager.stats() }));

  app.post('/api/runs', async (c) => {
    const body = CreateRunSchema.parse(await c.req.json());
    const input: RunInput = { repo: body.repo, task: body.task, options: body.options };
    const credentials = toCredentials(body.access);
    if (!credentials.anthropicApiKey && !defaults.anthropic) {
      return c.json({ error: 'A Claude API key is required (the server has no default).' }, 400);
    }
    if (!credentials.githubToken && !defaults.github) {
      return c.json({ error: 'A GitHub token is required (the server has no default).' }, 400);
    }
    if (body.task.kind === 'jira' && !credentials.jira && !defaults.jira) {
      return c.json({ error: 'Jira email and API token are required for a Jira task.' }, 400);
    }
    try {
      return c.json({ run: manager.create(input, credentials) }, 201);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.get('/api/runs/:id', (c) => {
    const run = store.get(c.req.param('id'));
    if (!run) return c.json({ error: 'Not found' }, 404);
    return c.json({ run, events: store.events(run.id) });
  });

  app.post('/api/runs/:id/decision', async (c) => {
    const decision = DecisionSchema.parse(await c.req.json());
    return c.json({ run: manager.decide(c.req.param('id'), decision) });
  });

  app.post('/api/runs/:id/cancel', (c) => c.json({ run: manager.cancel(c.req.param('id')) }));

  /** One stream for the whole dashboard: run changes and their log events. */
  app.get('/api/stream', (c) =>
    streamSSE(c, async (stream) => {
      const send = (event: ManagerEvent) =>
        void stream.writeSSE({ event: event.kind, data: JSON.stringify(event) });
      manager.on('change', send);
      const ping = setInterval(() => void stream.writeSSE({ event: 'ping', data: '' }), 25_000);
      await new Promise<void>((resolve) => stream.onAbort(resolve));
      clearInterval(ping);
      manager.off('change', send);
    }),
  );

  return app;
}
