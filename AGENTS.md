# AGENTS.md

Guidance for AI coding agents working in this repo.

## Project

An autonomous dev agent (LangGraph TypeScript + Claude Code) and a manager that runs many of
them. npm workspaces:

- `packages/agent`: the LangGraph graph (`src/graph.ts`), nodes (`src/nodes.ts`), Claude
  engine and planner (`src/engine/`), integrations (`src/integrations/`) and CLI.
- `apps/manager`: Hono API + run queue (`server/`) and React 19 + Ant Design 6 dashboard (`web/`).

## Commands

```bash
npm run dev            # API :8080 + dashboard :5173
npm run lint           # Biome; must pass
npm run typecheck      # must pass
npm run test:run       # Vitest
npm run test:coverage  # thresholds enforced in CI
npm run build
```

Before finishing a task, run: `npm run lint && npm run typecheck && npm run test:run`.

## Conventions

- TypeScript strict, ESM with `.js` import suffixes; no `any`, no non-null assertions.
  `import type` for types.
- Biome formatting: single quotes, semicolons, 2 spaces, 100 columns.
- The manager imports the agent through `@devagents/agent`. The `development` export condition
  points at `src/` (dev, tests, typecheck) and the default points at `dist/` (production).
- Every side effect goes through `AgentDeps` (`packages/agent/src/deps.ts`), so new capabilities
  should be injected and faked in `src/testing/fakes.ts`, not imported directly in nodes.
- Graph changes need a test in `src/graph.test.ts` that runs the real graph with fake deps.
- Dashboard: antd components and theme tokens first, CSS Modules with `var(--ant-…)` second.

## Don'ts

- Never put secrets (API keys, tokens) in graph state, run options, the SQLite store or logs.
  Credentials are resolved per run from `SecretStore`, and a test checks they don't leak.
- Don't write the GitHub token into the clone URL or `.git/config`; use the per-command header in
  `integrations/git.ts`.
- Don't rename graph nodes to names that clash with state keys (LangGraph rejects that).
- Don't commit `.env`, `data/` or build output.
