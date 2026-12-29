import type { Access, Decision, Run, RunEvent, RunOptions, ServerInfo, TaskSource } from './types';

export class UnauthorizedError extends Error {}

async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: 'same-origin',
  });
  if (res.status === 401) throw new UnauthorizedError('Please sign in');
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(data.error ?? `Request failed (${res.status})`);
  return data;
}

export const api = {
  login: (token: string) => request<{ ok: true }>('POST', '/api/session', { token }),
  logout: () => request<{ ok: true }>('DELETE', '/api/session'),
  info: () => request<ServerInfo>('GET', '/api/info'),
  runs: () => request<{ runs: Run[] }>('GET', '/api/runs'),
  run: (id: string) => request<{ run: Run; events: RunEvent[] }>('GET', `/api/runs/${id}`),
  create: (body: { repo: string; task: TaskSource; access: Access; options: RunOptions }) =>
    request<{ run: Run }>('POST', '/api/runs', body),
  decide: (id: string, decision: Decision) =>
    request<{ run: Run }>('POST', `/api/runs/${id}/decision`, decision),
  setShowcase: (id: string, showcase: boolean) =>
    request<{ run: Run }>('POST', `/api/runs/${id}/showcase`, { showcase }),
  cancel: (id: string) => request<{ run: Run }>('POST', `/api/runs/${id}/cancel`),
};
