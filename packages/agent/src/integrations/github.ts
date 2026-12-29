import { Octokit } from '@octokit/rest';
import type { PullRequestRef, RepoRef } from '../types.js';

export interface GitHubService {
  getDefaultBranch(repo: RepoRef, token?: string): Promise<string>;
  createPullRequest(
    repo: RepoRef,
    pr: { head: string; base: string; title: string; body: string; draft: boolean },
    token?: string,
  ): Promise<PullRequestRef>;
}

export class OctokitGitHub implements GitHubService {
  private client(token?: string): Octokit {
    if (!token) throw new Error('A GitHub token is required to read the repo and open the PR.');
    return new Octokit({ auth: token, userAgent: 'devagents-manager' });
  }

  async getDefaultBranch(repo: RepoRef, token?: string): Promise<string> {
    const { data } = await this.client(token).repos.get({ owner: repo.owner, repo: repo.name });
    if (!data.permissions?.push) {
      throw new Error(`The GitHub token cannot push to ${repo.owner}/${repo.name}.`);
    }
    return data.default_branch;
  }

  async createPullRequest(
    repo: RepoRef,
    pr: { head: string; base: string; title: string; body: string; draft: boolean },
    token?: string,
  ): Promise<PullRequestRef> {
    const { data } = await this.client(token).pulls.create({
      owner: repo.owner,
      repo: repo.name,
      ...pr,
    });
    return { number: data.number, url: data.html_url };
  }
}
