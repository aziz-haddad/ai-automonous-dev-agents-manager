import { access, readFile } from 'node:fs/promises';
import path from 'node:path';

export interface Check {
  name: string;
  command: string;
  /** A failing setup check (e.g. dependency install) skips the remaining checks. */
  setup?: boolean;
}

const exists = (file: string) =>
  access(file).then(
    () => true,
    () => false,
  );

type PackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun';

async function packageManager(dir: string): Promise<{ pm: PackageManager; install: string }> {
  if (await exists(path.join(dir, 'pnpm-lock.yaml'))) {
    return { pm: 'pnpm', install: 'pnpm install --frozen-lockfile' };
  }
  if (await exists(path.join(dir, 'yarn.lock'))) {
    return { pm: 'yarn', install: 'yarn install --frozen-lockfile' };
  }
  if ((await exists(path.join(dir, 'bun.lockb'))) || (await exists(path.join(dir, 'bun.lock')))) {
    return { pm: 'bun', install: 'bun install --frozen-lockfile' };
  }
  if (await exists(path.join(dir, 'package-lock.json'))) return { pm: 'npm', install: 'npm ci' };
  return { pm: 'npm', install: 'npm install' };
}

/** Script names tried for each check, in order of preference (the first one present wins). */
const SCRIPT_CHECKS: { name: string; scripts: string[] }[] = [
  { name: 'lint', scripts: ['lint', 'check'] },
  { name: 'typecheck', scripts: ['typecheck', 'type-check', 'tsc', 'check-types'] },
  { name: 'test', scripts: ['test:run', 'test:ci', 'test'] },
];

/**
 * Works out how to validate a repository from its own tooling. Node projects get install +
 * lint/typecheck/test scripts; projects with a Makefile `check`/`test` target get that.
 */
export async function detectChecks(dir: string): Promise<Check[]> {
  const pkgPath = path.join(dir, 'package.json');
  if (await exists(pkgPath)) {
    const pkg = JSON.parse(await readFile(pkgPath, 'utf8')) as { scripts?: Record<string, string> };
    const scripts = pkg.scripts ?? {};
    const { pm, install } = await packageManager(dir);
    const checks: Check[] = [];
    for (const { name, scripts: candidates } of SCRIPT_CHECKS) {
      const script = candidates.find(
        (s) => scripts[s] && !/no test specified/.test(scripts[s] ?? ''),
      );
      if (script) checks.push({ name, command: `${pm} run ${script}` });
    }
    return checks.length ? [{ name: 'install', command: install, setup: true }, ...checks] : [];
  }

  const makefile = path.join(dir, 'Makefile');
  if (await exists(makefile)) {
    const text = await readFile(makefile, 'utf8');
    const target = ['check', 'test'].find((t) => new RegExp(`^${t}:`, 'm').test(text));
    if (target) return [{ name: target, command: `make ${target}` }];
  }
  return [];
}

/** Custom checks from the run options: one shell command per entry. */
export function customChecks(commands: string[]): Check[] {
  return commands
    .map((c) => c.trim())
    .filter(Boolean)
    .map((command, i) => ({ name: commands.length === 1 ? 'checks' : `check ${i + 1}`, command }));
}
