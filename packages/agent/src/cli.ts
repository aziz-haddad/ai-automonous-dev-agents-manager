#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { createDefaultDeps, envCredentials } from './defaults.js';
import { loadDotEnv } from './env.js';
import { createDevAgentGraph, type GraphInput, resumeWith, startWith } from './graph.js';
import type { ReviewRequest } from './nodes.js';
import type { AgentEvent, ReviewDecision, RunInput, TaskSource } from './types.js';

const USAGE = `Usage: devagent --repo owner/name (--jira KEY|URL | --spec file.md | --text "...")
       [--base main] [--check "npm test" ...] [--no-checks] [--block-on-failure]
       [--approve] [--draft] [--dry-run]

Without --check, the checks run before push are detected from the repo (install, lint, typecheck, test).

Needs ANTHROPIC_API_KEY and GITHUB_TOKEN (plus JIRA_* for --jira) in the environment.`;

async function main() {
  loadDotEnv();
  const { values } = parseArgs({
    options: {
      repo: { type: 'string' },
      jira: { type: 'string' },
      spec: { type: 'string' },
      text: { type: 'string' },
      base: { type: 'string' },
      check: { type: 'string', multiple: true },
      'no-checks': { type: 'boolean', default: false },
      'block-on-failure': { type: 'boolean', default: false },
      approve: { type: 'boolean', default: false },
      draft: { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help || !values.repo) return console.log(USAGE);

  let task: TaskSource;
  if (values.jira) task = { kind: 'jira', issue: values.jira };
  else if (values.spec) task = { kind: 'text', text: await readFile(values.spec, 'utf8') };
  else if (values.text) task = { kind: 'text', text: values.text };
  else return console.log(USAGE);

  const input: RunInput = {
    repo: values.repo,
    task,
    options: {
      baseBranch: values.base,
      checks: values['no-checks'] ? [] : values.check,
      onCheckFailure: values['block-on-failure'] ? 'block' : 'draft',
      requireApproval: values.approve,
      draftPr: values.draft,
      dryRun: values['dry-run'],
    },
  };

  const creds = envCredentials();
  const graph = createDevAgentGraph(createDefaultDeps({ credentials: () => creds }));
  const config = { configurable: { thread_id: `cli-${Date.now()}` } };

  let next: GraphInput = startWith(input);
  for (;;) {
    for await (const [mode, chunk] of await graph.stream(next, {
      ...config,
      streamMode: ['custom', 'updates'],
    })) {
      if (mode === 'custom') print(chunk as AgentEvent);
    }
    const snapshot = await graph.getState(config);
    const pending = snapshot.tasks.flatMap((t) => t.interrupts)[0];
    if (!pending) {
      const { status, pullRequest, error } = snapshot.values;
      console.log(
        `\n${status}${pullRequest ? `: ${pullRequest.url}` : ''}${error ? ` (${error})` : ''}`,
      );
      return;
    }
    next = resumeWith(await askForReview(pending.value as ReviewRequest));
  }
}

function print(event: AgentEvent) {
  const icon = { phase: '▶', log: '·', tool: '  ⚙', claude: '  ✦', error: '✖' }[event.type];
  console.log(`${icon} ${event.message}`);
}

async function askForReview(request: ReviewRequest): Promise<ReviewDecision> {
  console.log(`\nReview ${request.branch}\n${request.diffStat}\n${request.summary}\n`);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question('[a]pprove, [r]evise, or [x] reject? ')).trim().toLowerCase();
    if (answer.startsWith('a')) return { action: 'approve' };
    if (answer.startsWith('r'))
      return { action: 'revise', comment: await rl.question('What should change? ') };
    return { action: 'reject' };
  } finally {
    rl.close();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
