import { execFileSync } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { SimpleWorkspaceGit } from './git.js';
import { adfToMarkdown, JiraClient, parseJiraIssue, ticketFromText } from './jira.js';
import { readRepoOverview } from './overview.js';
import { branchName, parseRepo } from './repo.js';
import { runCommand, sanitizedEnv, tail } from './shell.js';

describe('parseRepo', () => {
  it.each([
    ['acme/web', 'acme', 'web'],
    ['https://github.com/acme/web.git', 'acme', 'web'],
    ['https://github.com/acme/my.repo/', 'acme', 'my.repo'],
    ['git@github.com:acme/web.git', 'acme', 'web'],
  ])('parses %s', (input, owner, name) => {
    expect(parseRepo(input)).toEqual({ owner, name });
  });

  it('rejects other hosts and junk', () => {
    expect(() => parseRepo('https://gitlab.com/acme/web')).toThrow(/Not a GitHub repository/);
    expect(() => parseRepo('web')).toThrow();
  });
});

describe('branchName', () => {
  it('builds a safe, bounded branch name', () => {
    expect(branchName('WEB-42', 'Dark Mode!')).toBe('devagent/web-42-dark-mode');
    expect(branchName('', '')).toBe('devagent/task');
    expect(branchName('X-1', 'a'.repeat(100)).length).toBeLessThanOrEqual(69);
  });
});

describe('parseJiraIssue', () => {
  it('accepts keys and browse or board URLs', () => {
    expect(parseJiraIssue('web-42')).toEqual({ key: 'WEB-42' });
    expect(parseJiraIssue('https://acme.atlassian.net/browse/WEB-42')).toEqual({
      key: 'WEB-42',
      baseUrl: 'https://acme.atlassian.net',
    });
    expect(
      parseJiraIssue(
        'https://acme.atlassian.net/jira/software/projects/WEB/boards/1?selectedIssue=WEB-7',
      ),
    ).toEqual({ key: 'WEB-7', baseUrl: 'https://acme.atlassian.net' });
  });

  it('rejects anything else', () => {
    expect(() => parseJiraIssue('not a ticket')).toThrow(/Not a Jira issue/);
  });
});

describe('adfToMarkdown', () => {
  it('converts the common Atlassian Document Format nodes', () => {
    const doc = {
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Goal' }] },
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'Use ' },
            { type: 'text', text: 'antd', marks: [{ type: 'code' }] },
            {
              type: 'text',
              text: ' docs',
              marks: [{ type: 'link', attrs: { href: 'https://ant.design' } }],
            },
          ],
        },
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'one' }] }],
            },
            {
              type: 'listItem',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'two' }] }],
            },
          ],
        },
        {
          type: 'codeBlock',
          attrs: { language: 'ts' },
          content: [{ type: 'text', text: 'let a = 1;' }],
        },
      ],
    };
    expect(adfToMarkdown(doc)).toBe(
      '## Goal\n\nUse `antd`[ docs](https://ant.design)\n\n- one\n- two\n\n```ts\nlet a = 1;\n```',
    );
  });
});

describe('JiraClient', () => {
  it('fetches an issue with basic auth and normalises it', async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json({
        key: 'WEB-42',
        fields: {
          summary: 'Dark mode',
          description: {
            type: 'doc',
            content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Please' }] }],
          },
          issuetype: { name: 'Story' },
          labels: ['ui'],
        },
      }),
    );
    const client = new JiraClient(
      { baseUrl: 'https://acme.atlassian.net/', email: 'me@acme.com', apiToken: 't' },
      fetchImpl as unknown as typeof fetch,
    );
    const ticket = await client.getIssue('WEB-42');
    expect(ticket).toEqual({
      id: 'WEB-42',
      title: 'Dark mode',
      description: 'Type: Story · Labels: ui\n\nPlease',
      url: 'https://acme.atlassian.net/browse/WEB-42',
      source: 'jira',
    });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toMatch(/^https:\/\/acme\.atlassian\.net\/rest\/api\/3\/issue\/WEB-42\?/);
    expect((init.headers as Record<string, string>).Authorization).toBe(
      `Basic ${Buffer.from('me@acme.com:t').toString('base64')}`,
    );
  });

  it('reports HTTP errors', async () => {
    const client = new JiraClient(
      { baseUrl: 'https://x', email: 'e', apiToken: 't' },
      (async () => new Response('', { status: 404 })) as unknown as typeof fetch,
    );
    await expect(client.getIssue('A-1')).rejects.toThrow('Jira returned 404 for A-1');
    await expect(client.addComment('A-1', 'hi')).rejects.toThrow(/404/);
  });
});

describe('ticketFromText', () => {
  it('uses the first heading as the title', () => {
    expect(ticketFromText('# Add search\n\nDetails')).toMatchObject({
      title: 'Add search',
      source: 'text',
    });
  });
  it('rejects an empty spec', () => {
    expect(() => ticketFromText('   ')).toThrow(/empty/);
  });
});

describe('shell', () => {
  it('strips secrets from the environment given to repo commands', () => {
    vi.stubEnv('GITHUB_TOKEN', 'secret');
    vi.stubEnv('ANTHROPIC_API_KEY', 'secret');
    vi.stubEnv('HARMLESS', 'yes');
    const env = sanitizedEnv();
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.HARMLESS).toBe('yes');
    vi.unstubAllEnvs();
  });

  it('runs a command and reports its exit code and output', async () => {
    const result = await runCommand('echo hello && exit 3', { cwd: os.tmpdir() });
    expect(result).toMatchObject({ exitCode: 3, timedOut: false });
    expect(result.output.trim()).toBe('hello');
  });

  it('kills commands that time out', async () => {
    const result = await runCommand('sleep 5', { cwd: os.tmpdir(), timeoutMs: 100 });
    expect(result.timedOut).toBe(true);
  });

  it('keeps the tail of long output', () => {
    expect(tail('abcdef', 3)).toBe('…(3 chars omitted)…\ndef');
  });
});

describe('SimpleWorkspaceGit and overview (on a local repo)', () => {
  it('reports changes, commits them and describes the repo', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'devagent-git-'));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: dir });
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 't@t');
    git('config', 'user.name', 't');
    await writeFile(path.join(dir, 'CLAUDE.md'), 'Use tabs.');
    git('add', '.');
    git('commit', '-qm', 'init');

    const ws = new SimpleWorkspaceGit({ name: 'DevAgent', email: 'd@a' });
    await ws.createBranch(dir, 'devagent/x');
    await writeFile(path.join(dir, 'new.ts'), 'export {};\n');
    expect(await ws.changedFiles(dir)).toEqual(['new.ts']);
    expect(await ws.diffStat(dir)).toContain('new.ts');
    expect(await ws.commitAll(dir, 'Add new.ts')).toMatch(/\w+/);
    expect(await ws.changedFiles(dir)).toEqual([]);

    const overview = await readRepoOverview(dir);
    expect(overview).toContain('<files count="2">');
    expect(overview).toContain('<file path="CLAUDE.md">\nUse tabs.');
  });
});
