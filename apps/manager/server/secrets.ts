import type { RunCredentials } from '@devagents/agent';

/**
 * Per-run credentials live only in this process's memory, never in SQLite or LangGraph
 * checkpoints. A restart forgets them; runs then fall back to the server's default credentials.
 */
export class SecretStore {
  private readonly secrets = new Map<
    string,
    { credentials: RunCredentials; useDefaults: boolean }
  >();

  constructor(private readonly defaults: RunCredentials = {}) {}

  /** `useDefaults: false` (public-demo visitors) means the run never borrows the server's keys. */
  set(runId: string, credentials: RunCredentials, { useDefaults = true } = {}): void {
    this.secrets.set(runId, { credentials, useDefaults });
  }

  /** The run's own credentials, falling back field by field to the server defaults. */
  resolve(runId: string): RunCredentials {
    const entry = this.secrets.get(runId);
    const own = entry?.credentials ?? {};
    if (entry && !entry.useDefaults) return own;
    return {
      anthropicApiKey: own.anthropicApiKey || this.defaults.anthropicApiKey,
      githubToken: own.githubToken || this.defaults.githubToken,
      jira: own.jira ?? this.defaults.jira,
    };
  }

  delete(runId: string): void {
    this.secrets.delete(runId);
  }
}
