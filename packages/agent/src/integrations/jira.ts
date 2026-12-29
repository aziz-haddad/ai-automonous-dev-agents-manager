import type { Ticket } from '../types.js';

export interface JiraAuth {
  baseUrl: string;
  email: string;
  apiToken: string;
}

/** Splits a Jira reference (`PROJ-123` or `https://x.atlassian.net/browse/PROJ-123`) into parts. */
export function parseJiraIssue(input: string): { key: string; baseUrl?: string } {
  const trimmed = input.trim();
  const url = /^(https?:\/\/[^/]+)\/.*?(?:browse\/|selectedIssue=)([A-Z][A-Z0-9_]+-\d+)/i.exec(
    trimmed,
  );
  if (url?.[1] && url[2]) return { key: url[2].toUpperCase(), baseUrl: url[1] };
  if (/^[A-Z][A-Z0-9_]+-\d+$/i.test(trimmed)) return { key: trimmed.toUpperCase() };
  throw new Error(`Not a Jira issue key or URL: "${input}"`);
}

/** Minimal Atlassian Document Format node, enough to turn descriptions into Markdown. */
export interface AdfNode {
  type: string;
  text?: string;
  content?: AdfNode[];
  attrs?: Record<string, unknown>;
  marks?: { type: string; attrs?: Record<string, unknown> }[];
}

export function adfToMarkdown(node: AdfNode | null | undefined, depth = 0): string {
  if (!node) return '';
  const children = (sep = '') => (node.content ?? []).map((c) => adfToMarkdown(c, depth)).join(sep);
  switch (node.type) {
    case 'doc':
      return children('\n\n').trim();
    case 'paragraph':
      return children();
    case 'text': {
      let text = node.text ?? '';
      for (const mark of node.marks ?? []) {
        if (mark.type === 'code') text = `\`${text}\``;
        if (mark.type === 'strong') text = `**${text}**`;
        if (mark.type === 'em') text = `_${text}_`;
        if (mark.type === 'link' && typeof mark.attrs?.href === 'string') {
          text = `[${text}](${mark.attrs.href})`;
        }
      }
      return text;
    }
    case 'hardBreak':
      return '\n';
    case 'heading': {
      const level = typeof node.attrs?.level === 'number' ? node.attrs.level : 2;
      return `${'#'.repeat(level)} ${children()}`;
    }
    case 'bulletList':
    case 'orderedList':
      return (node.content ?? [])
        .map((item, i) => {
          const bullet = node.type === 'orderedList' ? `${i + 1}.` : '-';
          const body = (item.content ?? []).map((c) => adfToMarkdown(c, depth + 1)).join('\n');
          return `${'  '.repeat(depth)}${bullet} ${body.trimStart()}`;
        })
        .join('\n');
    case 'codeBlock': {
      const lang = typeof node.attrs?.language === 'string' ? node.attrs.language : '';
      return `\`\`\`${lang}\n${children()}\n\`\`\``;
    }
    case 'blockquote':
      return children('\n')
        .split('\n')
        .map((l) => `> ${l}`)
        .join('\n');
    case 'rule':
      return '---';
    default:
      return children(node.type.endsWith('List') ? '\n' : '');
  }
}

interface JiraIssueResponse {
  key: string;
  fields: {
    summary: string;
    description?: AdfNode | string | null;
    issuetype?: { name?: string };
    labels?: string[];
  };
}

export class JiraClient {
  constructor(
    private readonly auth: JiraAuth,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private headers(): Record<string, string> {
    const basic = Buffer.from(`${this.auth.email}:${this.auth.apiToken}`).toString('base64');
    return {
      Authorization: `Basic ${basic}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
    };
  }

  private url(path: string): string {
    return `${this.auth.baseUrl.replace(/\/+$/, '')}/rest/api/3${path}`;
  }

  async getIssue(key: string): Promise<Ticket> {
    const res = await this.fetchImpl(
      this.url(`/issue/${encodeURIComponent(key)}?fields=summary,description,issuetype,labels`),
      { headers: this.headers() },
    );
    if (!res.ok) throw new Error(`Jira returned ${res.status} for ${key}`);
    const issue = (await res.json()) as JiraIssueResponse;
    const { description } = issue.fields;
    const body = typeof description === 'string' ? description : adfToMarkdown(description);
    const meta = [
      issue.fields.issuetype?.name && `Type: ${issue.fields.issuetype.name}`,
      issue.fields.labels?.length && `Labels: ${issue.fields.labels.join(', ')}`,
    ].filter(Boolean);
    return {
      id: issue.key,
      title: issue.fields.summary,
      description: [meta.join(' · '), body].filter(Boolean).join('\n\n'),
      url: `${this.auth.baseUrl.replace(/\/+$/, '')}/browse/${issue.key}`,
      source: 'jira',
    };
  }

  /** Posts a plain-text comment (used to link the PR back to the issue). */
  async addComment(key: string, text: string): Promise<void> {
    const res = await this.fetchImpl(this.url(`/issue/${encodeURIComponent(key)}/comment`), {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({
        body: {
          type: 'doc',
          version: 1,
          content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
        },
      }),
    });
    if (!res.ok) throw new Error(`Jira comment failed with ${res.status}`);
  }
}

/** Turns a free-text spec into a ticket; the first Markdown heading or line becomes the title. */
export function ticketFromText(text: string): Ticket {
  const trimmed = text.trim();
  if (!trimmed) throw new Error('The task specification is empty.');
  const firstLine = trimmed.split('\n')[0] ?? '';
  const title = firstLine.replace(/^#+\s*/, '').slice(0, 120) || 'Untitled task';
  return { id: 'spec', title, description: trimmed, source: 'text' };
}
