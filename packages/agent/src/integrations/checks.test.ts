import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { customChecks, detectChecks } from './checks.js';

async function repo(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'devagent-checks-'));
  for (const [name, content] of Object.entries(files)) {
    await writeFile(path.join(dir, name), content);
  }
  return dir;
}

const pkg = (scripts: Record<string, string>) => JSON.stringify({ scripts });

describe('detectChecks', () => {
  it('uses the lockfile package manager and the lint, typecheck and test scripts', async () => {
    const dir = await repo({
      'package.json': pkg({
        lint: 'biome check .',
        typecheck: 'tsc',
        test: 'vitest',
        'test:run': 'vitest run',
      }),
      'pnpm-lock.yaml': '',
    });
    expect(await detectChecks(dir)).toEqual([
      { name: 'install', command: 'pnpm install --frozen-lockfile', setup: true },
      { name: 'lint', command: 'pnpm run lint' },
      { name: 'typecheck', command: 'pnpm run typecheck' },
      { name: 'test', command: 'pnpm run test:run' },
    ]);
  });

  it('uses npm ci with a package-lock and ignores the npm init placeholder test', async () => {
    const dir = await repo({
      'package.json': pkg({ lint: 'eslint .', test: 'echo "Error: no test specified" && exit 1' }),
      'package-lock.json': '{}',
    });
    expect(await detectChecks(dir)).toEqual([
      { name: 'install', command: 'npm ci', setup: true },
      { name: 'lint', command: 'npm run lint' },
    ]);
  });

  it('detects yarn and bun', async () => {
    const yarn = await repo({ 'package.json': pkg({ test: 'jest' }), 'yarn.lock': '' });
    expect((await detectChecks(yarn))[0]?.command).toBe('yarn install --frozen-lockfile');
    const bun = await repo({ 'package.json': pkg({ test: 'bun test' }), 'bun.lock': '' });
    expect((await detectChecks(bun))[1]?.command).toBe('bun run test');
  });

  it('returns nothing for a package without check scripts', async () => {
    expect(await detectChecks(await repo({ 'package.json': pkg({ dev: 'vite' }) }))).toEqual([]);
  });

  it('falls back to a Makefile check or test target', async () => {
    const dir = await repo({ Makefile: 'build:\n\tgo build\ntest:\n\tgo test ./...\n' });
    expect(await detectChecks(dir)).toEqual([{ name: 'test', command: 'make test' }]);
    expect(await detectChecks(await repo({ 'README.md': '' }))).toEqual([]);
  });
});

describe('customChecks', () => {
  it('names checks and drops blank entries', () => {
    expect(customChecks(['npm test'])).toEqual([{ name: 'checks', command: 'npm test' }]);
    expect(customChecks(['npm ci', ' ', 'npm test']).map((c) => c.command)).toEqual([
      'npm ci',
      'npm test',
    ]);
  });
});
