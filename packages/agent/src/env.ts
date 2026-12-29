import { existsSync } from 'node:fs';
import path from 'node:path';

/** Loads the repo-root `.env` for local runs (production passes real environment variables). */
export function loadDotEnv(): void {
  if (process.env.NODE_ENV === 'production') return;
  for (const candidate of ['.env', '../.env', '../../.env']) {
    const file = path.resolve(process.cwd(), candidate);
    if (existsSync(file)) {
      process.loadEnvFile(file);
      return;
    }
  }
}
