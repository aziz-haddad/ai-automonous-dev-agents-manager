import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { z } from 'zod';
import { PLANNER_SYSTEM, plannerPrompt } from '../prompts.js';
import type { Plan, Ticket } from '../types.js';

export interface Planner {
  plan(
    ticket: Ticket,
    repoOverview: string,
    opts?: { apiKey?: string; signal?: AbortSignal },
  ): Promise<Plan>;
}

const PlanSchema = z.object({
  summary: z.string(),
  steps: z.array(z.string()),
  branchSlug: z.string(),
  prTitle: z.string(),
});

/** Planning is one structured-output call on the Messages API; the coding itself runs in Claude Code. */
export class ClaudePlanner implements Planner {
  constructor(
    private readonly model: string,
    private readonly client: Anthropic = new Anthropic(),
  ) {}

  async plan(
    ticket: Ticket,
    repoOverview: string,
    { apiKey, signal }: { apiKey?: string; signal?: AbortSignal } = {},
  ): Promise<Plan> {
    // A run that brings its own key gets its own client; otherwise the server's default.
    const client = apiKey ? new Anthropic({ apiKey }) : this.client;
    const response = await client.beta.messages.parse(
      {
        model: this.model,
        max_tokens: 16000,
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        output_config: { effort: 'medium', format: betaZodOutputFormat(PlanSchema) },
        system: PLANNER_SYSTEM,
        messages: [{ role: 'user', content: plannerPrompt(ticket, repoOverview) }],
      },
      { signal },
    );
    if (response.stop_reason === 'refusal') {
      throw new Error('Claude declined to plan this ticket.');
    }
    if (!response.parsed_output) throw new Error('The planner returned no plan.');
    return response.parsed_output;
  }
}
