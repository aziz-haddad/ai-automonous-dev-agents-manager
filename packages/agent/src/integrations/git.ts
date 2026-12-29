import { mkdir, rm } from 'node:fs/promises';
import { simpleGit } from 'simple-git';
import type { RepoRef } from '../types.js';

export interface GitIdentity {
  name: string;
  email: string;
}

export interface WorkspaceGit {
  clone(repo: RepoRef, baseBranch: string, dir: string, token?: string): Promise<void>;
  createBranch(dir: string, branch: string): Promise<void>;
  /** Files changed versus HEAD, including untracked ones. */
  changedFiles(dir: string): Promise<string[]>;
  diffStat(dir: string): Promise<string>;
  commitAll(dir: string, message: string): Promise<string>;
  push(dir: string, branch: string, repo: RepoRef, token?: string): Promise<void>;
}

/**
 * The token goes in a per-command `http.extraHeader`, so it is never written to `.git/config`
 * where Claude (which works in the same checkout) could read it.
 */
function authConfig(token?: string): string[] {
  if (!token) return [];
  const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
  return [`http.https://github.com/.extraheader=AUTHORIZATION: basic ${basic}`];
}

function redact(err: unknown, token?: string): Error {
  const message = err instanceof Error ? err.message : String(err);
  return new Error(token ? message.split(token).join('***') : message);
}

export class SimpleWorkspaceGit implements WorkspaceGit {
  constructor(private readonly identity: GitIdentity) {}

  async clone(repo: RepoRef, baseBranch: string, dir: string, token?: string): Promise<void> {
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    const url = `https://github.com/${repo.owner}/${repo.name}.git`;
    try {
      await simpleGit({ config: authConfig(token) }).clone(url, dir, [
        '--depth=50',
        '--branch',
        baseBranch,
      ]);
    } catch (err) {
      throw redact(err, token);
    }
    const git = simpleGit(dir);
    await git.addConfig('user.name', this.identity.name);
    await git.addConfig('user.email', this.identity.email);
  }

  async createBranch(dir: string, branch: string): Promise<void> {
    await simpleGit(dir).checkoutLocalBranch(branch);
  }

  async changedFiles(dir: string): Promise<string[]> {
    const status = await simpleGit(dir).status();
    return status.files.map((f) => f.path);
  }

  async diffStat(dir: string): Promise<string> {
    const git = simpleGit(dir);
    await git.add(['-A', '--intent-to-add']);
    return git.diff(['--stat', 'HEAD']);
  }

  async commitAll(dir: string, message: string): Promise<string> {
    const git = simpleGit(dir);
    await git.add(['-A']);
    const result = await git.commit(message);
    return result.commit;
  }

  async push(dir: string, branch: string, _repo: RepoRef, token?: string): Promise<void> {
    try {
      await simpleGit({ baseDir: dir, config: authConfig(token) }).push('origin', branch, [
        '--set-upstream',
      ]);
    } catch (err) {
      throw redact(err, token);
    }
  }
}
