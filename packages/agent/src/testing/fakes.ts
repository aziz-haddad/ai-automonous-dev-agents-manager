import { vi } from 'vitest';
import type { AgentDeps } from '../deps.js';
import type { CodingRequest, CodingResult } from '../engine/claudeCode.js';
import type { Check } from '../integrations/checks.js';
import type { WorkspaceGit as Git } from '../integrations/git.js';
import type { CommandResult } from '../integrations/shell.js';
import type { Plan, Ticket } from '../types.js';

export const PLAN: Plan = {
  summary: 'Add a dark mode toggle',
  steps: ['Add a theme context', 'Add a toggle to the header'],
  branchSlug: 'dark mode toggle',
  prTitle: 'Add dark mode toggle',
};

export const JIRA_TICKET: Ticket = {
  id: 'WEB-42',
  title: 'Dark mode',
  description: 'Users want dark mode',
  url: 'https://acme.atlassian.net/browse/WEB-42',
  source: 'jira',
};

export function createFakeDeps(
  options: { changedFiles?: string[]; checkResults?: CommandResult[]; detected?: Check[] } = {},
) {
  const checkResults = [...(options.checkResults ?? [])];
  const tracker = {
    getIssue: vi.fn(async (_key: string) => JIRA_TICKET),
    addComment: vi.fn(async (_key: string, _text: string) => {}),
  };
  const engineCalls: CodingRequest[] = [];
  const deps = {
    planner: { plan: vi.fn<AgentDeps['planner']['plan']>(async () => PLAN) },
    engine: {
      implement: vi.fn<AgentDeps['engine']['implement']>(async (req): Promise<CodingResult> => {
        engineCalls.push(req);
        req.onEvent({ type: 'tool', message: 'Edit: src/App.tsx' });
        return {
          summary: `Done (call ${engineCalls.length})`,
          sessionId: 'sess-1',
          costUsd: 0.5,
          turns: 4,
        };
      }),
    },
    git: {
      clone: vi.fn<Git['clone']>(async () => {}),
      createBranch: vi.fn<Git['createBranch']>(async () => {}),
      changedFiles: vi.fn<Git['changedFiles']>(async () => options.changedFiles ?? ['src/App.tsx']),
      diffStat: vi.fn<Git['diffStat']>(async () => ' src/App.tsx | 10 +++++-----'),
      commitAll: vi.fn<Git['commitAll']>(async () => 'abc123'),
      push: vi.fn<Git['push']>(async () => {}),
    },
    github: {
      getDefaultBranch: vi.fn<AgentDeps['github']['getDefaultBranch']>(async () => 'main'),
      createPullRequest: vi.fn<AgentDeps['github']['createPullRequest']>(async () => ({
        number: 7,
        url: 'https://github.com/acme/web/pull/7',
      })),
    },
    jira: vi.fn<AgentDeps['jira']>(() => tracker),
    runCommand: vi.fn<AgentDeps['runCommand']>(
      async (): Promise<CommandResult> =>
        checkResults.shift() ?? { exitCode: 0, output: 'ok', timedOut: false },
    ),
    readOverview: vi.fn<AgentDeps['readOverview']>(
      async () => '<files count="1">src/App.tsx</files>',
    ),
    detectChecks: vi.fn<AgentDeps['detectChecks']>(
      async (): Promise<Check[]> => options.detected ?? [],
    ),
    credentials: vi.fn<AgentDeps['credentials']>(() => ({
      anthropicApiKey: 'sk-ant-test',
      githubToken: 'ghp_test',
      jira: { email: 'me@acme.com', apiToken: 'jira-token' },
    })),
    workspaceRoot: '/tmp/devagent-test',
  } satisfies AgentDeps;
  return { deps, tracker, engineCalls };
}
