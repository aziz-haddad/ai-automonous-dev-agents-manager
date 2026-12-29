import type { RepoRef } from '../types.js';

/** Accepts `owner/name`, `https://github.com/owner/name(.git)` or `git@github.com:owner/name.git`. */
export function parseRepo(input: string): RepoRef {
  const trimmed = input
    .trim()
    .replace(/\/+$/, '')
    .replace(/\.git$/, '');
  const match =
    /^(?:https?:\/\/github\.com\/|git@github\.com:)?([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(
      trimmed,
    );
  if (!match?.[1] || !match[2]) {
    throw new Error(`Not a GitHub repository: "${input}". Use owner/name or a github.com URL.`);
  }
  return { owner: match[1], name: match[2] };
}

export function repoSlug(repo: RepoRef): string {
  return `${repo.owner}/${repo.name}`;
}

/** Makes a git-safe branch name such as `devagent/proj-12-add-dark-mode`. */
export function branchName(ticketId: string, slug: string): string {
  const clean = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
  const parts = [clean(ticketId), clean(slug)].filter(Boolean).join('-').slice(0, 60);
  return `devagent/${parts.replace(/-+$/, '') || 'task'}`;
}
