import { spawn } from 'node:child_process';

export interface CommandResult {
  exitCode: number;
  output: string;
  timedOut: boolean;
}

/** Environment variables that must never reach code the agent runs inside a target repo. */
const SECRET_ENV = /^(ANTHROPIC_|GITHUB_TOKEN|GH_TOKEN|JIRA_|MANAGER_TOKEN|FLY_)/;

export function sanitizedEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !SECRET_ENV.test(key)) env[key] = value;
  }
  return { ...env, CI: 'true', ...extra };
}

/** Keeps the end of long output, where test failures usually are. */
export function tail(text: string, max = 12_000): string {
  return text.length <= max ? text : `…(${text.length - max} chars omitted)…\n${text.slice(-max)}`;
}

export function runCommand(
  command: string,
  opts: { cwd: string; timeoutMs?: number; signal?: AbortSignal },
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn('bash', ['-lc', command], {
      cwd: opts.cwd,
      env: sanitizedEnv(),
      signal: opts.signal,
    });
    let output = '';
    let timedOut = false;
    const timer = setTimeout(
      () => {
        timedOut = true;
        child.kill('SIGKILL');
      },
      opts.timeoutMs ?? 15 * 60_000,
    );
    child.stdout.on('data', (d: Buffer) => {
      output += d.toString();
    });
    child.stderr.on('data', (d: Buffer) => {
      output += d.toString();
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code ?? 1, output: tail(output), timedOut });
    });
  });
}
