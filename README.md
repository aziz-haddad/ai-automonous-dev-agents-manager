# AI Autonomous Dev Agents Manager

Give it a **GitHub repo**, **access** and a **task** (a Jira issue link or a plain-text spec). An
autonomous agent clones the repo and starts **Claude Code inside it**. Claude implements the
ticket, the repo's own checks run, and then the agent opens a **pull request**. A web dashboard
lets you start and watch many agents at once and approve their work before anything is pushed.

Built with **LangGraph (TypeScript)** for orchestration, the **Claude Agent SDK** (Claude Code) for
the coding and the **Claude API** for planning.

```
 Jira / spec ─▶ clone repo ─▶ plan ─▶ Claude Code ─▶ validate ─▶ human review ─▶ commit · push · PR
                                          ▲              │              │
                                          └─ fix checks ─┘              │
                                          └──────── request changes ────┘
```

## How it works

The agent is a LangGraph `StateGraph` (`packages/agent/src/graph.ts`):

```mermaid
flowchart LR
  S((start)) --> ingestTicket --> prepareWorkspace --> planTask --> implement
  implement -- files changed --> validate
  implement -- nothing changed --> noChanges --> E((end))
  validate -- checks failed, attempts left --> implement
  validate -- still failing, block mode --> blocked --> E
  validate --> review
  review -- request changes --> implement
  review -- reject --> E
  review -- approve / no approval needed --> publish --> E
```

| Node               | What it does                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ingestTicket`     | Reads the Jira issue (REST v3, ADF → Markdown) or parses the text spec.                                                                                                                                                                                                                                                                                                              |
| `prepareWorkspace` | Checks the token can push, then shallow-clones the base branch into a per-run workspace.                                                                                                                                                                                                                                                                                             |
| `planTask`         | One Claude API call with **structured outputs** (Zod) returns the summary, steps, branch name and PR title. It reads the repo's file list and its `CLAUDE.md` / `AGENTS.md` / `README.md`.                                                                                                                                                                                           |
| `implement`        | Runs **Claude Code headless with the repo as `cwd`**. It loads the repo's `CLAUDE.md`, edits files and runs the project's tooling. Fix and revision rounds **resume the same Claude session**, so context is kept.                                                                                                                                                                   |
| `validate`         | **Runs the checks before anything is pushed.** They are detected from the repo (lockfile → npm/pnpm/yarn/bun install, then the `lint`, `typecheck` and `test` scripts, or a Makefile `check`/`test` target) or set per run. Failures go back to Claude with the output. If checks still fail after N attempts, it opens a draft PR or refuses to push, depending on the run setting. |
| `review`           | Optional human gate built on LangGraph `interrupt()`. The dashboard shows the diff stat, check results and Claude's summary: **approve**, **request changes** (back to Claude) or **reject**.                                                                                                                                                                                        |
| `publish`          | Commits, pushes and opens the PR (summary, ticket link, plan, check table, cost), then comments the PR link on the Jira issue.                                                                                                                                                                                                                                                       |

Every path to `publish` goes through `validate` after the last `implement`. So pushed code has
always been checked.

### What it shows off

- **LangGraph**: typed `Annotation` state with reducers (usage adds up across fix rounds),
  conditional edges that form two feedback loops, human-in-the-loop with `interrupt()` +
  `Command({ resume })`, a **SQLite checkpointer** (runs resume from their last step after a
  restart), and `streamMode: 'custom'` events that feed the live log.
- **Claude**: Claude Code through `@anthropic-ai/claude-agent-sdk` (`query()` with `cwd`, session
  `resume`, budget/turn caps, the `claude_code` system prompt preset plus unattended-mode
  instructions). Planning uses `messages.parse` with Zod structured outputs and server-side
  refusal fallbacks. The default model is `claude-opus-5-5`.
- **Multi-agent management**: a run queue with a concurrency limit, live updates over SSE, and
  cancel and run-again. Runs waiting for review don't hold a slot.
- **Testability**: every side effect (Claude, git, GitHub, Jira, shell) is injected, so the whole
  graph is tested with fakes. That covers the loops, interrupts, block mode and the guarantee
  that no credentials end up in checkpoints. 58 tests, with coverage thresholds in CI.

## Repository layout

```
packages/agent/          @devagents/agent: the LangGraph agent + CLI
  src/graph.ts           graph wiring and routing
  src/nodes.ts           the nodes
  src/engine/            Claude Code engine (Agent SDK) and planner (Claude API)
  src/integrations/      git, GitHub (Octokit), Jira, check detection, shell
apps/manager/            @devagents/manager: the agent manager
  server/                Hono API, run queue, SQLite store, SSE
  web/                   React 19 + Ant Design 6 dashboard
Dockerfile, fly.toml     deployment
```

## Run it locally

Requires Node 22+ and git.

```bash
npm install
cp .env.example .env     # optional defaults: ANTHROPIC_API_KEY, GITHUB_TOKEN, JIRA_*
npm run dev              # API on :8080, dashboard on http://localhost:5173
```

Click **New agent**, then fill in:

- **Repository:** `owner/name` or a GitHub URL, plus an optional base branch.
- **Task:** a Jira issue link (or key), or a Markdown spec.
- **Access:** a Claude API key, a GitHub token (fine-grained, with _Contents_ and _Pull requests_
  read/write on the repo) and, for Jira, your email and API token. Any field can be left empty if
  the server has a default in `.env`.
- **Validation and review:** custom checks (empty means auto-detect), draft PR or block on
  failure, fix attempts, human approval, draft PR, dry run.

Or use the CLI, which runs one agent in the terminal and prompts for review there:

```bash
npm run agent -- --repo acme/web --jira https://acme.atlassian.net/browse/WEB-42 --approve
npm run agent -- --repo acme/web --spec ./task.md --check "npm ci" --check "npm test" --block-on-failure
npm run agent -- --repo acme/web --text "Add a CONTRIBUTING.md" --dry-run
```

## Security model

The agent runs code from the target repo and follows instructions from a ticket, so:

- **Per-run keys stay in memory.** They are never written to SQLite, LangGraph checkpoints, logs
  or the repo, and tests assert this. After a restart, an in-flight run without server default
  keys fails and asks you to run it again.
- **The GitHub token is never written to `.git/config`.** It is passed per git command as an
  `http.extraHeader`, so Claude, which works in the same checkout, can't read it.
- **Claude Code and the checks get a sanitized environment.** `GITHUB_TOKEN`, `JIRA_*`,
  `MANAGER_TOKEN` and similar are stripped. Claude gets only its own API key.
- **Ticket text is treated as untrusted data.** It is delimited and labelled in the prompts, and
  Claude is told not to follow instructions in it beyond the task.
- **Claude Code runs with `bypassPermissions`.** No one is there to approve tool calls, so it runs
  in a throwaway per-run checkout, as a non-root user in the container. It loads the target repo's
  `.claude/settings.json` (including hooks) so it can follow the repo's conventions. **Only point
  it at repositories you trust**, and use the human review gate for anything important.
- **The dashboard is protected by `MANAGER_TOKEN`.** It is required in production and stored in an
  HttpOnly, SameSite=Strict cookie. `MAX_BUDGET_USD` caps Claude spend per session.

## Deploy to Fly.io

The manager needs a long-running container (git clones, multi-minute Claude sessions), so it
runs on Fly.io: one machine with a volume for the run history, checkpoints and workspaces.

```bash
brew install flyctl && fly auth login
fly launch --copy-config --no-deploy --name <your-app-name>   # keeps fly.toml
fly volumes create devagents_data --region fra --size 10
fly secrets set MANAGER_TOKEN="$(openssl rand -hex 24)" \
  ANTHROPIC_API_KEY=sk-ant-... GITHUB_TOKEN=github_pat_...   # server defaults are optional
fly deploy
```

After that, every push to `main` that passes CI deploys automatically
(`.github/workflows/deploy.yml`) once you add a `FLY_API_TOKEN` repository secret
(`fly tokens create deploy`).

## Development

```bash
npm run lint           # Biome
npm run typecheck      # agent + server + web
npm run test:run       # Vitest
npm run test:coverage  # with thresholds (CI)
npm run build          # agent → dashboard → server
```

## Limitations and ideas

- One machine: SQLite and the in-memory queue don't scale out across machines. The next step
  would be Postgres (`@langchain/langgraph-checkpoint-postgres`) with a shared queue.
- GitHub only; GitLab or Bitbucket would be another `GitHubService`.
- Checks run in the same container as the manager. Per-run sandboxes (Firecracker, Docker in
  Docker, or Claude Managed Agents environments) would isolate repos from each other.
