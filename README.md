# AI Autonomous Dev Agents Manager

**Live tool:** https://ai-dev-agents-manager.fly.dev (public demo: no sign-in, bring your own keys)

A web app for running autonomous coding agents. Each agent takes a task (a Jira issue or a
text spec) for a GitHub repository, works on it with Claude Code inside that repository, runs
the repository's checks, and opens a pull request.

![Dashboard with agents running, waiting for review and finished](docs/screenshots/dashboard.png)

| Live log of a running agent                                                         | Review before push                                                                                                |
| ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| ![Run detail: steps and Claude Code's live activity](docs/screenshots/run-live.png) | ![Review panel: checks, diff stat, Claude's summary, approve or request changes](docs/screenshots/run-review.png) |

| Starting an agent                                                                              |
| ---------------------------------------------------------------------------------------------- |
| ![New agent form: repository, Jira issue or spec, access keys](docs/screenshots/new-agent.png) |

<sub>Screenshots use sample data.</sub>

## What the manager does

- **Starts agents.** The _New agent_ form asks for:
  - **Repository:** `owner/name` or a GitHub URL, and optionally a base branch.
  - **Task:** a Jira issue link or key, or a Markdown spec.
  - **Access:** a Claude API key, a GitHub token and, for Jira tasks, a Jira email and API token.
  - **Options:** which checks to run, what happens when they fail, whether to require human
    approval, draft PR, dry run.
- **Runs several agents at once.** Up to `MAX_CONCURRENT_RUNS` run in parallel (3 by default) and
  the rest wait in a queue.
- **Shows each agent live:** current step, Claude's messages and tool calls, check results, cost,
  branch and PR link.
- **Lets you review before anything is pushed.** You see the diff stat, the check results and
  Claude's summary, then approve, request changes (sent back to Claude) or reject.
- **Keeps history.** Runs and their logs are stored in SQLite. A run interrupted by a restart
  continues from its last completed step.

## Public demo

The live tool is open to anyone:

- **Your own runs only.** Each browser gets an anonymous session and sees only the agents it
  started. Approve, reject and cancel are checked against that session on the server.
- **Showcase runs.** Runs the owner marks as showcase are visible to every visitor, read-only,
  so you can explore a finished run (steps, Claude's log, checks, PR) without entering keys.
- **Your own keys.** Visitor runs never use the server's keys. Your keys stay in memory for that
  run and are dropped when it ends.
- **Limits.** One agent at a time per visitor, 3 runs per hour, 30 minutes per run, a $5 Claude
  budget per session, and runs waiting for review are cancelled after an hour.

The owner signs in with `MANAGER_TOKEN` (_Admin sign in_) to see all runs and choose showcase
runs. Set `PUBLIC_DEMO=false` to make the whole app private again.

## How it works

```
Browser ──▶ Manager (Hono API + React dashboard)
              │  run queue · SQLite history · live updates over SSE
              ▼
            Agent run = one LangGraph thread (checkpointed after every step)
              │
              ├─ Jira REST API        read the ticket, comment the PR link
              ├─ git                  clone the repo into a per-run workspace, push the branch
              ├─ Claude API           plan the change (structured output)
              ├─ Claude Code          implement it, with the cloned repo as working directory
              └─ GitHub API           open the pull request
```

- **The manager** (`apps/manager`) queues runs, streams their events to the dashboard and
  resumes paused runs when you make a review decision.
- **The agent** (`packages/agent`) is a LangGraph state graph. Claude Code runs through the Claude
  Agent SDK inside the cloned repo, so it reads the repo's `CLAUDE.md`, edits files and runs the
  project's own commands.
- **Keys entered in the form** stay in server memory for that run only. They are never written to
  the database, the checkpoints or the repo. The GitHub token is not stored in `.git/config`, and
  it is removed from the environment Claude and the checks run in.

## The agent graph

Every agent runs this graph:

```mermaid
flowchart LR
  S((start)) --> ingestTicket --> prepareWorkspace --> planTask --> implement
  implement -- files changed --> validate
  implement -- no changes --> noChanges --> E((end))
  validate -- checks failed, attempts left --> implement
  validate -- still failing, block mode --> blocked --> E
  validate --> review
  review -- request changes --> implement
  review -- reject --> E
  review -- approved or no approval needed --> publish --> E
```

| Step                    | What happens                                                                                                                                                                                                    |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ingestTicket`          | Reads the Jira issue or parses the text spec.                                                                                                                                                                   |
| `prepareWorkspace`      | Checks the token can push to the repo, then clones the base branch.                                                                                                                                             |
| `planTask`              | Claude reads the ticket and the repo's file list and guides, and returns a plan, branch name and PR title.                                                                                                      |
| `implement`             | Claude Code makes the change in the repo. Fix and revision rounds continue the same Claude session.                                                                                                             |
| `validate`              | Runs the checks **before anything is pushed**: auto-detected (install, then the `lint`, `typecheck` and `test` scripts, or a Makefile target) or your own commands. Failures go back to Claude with the output. |
| `review`                | Optional. Pauses the run (LangGraph `interrupt`) until you approve, request changes or reject in the dashboard.                                                                                                 |
| `publish`               | Commits, pushes and opens the PR (summary, ticket link, plan, check results), then comments the link on the Jira issue.                                                                                         |
| `noChanges` / `blocked` | End the run as failed: Claude changed nothing, or checks still failed in block mode.                                                                                                                            |

If checks keep failing after the fix attempts, the PR is opened as a draft, or, in block mode,
nothing is pushed.

## Run locally

Requires Node 22+ and git.

```bash
npm install
cp .env.example .env   # optional server defaults: ANTHROPIC_API_KEY, GITHUB_TOKEN, JIRA_*
npm run dev            # dashboard on http://localhost:5173
```

A single agent can also run from the terminal:

```bash
npm run agent -- --repo acme/web --jira https://acme.atlassian.net/browse/WEB-42 --approve
npm run agent -- --repo acme/web --spec ./task.md --check "npm test" --block-on-failure
```

Before committing, run `npm run lint`, `npm run typecheck` and `npm run test:run`.

## Deploy

The app runs on Fly.io as one machine with a volume (`fly.toml`, `Dockerfile`):

```bash
fly launch --copy-config --no-deploy
fly volumes create devagents_data --region fra --size 10
fly secrets set MANAGER_TOKEN="$(openssl rand -hex 24)"
fly deploy
```

Pushes to `main` deploy automatically after CI passes once the repository has a `FLY_API_TOKEN`
secret.

## Caveat

Claude Code runs without asking for permission on each tool call, and it loads the target repo's
Claude settings. Only use it on repositories you trust, and turn on human approval for anything
that matters.
