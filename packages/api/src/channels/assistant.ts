import { z } from 'zod';
import { slackRunActorSchema, channelActorMatchesChannel } from 'librechat-data-provider';
import type {
  ChannelRunAdmission,
  ChannelRunPrincipal,
  SlackAssistantThreadResult,
  SlackSuggestedPrompt,
} from 'librechat-data-provider';
import type { AgentChannelRecord, SlackAssistantContextStorage } from '@librechat/data-schemas';
import type { RequestHandler } from 'express';
import type { ChannelServiceGuard } from './types';

const MAX_SUGGESTED_PROMPTS = 4;
const MAX_PROMPT_TITLE_POINTS = 50;
const MAX_PROMPT_MESSAGE_POINTS = 2000;

const id = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^:\s/\\]+$/);
const threadKey = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[^:\s/\\]+:\d{1,10}\.\d{1,6}$/);

const assistantThreadBody = z
  .object({
    kind: z.enum(['started', 'context_changed']),
    actor: slackRunActorSchema,
    externalChannelId: id,
    externalThreadKey: threadKey,
    eventAtUs: z.number().int().positive().optional(),
    context: z
      .object({
        channelId: id.optional(),
        teamId: id.optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine((data) => data.externalThreadKey.startsWith(`${data.externalChannelId}:`));

function sanitizeText(raw: string): string {
  return raw
    .replace(/[\p{Cc}\p{Cf}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function clampCodePoints(value: string, max: number, ellipsis = false): string {
  const points = [...value];
  if (points.length <= max) return value;
  if (!ellipsis || max <= 1) return points.slice(0, max).join('');
  return `${points
    .slice(0, max - 1)
    .join('')
    .trimEnd()}…`;
}

/** Projects an agent's conversation starters into Slack's bounded suggested-prompts payload. */
export function formatSuggestedPrompts(
  starters?: readonly string[] | null,
): SlackSuggestedPrompt[] {
  if (!starters?.length) return [];
  const prompts: SlackSuggestedPrompt[] = [];
  for (const raw of starters) {
    if (typeof raw !== 'string') continue;
    const cleaned = sanitizeText(raw);
    if (!cleaned) continue;
    prompts.push({
      title: clampCodePoints(cleaned, MAX_PROMPT_TITLE_POINTS, true),
      message: clampCodePoints(cleaned, MAX_PROMPT_MESSAGE_POINTS),
    });
    if (prompts.length >= MAX_SUGGESTED_PROMPTS) break;
  }
  return prompts;
}

export interface SlackAssistantDependencies {
  guard: ChannelServiceGuard;
  context: SlackAssistantContextStorage;
  resolvePrincipal: (
    channel: AgentChannelRecord,
    actor: ChannelRunAdmission['actor'],
    options?: { slide?: boolean },
  ) => Promise<ChannelRunPrincipal | null>;
  getAgent: (agentId: string) => Promise<{
    id: string;
    name?: string | null;
    conversation_starters?: string[] | null;
  } | null>;
  now?: () => number;
}

export function createSlackAssistantHandlers(deps: SlackAssistantDependencies): {
  thread: RequestHandler;
} {
  const now = deps.now ?? Date.now;

  const thread = deps.guard(async (req, res, channel) => {
    res.set('Cache-Control', 'no-store');
    const parsed = assistantThreadBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'invalid_assistant_event' });
      return;
    }
    const { kind, actor, externalThreadKey, eventAtUs, context } = parsed.data;
    if (!channelActorMatchesChannel(channel, actor)) {
      res.status(403).json({ error: 'channel_actor_mismatch' });
      return;
    }
    // Enforce live per-user ACLs before storing thread context or disclosing agent starters.
    const principal = await deps.resolvePrincipal(channel, actor, { slide: true });
    if (!principal) {
      res.json({ authorized: false } satisfies SlackAssistantThreadResult);
      return;
    }
    const stored = await deps.context.upsert({
      tenantId: channel.tenantId || '_',
      channelId: channel.channelId,
      teamId: actor.teamId,
      externalUserId: actor.externalUserId,
      externalThreadKey,
      userId: principal.userId,
      viewedChannelId: context?.channelId,
      viewedTeamId: context?.teamId,
      ...(eventAtUs == null ? {} : { eventAtUs }),
      now: now(),
    });
    if (stored === 'closed') {
      res.json({ authorized: false } satisfies SlackAssistantThreadResult);
      return;
    }
    if (kind === 'context_changed') {
      res.json({ authorized: true } satisfies SlackAssistantThreadResult);
      return;
    }
    const agent = await deps.getAgent(channel.agentId);
    const suggestedPrompts = formatSuggestedPrompts(agent?.conversation_starters);
    res.json({
      authorized: true,
      ...(agent?.name ? { agentName: agent.name } : {}),
      ...(suggestedPrompts.length ? { suggestedPrompts } : {}),
    } satisfies SlackAssistantThreadResult);
  });

  return { thread };
}
