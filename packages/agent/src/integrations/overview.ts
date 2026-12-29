import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { simpleGit } from 'simple-git';

const GUIDES = ['CLAUDE.md', 'AGENTS.md', 'README.md'];
const MAX_FILES = 1500;
const MAX_GUIDE_CHARS = 8000;

/** A compact picture of the repo for the planner: tracked files plus its agent/readme guides. */
export async function readRepoOverview(dir: string): Promise<string> {
  const listing = await simpleGit(dir).raw(['ls-files']);
  const files = listing.split('\n').filter(Boolean);
  const shown = files.slice(0, MAX_FILES).join('\n');
  const more = files.length > MAX_FILES ? `\n…and ${files.length - MAX_FILES} more files` : '';

  const guides: string[] = [];
  for (const name of GUIDES) {
    try {
      const text = await readFile(path.join(dir, name), 'utf8');
      const clipped = text.length > MAX_GUIDE_CHARS ? `${text.slice(0, MAX_GUIDE_CHARS)}\n…` : text;
      guides.push(`<file path="${name}">\n${clipped}\n</file>`);
    } catch {
      // Not every repo has every guide.
    }
  }
  return `<files count="${files.length}">\n${shown}${more}\n</files>\n${guides.join('\n')}`;
}
