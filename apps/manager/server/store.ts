import type { AgentEvent, ReviewRequest, RunInput, RunStatus } from '@devagents/agent';
import Database from 'better-sqlite3';

export interface RunRecord {
  id: string;
  title: string;
  repo: string;
  input: RunInput;
  status: RunStatus;
  phase?: string;
  prUrl?: string;
  branch?: string;
  error?: string;
  costUsd: number;
  turns: number;
  review?: ReviewRequest;
  /** Visitor session that started the run (public demo); undefined for admin runs. */
  owner?: string;
  /** Visible read-only to every visitor of the public demo. */
  showcase: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface StoredEvent extends AgentEvent {
  id: number;
  runId: string;
  at: string;
}

interface RunRow {
  id: string;
  title: string;
  repo: string;
  input: string;
  status: RunStatus;
  phase: string | null;
  pr_url: string | null;
  branch: string | null;
  error: string | null;
  cost_usd: number;
  turns: number;
  review: string | null;
  owner: string | null;
  showcase: number;
  created_at: string;
  updated_at: string;
}

interface EventRow {
  id: number;
  run_id: string;
  at: string;
  type: AgentEvent['type'];
  phase: string | null;
  message: string;
  data: string | null;
}

const COLUMNS: Record<string, keyof RunRow> = {
  title: 'title',
  status: 'status',
  phase: 'phase',
  prUrl: 'pr_url',
  branch: 'branch',
  error: 'error',
  costUsd: 'cost_usd',
  turns: 'turns',
  review: 'review',
  showcase: 'showcase',
};

function toRecord(row: RunRow): RunRecord {
  return {
    id: row.id,
    title: row.title,
    repo: row.repo,
    input: JSON.parse(row.input) as RunInput,
    status: row.status,
    phase: row.phase ?? undefined,
    prUrl: row.pr_url ?? undefined,
    branch: row.branch ?? undefined,
    error: row.error ?? undefined,
    costUsd: row.cost_usd,
    turns: row.turns,
    review: row.review ? (JSON.parse(row.review) as ReviewRequest) : undefined,
    owner: row.owner ?? undefined,
    showcase: row.showcase === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Run history and event log. LangGraph's own checkpoints live in a separate database. */
export class RunStore {
  private readonly db: Database.Database;

  constructor(file: string) {
    this.db = new Database(file);
    this.db.pragma('journal_mode = WAL');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        repo TEXT NOT NULL,
        input TEXT NOT NULL,
        status TEXT NOT NULL,
        phase TEXT,
        pr_url TEXT,
        branch TEXT,
        error TEXT,
        cost_usd REAL NOT NULL DEFAULT 0,
        turns INTEGER NOT NULL DEFAULT 0,
        review TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        at TEXT NOT NULL,
        type TEXT NOT NULL,
        phase TEXT,
        message TEXT NOT NULL,
        data TEXT
      );
      CREATE INDEX IF NOT EXISTS events_run ON events(run_id, id);
    `);
    // Columns added for the public demo; older databases get them on boot.
    const columns = (this.db.prepare('PRAGMA table_info(runs)').all() as { name: string }[]).map(
      (c) => c.name,
    );
    if (!columns.includes('owner')) this.db.exec('ALTER TABLE runs ADD COLUMN owner TEXT');
    if (!columns.includes('showcase')) {
      this.db.exec('ALTER TABLE runs ADD COLUMN showcase INTEGER NOT NULL DEFAULT 0');
    }
  }

  insert(
    run: Pick<RunRecord, 'id' | 'title' | 'repo' | 'input' | 'status'> & { owner?: string },
  ): RunRecord {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO runs (id, title, repo, input, status, owner, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        run.id,
        run.title,
        run.repo,
        JSON.stringify(run.input),
        run.status,
        run.owner ?? null,
        now,
        now,
      );
    return this.get(run.id) as RunRecord;
  }

  update(
    id: string,
    patch: Partial<Omit<RunRecord, 'id' | 'input' | 'repo' | 'createdAt'>>,
  ): RunRecord {
    const sets: string[] = [];
    const values: unknown[] = [];
    for (const [key, value] of Object.entries(patch)) {
      const column = COLUMNS[key];
      if (!column) continue;
      sets.push(`${column} = ?`);
      if (key === 'review') values.push(value ? JSON.stringify(value) : null);
      else if (key === 'showcase') values.push(value ? 1 : 0);
      else values.push(value ?? null);
    }
    sets.push('updated_at = ?');
    values.push(new Date().toISOString(), id);
    this.db.prepare(`UPDATE runs SET ${sets.join(', ')} WHERE id = ?`).run(...values);
    const run = this.get(id);
    if (!run) throw new Error(`Unknown run ${id}`);
    return run;
  }

  get(id: string): RunRecord | undefined {
    const row = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as RunRow | undefined;
    return row && toRecord(row);
  }

  list(limit = 200): RunRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM runs ORDER BY created_at DESC LIMIT ?')
      .all(limit) as RunRow[];
    return rows.map(toRecord);
  }

  /** Runs a visitor can see: their own plus the showcase. */
  listVisible(owner: string, limit = 200): RunRecord[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM runs WHERE owner = ? OR showcase = 1 ORDER BY created_at DESC LIMIT ?',
      )
      .all(owner, limit) as RunRow[];
    return rows.map(toRecord);
  }

  countActive(owner: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM runs
         WHERE owner = ? AND status IN ('queued', 'running', 'awaiting_approval')`,
      )
      .get(owner) as { n: number };
    return row.n;
  }

  withStatus(...statuses: RunStatus[]): RunRecord[] {
    const marks = statuses.map(() => '?').join(', ');
    const rows = this.db
      .prepare(`SELECT * FROM runs WHERE status IN (${marks}) ORDER BY created_at`)
      .all(...statuses) as RunRow[];
    return rows.map(toRecord);
  }

  addEvent(runId: string, event: AgentEvent): StoredEvent {
    const at = new Date().toISOString();
    const result = this.db
      .prepare(
        'INSERT INTO events (run_id, at, type, phase, message, data) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(
        runId,
        at,
        event.type,
        event.phase ?? null,
        event.message,
        event.data ? JSON.stringify(event.data) : null,
      );
    return { ...event, id: Number(result.lastInsertRowid), runId, at };
  }

  events(runId: string): StoredEvent[] {
    const rows = this.db
      .prepare('SELECT * FROM events WHERE run_id = ? ORDER BY id')
      .all(runId) as EventRow[];
    return rows.map((r) => ({
      id: r.id,
      runId: r.run_id,
      at: r.at,
      type: r.type,
      phase: r.phase ?? undefined,
      message: r.message,
      data: r.data ? (JSON.parse(r.data) as Record<string, unknown>) : undefined,
    }));
  }

  close(): void {
    this.db.close();
  }
}
