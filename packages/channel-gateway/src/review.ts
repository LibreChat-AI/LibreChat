import { z } from 'zod';
import { isSlackReplyURL } from 'librechat-data-provider';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  Agents,
  ChannelRunView,
  ChannelRunActor,
  ResponseReviewDecision,
} from 'librechat-data-provider';
import type { PlainTextElement, ModalView, InputBlock, Button } from '@slack/types';
import type { SlackClient, SlackBlocks } from './slack';
import type { ChannelBundle, Review } from './types';
import type { ChannelClient } from './client';
import type { PostState } from './private';
import {
  POST_ACTION,
  PRIVATE_TEXTS,
  accessLost,
  postFailed,
  updateStopped,
  privateAnswer,
} from './private';
import { ServiceError, expectedServiceFailure as expectedFailure } from './transport';
import { IdentityFlow, safePrivateURL } from './identity';
import { sendPrivate } from './notice';

type PendingAction = NonNullable<Review['pendingAction']>;
type Question = Agents.AskUserQuestionRequest &
  Partial<Pick<Agents.AskUserQuestionBatchItem, 'id' | 'header'>>;
export interface ReviewInteraction {
  teamId: string;
  appId: string;
  actorId: string;
  channelId: string;
  /** The thread of the message whose button was clicked. */
  threadTs?: string;
  triggerId?: string;
  responseUrl?: string;
  view?: { callbackId: string; privateMetadata: string; values?: ReviewValues };
  /** Blocks of that message. Slack sends them back for a direct chat, not for a private reply. */
  blocks?: unknown;
}
export type ReviewValues = Record<
  string,
  Record<
    string,
    { value?: string; selected_option?: { value: string }; selected_options?: { value: string }[] }
  >
>;
export type ReviewAck =
  | { response_action: 'clear' }
  | { response_action: 'update'; view: ModalView }
  | { response_action: 'errors'; errors: Record<string, string> };
const controlSchema = z
  .object({ runId: z.string().min(1).max(256), revision: z.string().min(1).max(256) })
  .strict();
const postSchema = controlSchema.extend({ withoutFiles: z.literal(true).optional() }).strict();
type PostControl = z.infer<typeof postSchema>;
/** When to ask how a posted answer fares, one after the other. */
const FOLLOW_MS = [1000, 2000, 3000, 5000, 8000, 13_000, 20_000];
const referenceSchema = controlSchema
  .extend({
    actionId: z.string().min(1).max(256),
    channelId: z.string().min(1).max(256),
    actorId: z.string().min(1).max(256),
    expiresAt: z.number().finite(),
    savedIntentId: z.string().min(1).optional(),
  })
  .strict();
const choiceSchema = referenceSchema.extend({ choice: z.number().int().min(0).max(3) }).strict();
const inlineApprovalSchema = referenceSchema
  .extend({
    decision: z.enum(['approve', 'reject']),
    scope: z.enum(['once', 'session']),
  })
  .strict();
type Reference = z.infer<typeof referenceSchema>;
const modalContentLimit = 99; // Slack allows 100 blocks; reserve one for browser recovery.
const MAX_APPROVAL_CARD_FIELDS = 10;
const MAX_APPROVAL_FIELD_LENGTH = 400;
const MAX_APPROVAL_CARD_TOTAL_LENGTH = 2400;
const MAX_BUTTON_VALUE_LENGTH = 2000;

export const INLINE_APPROVAL_ACTION_IDS = [
  'channel_native_approve_once',
  'channel_native_approve_session',
  'channel_native_decline',
] as const;
class NativeDecisionError extends Error {
  constructor(
    readonly blockId: string,
    message: string,
  ) {
    super(message);
  }
}
const plain = (text: string): PlainTextElement => ({ type: 'plain_text', text });
const questions = (payload: Agents.AskUserQuestionInterruptPayload): Question[] =>
  payload.questions?.length ? payload.questions : [payload.question];
export const unavailableReview = (message?: string) =>
  notice(
    'Review unavailable',
    message ??
      'This action changed, expired, or is no longer authorized. A previous decision may already have been accepted and cannot be replaced. Close this window and check the latest thread status before trying again.',
  );
const EXHAUSTED =
  "You do not have enough balance left for this request. Your decision was not saved, and the request is still waiting. Once you have balance again, reopen the thread's review and decide again.";
const isExhausted = (error: unknown) =>
  error instanceof ServiceError && error.code === 'token_balance';
const CLOSED = 'This request is no longer open: it was answered or it ran out.';
/** The run is past what the pressed button asks about. */
const isClosed = (error: unknown) =>
  error instanceof ServiceError && error.code === 'run_action_unavailable';
const interruptedText = (error: unknown, appTitle: string): string | undefined =>
  error instanceof ServiceError && error.code === 'channel_run_interrupted'
    ? updateStopped(appTitle)
    : undefined;
const sectionSchema = z.object({
  type: z.literal('section'),
  text: z.object({ type: z.literal('plain_text'), text: z.string().min(1).max(3000) }),
});
/** The plain text a message of ours showed above its buttons. */
const shownText = (blocks: unknown): string[] =>
  Array.isArray(blocks)
    ? blocks.flatMap((block) => {
        const section = sectionSchema.safeParse(block);
        return section.success ? [section.data.text.text] : [];
      })
    : [];
function notice(title: string, text: string): ReviewAck {
  return {
    response_action: 'update',
    view: {
      type: 'modal',
      title: plain(title),
      close: plain('Close'),
      blocks: [{ type: 'section', text: plain(text) }],
    },
  };
}
function parseReference(value: string): Reference {
  if (value.length > 3000) throw new Error('Invalid private review reference');
  return referenceSchema.parse(JSON.parse(value));
}
function actor(interaction: ReviewInteraction, bundle: ChannelBundle): ChannelRunActor {
  if (
    !interaction.actorId ||
    interaction.teamId !== bundle.channel.slack.teamId ||
    interaction.appId !== bundle.channel.slack.appId
  )
    throw new Error('Review actor binding changed');
  return {
    teamId: interaction.teamId,
    appId: interaction.appId,
    externalUserId: interaction.actorId,
  };
}
function validReference(
  ref: Reference,
  interaction: ReviewInteraction,
  bundle: ChannelBundle,
): boolean {
  return (
    ref.actorId === interaction.actorId &&
    (!interaction.channelId || ref.channelId === interaction.channelId) &&
    ref.revision === bundle.channel.revision &&
    ref.expiresAt > Date.now()
  );
}
function matches(
  ref: Reference,
  review: Review,
): review is Review & { pendingAction: PendingAction } {
  return (
    !!review.pendingAction &&
    review.actionId === ref.actionId &&
    review.pendingAction.actionId === ref.actionId &&
    review.pendingAction.expiresAt === ref.expiresAt
  );
}
export function simpleChoices(action: PendingAction): boolean {
  const payload = action.payload;
  if (
    payload.type !== 'ask_user_question' ||
    payload.questions?.length ||
    payload.question.multiSelect
  )
    return false;
  const question = payload.question;
  return (
    !!question.options?.length &&
    question.options.length <= 4 &&
    question.question.length <= 2800 &&
    (question.description?.length ?? 0) <= 2800 &&
    question.options.every((option) => !!option.label && option.label.length <= 75)
  );
}

export function formatToolArguments(raw: unknown): {
  fields: Array<{ key: string; value: string }>;
  plainLines: string;
} {
  let source = raw;
  if (typeof source === 'string') {
    const rawText = source;
    const trimmed = rawText.trim();
    if (!trimmed) return { fields: [], plainLines: 'none' };
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) source = parsed;
      else return { fields: [{ key: 'Input', value: rawText }], plainLines: `Input: ${rawText}` };
    } catch {
      return { fields: [{ key: 'Input', value: rawText }], plainLines: `Input: ${rawText}` };
    }
  }
  if (source == null) return { fields: [], plainLines: 'none' };
  if (typeof source !== 'object' || Array.isArray(source)) {
    const value = typeof source === 'object' ? JSON.stringify(source) : String(source);
    return { fields: [{ key: 'Input', value }], plainLines: `Input: ${value}` };
  }
  const entries = Object.entries(source as Record<string, unknown>);
  if (!entries.length) return { fields: [], plainLines: 'none' };
  const fields = entries.map(([key, value]) => {
    let text: string;
    if (typeof value === 'string') text = value;
    else if (value === null || typeof value === 'number' || typeof value === 'boolean')
      text = String(value);
    else text = JSON.stringify(value) ?? '';
    return { key, value: text };
  });
  return {
    fields,
    plainLines: fields.map(({ key, value }) => `${key}: ${value}`).join('\n'),
  };
}

/**
 * True when a single tool-approval pause can be rendered as an inline key-value card without
 * truncating any argument or tool metadata. Larger or multi-call approvals use the modal or browser.
 */
export function simpleToolApproval(action: PendingAction): boolean {
  const payload = action.payload;
  if (payload.type !== 'tool_approval' || payload.action_requests.length !== 1) return false;
  const call = payload.action_requests[0];
  const config = payload.review_configs.find((item) => item.tool_call_id === call.tool_call_id);
  const allowed = config?.allowed_decisions ?? [];
  if (!allowed.includes('approve') && !allowed.includes('reject')) return false;
  if (!call.name || call.name.length > 120 || (call.description?.length ?? 0) > 500) return false;
  const { fields } = formatToolArguments(call.arguments);
  if (fields.length > MAX_APPROVAL_CARD_FIELDS) return false;
  let total = call.name.length + (call.description?.length ?? 0);
  for (const field of fields) {
    const combined = field.key.length + 1 + field.value.length;
    if (!field.key || combined > MAX_APPROVAL_FIELD_LENGTH) return false;
    total += combined;
  }
  return total <= MAX_APPROVAL_CARD_TOTAL_LENGTH;
}

/**
 * Builds an actor-private ephemeral key-value approval card using plain_text for all untrusted
 * tool names, descriptions, and arguments so Slack mrkdwn cannot be injected.
 */
export function approvalCardMessage(
  ref: Reference,
  action: PendingAction,
  reviewUrl: string | undefined,
  appTitle: string,
): { text: string; blocks: SlackBlocks } | null {
  if (
    action.actionId !== ref.actionId ||
    !action.expiresAt ||
    action.expiresAt <= Date.now() ||
    !simpleToolApproval(action) ||
    action.payload.type !== 'tool_approval'
  )
    return null;
  const call = action.payload.action_requests[0];
  const config = action.payload.review_configs.find(
    (item) => item.tool_call_id === call.tool_call_id,
  );
  const allowed = config?.allowed_decisions ?? [];
  const { fields } = formatToolArguments(call.arguments);
  const header = call.description
    ? `Tool approval requested: ${call.name}\n${call.description}`
    : `Tool approval requested: ${call.name}`;
  const blocks: SlackBlocks = [{ type: 'section', text: plain(header) }];
  if (fields.length) {
    blocks.push({
      type: 'section',
      fields: fields.map(({ key, value }) => plain(`${key}\n${value}`)),
    });
  } else {
    blocks.push({ type: 'context', elements: [plain('No arguments')] });
  }
  const elements: Button[] = [];
  if (allowed.includes('approve')) {
    const approveValue = JSON.stringify({ ...ref, decision: 'approve', scope: 'once' });
    if (approveValue.length > MAX_BUTTON_VALUE_LENGTH) return null;
    elements.push({
      type: 'button',
      style: 'primary',
      text: plain('Approve'),
      action_id: 'channel_native_approve_once',
      value: approveValue,
    });
    if (config?.allow_always === true) {
      const sessionValue = JSON.stringify({ ...ref, decision: 'approve', scope: 'session' });
      if (sessionValue.length > MAX_BUTTON_VALUE_LENGTH) return null;
      elements.push({
        type: 'button',
        text: plain('Approve for thread'),
        action_id: 'channel_native_approve_session',
        value: sessionValue,
      });
    }
  }
  if (allowed.includes('reject')) {
    const declineValue = JSON.stringify({ ...ref, decision: 'reject', scope: 'once' });
    if (declineValue.length > MAX_BUTTON_VALUE_LENGTH) return null;
    elements.push({
      type: 'button',
      style: 'danger',
      text: plain('Decline'),
      action_id: 'channel_native_decline',
      value: declineValue,
    });
  }
  const detailsValue = JSON.stringify({ runId: ref.runId, revision: ref.revision });
  if (detailsValue.length > MAX_BUTTON_VALUE_LENGTH) return null;
  elements.push({
    type: 'button',
    text: plain('Full details'),
    action_id: 'channel_native_write',
    value: detailsValue,
  });
  if (reviewUrl && safePrivateURL(reviewUrl)) {
    elements.push({
      type: 'button',
      text: plain(`Open in ${appTitle}`),
      action_id: 'channel_run_open',
      url: reviewUrl,
    });
  }
  blocks.push({ type: 'actions', elements });
  return {
    text: `Tool approval requested: ${call.name}`,
    blocks,
  };
}

export function reviewModal(ref: Reference, action: PendingAction): ModalView | null {
  if (action.actionId !== ref.actionId || !action.expiresAt || action.expiresAt <= Date.now())
    throw new Error('Review expired');
  const blocks: SlackBlocks = [];
  const payload = action.payload;
  if (payload.type === 'ask_user_question') {
    const batch = questions(payload);
    if (!batch.length || batch.length > 20) return null;
    for (const [i, question] of batch.entries()) {
      if (
        !question.question ||
        question.question.length > 2000 ||
        (question.description?.length ?? 0) > 2000 ||
        (question.options?.length ?? 0) > 100
      )
        return null;
      if (question.header) {
        if (question.header.length > 150) return null;
        blocks.push({ type: 'header', text: plain(question.header) });
      }
      blocks.push({ type: 'section', text: plain(question.question) });
      if (question.options?.length) {
        if (question.options.some((option) => !option.label || option.label.length > 75))
          return null;
        const options = question.options.map((option, n) => ({
          text: plain(option.label),
          value: String(n),
        }));
        const element: InputBlock['element'] = question.multiSelect
          ? { type: 'multi_static_select', action_id: 'choice', options }
          : { type: 'static_select', action_id: 'choice', options };
        blocks.push({
          type: 'input',
          block_id: `question_${i}`,
          label: plain('Choose an answer'),
          optional: true,
          element,
        });
      }
      if (question.description) blocks.push({ type: 'section', text: plain(question.description) });
      blocks.push({
        type: 'input',
        block_id: `question_${i}_text`,
        label: plain(question.options?.length ? 'Or write an answer' : 'Your answer'),
        optional: !!question.options?.length,
        element: {
          type: 'plain_text_input',
          action_id: 'answer',
          multiline: true,
          max_length: 3000,
        },
      });
    }
  } else if (payload.type === 'tool_approval') {
    if (!payload.action_requests.length || payload.action_requests.length > 20) return null;
    for (const [i, call] of payload.action_requests.entries()) {
      const { fields, plainLines } = formatToolArguments(call.arguments);
      const args = fields.length ? `Arguments:\n${plainLines}` : 'Arguments: none';
      const text = [call.name, call.description, args].filter(Boolean).join('\n');
      const config = payload.review_configs.find((item) => item.tool_call_id === call.tool_call_id);
      const allowed = config?.allowed_decisions ?? [];
      const options: Array<{ text: PlainTextElement; value: string }> = [];
      for (const value of new Set(allowed)) {
        if (value === 'approve') {
          options.push({ text: plain('Approve'), value: 'approve' });
          if (config?.allow_always === true)
            options.push({ text: plain('Approve for this thread'), value: 'approve_session' });
        } else if (value === 'reject') {
          options.push({ text: plain('Decline'), value: 'reject' });
        }
      }
      if (text.length > 2800 || !options.length) return null;
      blocks.push(
        { type: 'section', text: plain(text) },
        {
          type: 'input',
          block_id: `tool_${i}`,
          label: plain(
            config?.allow_always === true && allowed.includes('approve')
              ? 'Decision'
              : 'Decision for this call only',
          ),
          element: { type: 'radio_buttons', action_id: 'decision', options },
        },
      );
    }
  } else return null;
  if (blocks.length > modalContentLimit) return null;
  return {
    type: 'modal',
    callback_id: 'channel_native_review',
    private_metadata: JSON.stringify(ref),
    title: plain('Agent needs your input'),
    submit: plain('Send answer'),
    close: plain('Not now'),
    blocks,
  };
}

export function nativeDecision(
  action: PendingAction,
  values: ReviewValues,
): ResponseReviewDecision {
  const payload = action.payload;
  if (payload.type === 'tool_approval') {
    return {
      actionId: action.actionId,
      decisions: payload.action_requests.map((call, i) => {
        const selected = values[`tool_${i}`]?.decision?.selected_option?.value;
        const config = payload.review_configs.find(
          (item) => item.tool_call_id === call.tool_call_id,
        );
        const allowed = config?.allowed_decisions;
        if (selected === 'approve_session') {
          if (!allowed?.includes('approve') || config?.allow_always !== true)
            throw new NativeDecisionError(`tool_${i}`, 'Decision not allowed');
          return { tool_call_id: call.tool_call_id, decision: 'approve', scope: 'session' };
        }
        if ((selected !== 'approve' && selected !== 'reject') || !allowed?.includes(selected))
          throw new NativeDecisionError(`tool_${i}`, 'Decision not allowed');
        return { tool_call_id: call.tool_call_id, decision: selected, scope: 'once' };
      }),
    };
  }
  if (payload.type === 'tool_input') throw new Error('Unsupported review');
  const answers: Record<string, string> = {};
  const batch = questions(payload);
  if (!batch.length || batch.length > 20) throw new Error('Invalid question batch');
  let single = '';
  for (const [i, question] of batch.entries()) {
    const key = `question_${i}`;
    let answer = values[`${key}_text`]?.answer?.value?.trim() ?? '';
    const field = values[key]?.choice;
    const input = answer || !question.options?.length ? `${key}_text` : key;
    const selected = [
      ...(field?.selected_options ?? []),
      ...(field?.selected_option ? [field.selected_option] : []),
    ];
    if (
      (answer && selected.length) ||
      (!question.multiSelect && selected.length > 1) ||
      new Set(selected.map((option) => option.value)).size !== selected.length ||
      answer.length > 3000
    )
      throw new NativeDecisionError(input, 'Choose or write one answer');
    if (selected.length)
      answer = selected
        .map((option) => {
          if (!/^(0|[1-9][0-9]*)$/.test(option.value))
            throw new NativeDecisionError(key, 'Invalid choice');
          const selectedOption = question.options?.[Number(option.value)];
          if (!selectedOption) throw new NativeDecisionError(key, 'Invalid choice');
          return selectedOption.value;
        })
        .join(', ');
    if (!answer) throw new NativeDecisionError(input, 'Answer required');
    if (payload.questions?.length) {
      if (!question.id || Object.hasOwn(answers, question.id))
        throw new NativeDecisionError(input, 'Invalid question identifier');
      Object.defineProperty(answers, question.id, { value: answer, enumerable: true });
    } else single = answer;
  }
  return payload.questions?.length
    ? { actionId: action.actionId, answers }
    : { actionId: action.actionId, answer: single };
}

function decisionReceipt(
  ref: Reference,
  action: PendingAction,
  decision: ResponseReviewDecision,
): ModalView {
  const blocks: SlackBlocks = [
    {
      type: 'section',
      text: plain(
        'Your decision is saved. Continuation is not confirmed. Retry sends only this same saved decision; it cannot change the approval or answer.',
      ),
    },
  ];
  if (action.payload.type === 'tool_approval')
    for (const call of action.payload.action_requests.slice(0, 20)) {
      const accepted = decision.decisions?.find(
        (item) => item.tool_call_id === call.tool_call_id,
      )?.decision;
      let label = 'Decision received';
      if (accepted === 'approve') label = 'Tool call approved';
      if (accepted === 'reject') label = 'Tool call declined';
      blocks.push({
        type: 'section',
        text: plain(`${label}: ${[...call.name].slice(0, 200).join('')}`),
      });
    }
  if (action.payload.type === 'tool_approval' && action.payload.action_requests.length > 20) {
    blocks.push({ type: 'section', text: plain(decisionConfirmation(action, decision)) });
  }
  if (blocks.length > modalContentLimit) throw new Error('Saved review exceeds modal budget');
  return {
    type: 'modal',
    title: plain('Decision received'),
    close: plain('Close'),
    callback_id: 'channel_native_review',
    private_metadata: JSON.stringify(ref),
    submit: plain('Retry continuation'),
    blocks,
  };
}
function decisionConfirmation(action: PendingAction, decision: ResponseReviewDecision): string {
  if (action.payload.type !== 'tool_approval') return 'Answer received.';
  const approved = decision.decisions?.filter((item) => item.decision === 'approve') ?? [];
  const declined = decision.decisions?.filter((item) => item.decision === 'reject') ?? [];
  if (approved.length === 1 && !declined.length) {
    return approved[0].scope === 'session'
      ? 'Tool call approved for this thread.'
      : 'Tool call approved.';
  }
  if (declined.length === 1 && !approved.length) return 'Tool call declined.';
  return `Tool calls approved: ${approved.length}; declined: ${declined.length}.`;
}

export class ReviewFlow {
  private readonly identity: IdentityFlow;
  constructor(
    private readonly client: ChannelClient,
    private readonly slack: SlackClient,
  ) {
    this.identity = new IdentityFlow(client, slack);
  }

  private get appTitle(): string {
    return this.client.config.APP_TITLE;
  }

  async control(
    actionId: string,
    value: string,
    interaction: ReviewInteraction,
    bundle: ChannelBundle,
    signal?: AbortSignal,
  ): Promise<void> {
    const caller = actor(interaction, bundle);
    if (value.length > 1024 || !interaction.channelId) throw new Error('Invalid run control');
    const control = (actionId === POST_ACTION ? postSchema : controlSchema).parse(
      JSON.parse(value),
    );
    if (control.revision !== bundle.channel.revision)
      return this.reject(interaction, bundle, signal);
    try {
      if (actionId === 'channel_run_cancel') {
        if (
          !(
            await this.client.cancel(
              control.runId,
              caller,
              control.revision,
              interaction.channelId,
              signal,
            )
          ).cancellationRequested
        )
          throw new Error('Cancellation was not accepted');
        return this.identity.notify(
          interaction.channelId,
          interaction.actorId,
          'Cancellation requested. Work that has already completed cannot be undone; the final status will appear in this thread.',
          bundle,
          undefined,
          signal,
          interaction.threadTs,
        );
      }
      if (actionId === 'channel_run_retry') {
        const retried = await this.client.retry(
          control.runId,
          caller,
          control.revision,
          interaction.channelId,
          signal,
        );
        if (!retried.runId) throw new Error('Retry was not accepted');
        return this.identity.notify(
          interaction.channelId,
          interaction.actorId,
          retried.duplicate ? 'This request is already being retried.' : 'Retrying your request.',
          bundle,
          undefined,
          signal,
          interaction.threadTs,
        );
      }
      if (actionId === POST_ACTION)
        return await this.post(control, caller, interaction, bundle, signal);
      if (actionId !== 'channel_run_review' && actionId !== 'channel_native_write')
        throw new Error('Unsupported run control');
      let review: Review;
      try {
        review = await this.client.review(
          control.runId,
          caller,
          control.revision,
          interaction.channelId,
          signal,
        );
      } catch (error) {
        if (!(error instanceof ServiceError && error.status === 400)) throw error;
        review = await this.client.review(
          control.runId,
          caller,
          control.revision,
          undefined,
          signal,
        );
      }
      if (review.pendingAction) {
        if (!review.pendingAction.expiresAt) throw new Error('Review expiry unavailable');
        const ref: Reference = {
          ...control,
          actionId: review.actionId,
          channelId: interaction.channelId,
          actorId: interaction.actorId,
          expiresAt: review.pendingAction.expiresAt,
        };
        if (!matches(ref, review) || !validReference(ref, interaction, bundle))
          throw new Error('Review changed');
        if (
          !review.pendingDecision &&
          actionId !== 'channel_native_write' &&
          simpleChoices(review.pendingAction)
        ) {
          return this.choices(ref, review.pendingAction, bundle, signal, interaction.threadTs);
        }
        if (
          !review.pendingDecision &&
          actionId !== 'channel_native_write' &&
          simpleToolApproval(review.pendingAction)
        ) {
          const card = approvalCardMessage(ref, review.pendingAction, review.url, this.appTitle);
          if (card) {
            try {
              await sendPrivate(
                this.slack,
                bundle.credentials.botToken,
                {
                  channel: ref.channelId,
                  user: ref.actorId,
                  ...(interaction.threadTs ? { thread_ts: interaction.threadTs } : {}),
                  ...card,
                },
                signal,
              );
              return;
            } catch (error) {
              if (signal?.aborted) throw error;
              // Fall through to the modal or actor-private browser path when delivery fails.
            }
          }
        }
        if (interaction.triggerId) {
          let modal: ModalView | null;
          if (review.pendingDecision) {
            if (
              !review.pendingDecision.intentId ||
              review.pendingDecision.decision.actionId !== ref.actionId
            )
              throw new Error('Invalid saved decision');
            ref.savedIntentId = review.pendingDecision.intentId;
            modal = decisionReceipt(ref, review.pendingAction, review.pendingDecision.decision);
          } else modal = reviewModal(ref, review.pendingAction);
          if (modal) {
            if (safePrivateURL(review.url)) {
              modal.blocks.push({
                type: 'actions',
                elements: [
                  {
                    type: 'button',
                    text: plain(`Open in ${this.appTitle}`),
                    action_id: 'channel_run_open',
                    url: review.url,
                  },
                ],
              });
            }
            try {
              await this.slack.openView(
                bundle.credentials.botToken,
                interaction.triggerId,
                modal,
                signal,
              );
              return;
            } catch (error) {
              if (signal?.aborted) throw error;
              // No decision was submitted. The actor-private browser path remains usable.
            }
          }
        }
      }
      if (!safePrivateURL(review.url) || !review.actionId)
        throw new Error('Invalid private review link');
      await this.identity.keep(
        interaction.channelId,
        interaction.actorId,
        `Review this request in ${this.appTitle}. Approval or sign-in happens there; no action was approved in Slack.`,
        bundle,
        { label: `Review in ${this.appTitle}`, action: 'channel_run_open', url: review.url },
        signal,
        interaction.threadTs,
      );
    } catch (error) {
      const stopped = interruptedText(error, this.appTitle);
      if (stopped) return this.rejectStopped(control.runId, stopped, interaction, bundle, signal);
      if (!expectedFailure(error)) throw error;
      if (actionId === 'channel_native_write' && isClosed(error))
        return this.close(interaction, bundle, signal);
      await this.reject(interaction, bundle, signal);
    }
  }

  /** Sends the answer a person saw to the channel, once, and says on their copy how that goes. */
  private async post(
    control: PostControl,
    caller: ChannelRunActor,
    interaction: ReviewInteraction,
    bundle: ChannelBundle,
    signal?: AbortSignal,
  ): Promise<void> {
    let answer: Awaited<ReturnType<ChannelClient['post']>>;
    try {
      answer = await this.client.post(control, caller, signal);
    } catch (error) {
      const code = error instanceof ServiceError ? error.code : '';
      const texts: Record<string, string> = {
        private_run: PRIVATE_TEXTS.stopped,
        run_already_posted: 'You already posted this answer.',
        run_post_failed: postFailed(this.appTitle),
        run_answer_gone: `This answer is not available any more. If you did not delete the chat, it is in your ${this.appTitle} chats.`,
        channel_action_forbidden: 'Only the person who asked can post this answer.',
        channel_authority_changed: accessLost(this.appTitle),
      };
      if (!texts[code]) throw error;
      return this.reject(interaction, bundle, signal, texts[code]);
    }
    const { run, missing } = answer;
    if (!missing) {
      if (await this.redraw(run, 'posting', interaction, signal))
        void this.follow(control, caller, run, interaction);
      return;
    }
    if (await this.redraw(run, { missing }, interaction, signal)) return;
    const message = privateAnswer(run, this.appTitle, { missing }).at(-1);
    if (!message) return;
    const { channelId: channel, actorId: user, threadTs } = interaction;
    await sendPrivate(
      this.slack,
      bundle.credentials.botToken,
      { channel, user, ...message, ...(threadTs ? { thread_ts: threadTs } : {}) },
      signal,
    );
  }

  /** Says on the person's copy whether the answer arrived. Best effort: what went wrong is also
   * said in a message of its own, and until then the copy says that it is on its way. */
  private async follow(
    control: PostControl,
    caller: ChannelRunActor,
    run: ChannelRunView,
    interaction: ReviewInteraction,
  ): Promise<void> {
    for (const wait of FOLLOW_MS) {
      await delay(wait, undefined, { ref: false });
      try {
        await this.client.post(control, caller);
      } catch (error) {
        const code = error instanceof ServiceError ? error.code : '';
        if (code === 'run_already_posted') {
          await this.redraw(run, 'posted', interaction);
          return;
        }
        if (['run_post_failed', 'run_answer_gone', 'channel_authority_changed'].includes(code)) {
          await this.redraw(run, 'failed', interaction);
          return;
        }
      }
    }
  }

  /** Draws the end of the person's copy again, where the button is. */
  private async redraw(
    run: ChannelRunView,
    state: PostState,
    interaction: ReviewInteraction,
    signal?: AbortSignal,
  ): Promise<boolean> {
    try {
      const last = privateAnswer(run, this.appTitle, state).at(-1);
      return Boolean(
        last?.blocks && (await this.replace(interaction, last.text, last.blocks, signal)),
      );
    } catch {
      return false;
    }
  }

  /** Replaces the pressed message by plain lines, so that no button stays on it. */
  private replaceAsked(
    interaction: ReviewInteraction,
    text: string,
    lines: string[],
    signal?: AbortSignal,
  ): Promise<boolean> {
    const blocks: SlackBlocks = lines.map((line) => ({ type: 'section', text: plain(line) }));
    return this.replace(interaction, text, blocks, signal);
  }

  private async replace(
    { responseUrl }: ReviewInteraction,
    text: string,
    blocks: SlackBlocks,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (!responseUrl || !isSlackReplyURL(responseUrl)) return false;
    try {
      await this.slack.replacePrivateReply(responseUrl, { text, blocks }, signal);
      return true;
    } catch {
      return false;
    }
  }

  private async close(
    interaction: ReviewInteraction,
    bundle: ChannelBundle,
    signal?: AbortSignal,
  ): Promise<void> {
    const lines = [...shownText(interaction.blocks), CLOSED];
    if (await this.replaceAsked(interaction, CLOSED, lines, signal)) return;
    await this.reject(interaction, bundle, signal);
  }

  private async reject(
    interaction: ReviewInteraction,
    bundle: ChannelBundle,
    signal?: AbortSignal,
    text = 'This action is unavailable, expired, or not authorized for you. Check the latest reply in this thread.',
  ): Promise<void> {
    await this.identity.notify(
      interaction.channelId,
      interaction.actorId,
      text,
      bundle,
      undefined,
      signal,
      interaction.threadTs,
    );
  }

  /** Answers a press on a run that an update stopped with why. */
  private async rejectStopped(
    runId: string,
    text: string,
    interaction: ReviewInteraction,
    bundle: ChannelBundle,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.reject(interaction, bundle, signal, text);
    this.heard(runId);
  }

  /**
   * Confirms that the person read why their run stopped, so that no claim says it again; the next
   * one takes back what the run wrote. Unconfirmed, a claim says it once more.
   */
  private heard(runId: string): void {
    void this.client.noticed(runId, { told: true, release: true }).catch(() => {});
  }

  private async choices(
    ref: Reference,
    action: PendingAction,
    bundle: ChannelBundle,
    signal?: AbortSignal,
    threadTs?: string,
  ): Promise<void> {
    if (action.payload.type !== 'ask_user_question') throw new Error('Invalid question');
    const question = action.payload.question;
    const buttons: Button[] = (question.options ?? []).map((option, choice) => ({
      type: 'button',
      text: plain(option.label),
      action_id: `channel_native_choice_${choice}`,
      value: JSON.stringify({ ...ref, choice }),
    }));
    buttons.push({
      type: 'button',
      text: plain('Write an answer'),
      action_id: 'channel_native_write',
      value: JSON.stringify({ runId: ref.runId, revision: ref.revision }),
    });
    const blocks: SlackBlocks = [{ type: 'section', text: plain(question.question) }];
    if (question.description) blocks.push({ type: 'section', text: plain(question.description) });
    blocks.push({ type: 'actions', elements: buttons });
    await sendPrivate(
      this.slack,
      bundle.credentials.botToken,
      {
        channel: ref.channelId,
        user: ref.actorId,
        ...(threadTs ? { thread_ts: threadTs } : {}),
        text: 'The Agent has a question for you.',
        blocks,
      },
      signal,
    );
  }

  async choice(
    value: string,
    interaction: ReviewInteraction,
    bundle: ChannelBundle,
    signal?: AbortSignal,
  ): Promise<void> {
    const caller = actor(interaction, bundle);
    if (value.length > 3000) throw new Error('Invalid private choice');
    const ref = choiceSchema.parse(JSON.parse(value));
    if (!validReference(ref, interaction, bundle))
      return ref.expiresAt > Date.now()
        ? this.reject(interaction, bundle, signal)
        : this.close(interaction, bundle, signal);
    try {
      const review = await this.client.review(
        ref.runId,
        caller,
        ref.revision,
        ref.channelId,
        signal,
      );
      if (!matches(ref, review) || review.pendingDecision)
        return this.close(interaction, bundle, signal);
      if (
        !simpleChoices(review.pendingAction) ||
        review.pendingAction.payload.type !== 'ask_user_question'
      )
        return this.reject(interaction, bundle, signal);
      const { question } = review.pendingAction.payload;
      const option = question.options?.[ref.choice];
      if (!option) throw new Error('Private choice changed');
      await this.client.decide(
        ref.runId,
        caller,
        ref.revision,
        ref.channelId,
        { actionId: ref.actionId, answer: option.value },
        signal,
      );
      const received = 'Answer received.';
      const lines = [question.question, question.description, `Your answer: ${option.label}`];
      const shown = lines.filter((line): line is string => !!line);
      if (await this.replaceAsked(interaction, received, shown, signal)) return;
      await this.identity
        .keep(ref.channelId, ref.actorId, received, bundle, undefined, signal, interaction.threadTs)
        .catch(() => {});
    } catch (error) {
      const stopped = interruptedText(error, this.appTitle);
      if (stopped) return this.rejectStopped(ref.runId, stopped, interaction, bundle, signal);
      if (isExhausted(error)) return this.reject(interaction, bundle, signal, EXHAUSTED);
      if (isClosed(error)) return this.close(interaction, bundle, signal);
      if (!expectedFailure(error)) throw error;
      await this.reject(interaction, bundle, signal);
    }
  }

  async decideInline(
    actionId: string,
    value: string,
    interaction: ReviewInteraction,
    bundle: ChannelBundle,
    signal?: AbortSignal,
  ): Promise<void> {
    const caller = actor(interaction, bundle);
    if (value.length > 3000) throw new Error('Invalid private approval');
    const ref = inlineApprovalSchema.parse(JSON.parse(value));
    const expectedAction =
      (actionId === 'channel_native_approve_once' &&
        ref.decision === 'approve' &&
        ref.scope === 'once') ||
      (actionId === 'channel_native_approve_session' &&
        ref.decision === 'approve' &&
        ref.scope === 'session') ||
      (actionId === 'channel_native_decline' && ref.decision === 'reject' && ref.scope === 'once');
    if (!expectedAction) throw new Error('Mismatched approval action');
    if (!validReference(ref, interaction, bundle)) return this.reject(interaction, bundle, signal);
    try {
      const review = await this.client.review(
        ref.runId,
        caller,
        ref.revision,
        ref.channelId,
        signal,
      );
      if (
        !matches(ref, review) ||
        review.pendingDecision ||
        !simpleToolApproval(review.pendingAction) ||
        review.pendingAction.payload.type !== 'tool_approval'
      )
        return this.reject(interaction, bundle, signal);
      const call = review.pendingAction.payload.action_requests[0];
      const config = review.pendingAction.payload.review_configs.find(
        (item) => item.tool_call_id === call.tool_call_id,
      );
      if (
        !config?.allowed_decisions.includes(ref.decision) ||
        (ref.scope === 'session' && (ref.decision !== 'approve' || config.allow_always !== true))
      )
        return this.reject(interaction, bundle, signal);
      const decision: ResponseReviewDecision = {
        actionId: ref.actionId,
        decisions: [
          {
            tool_call_id: call.tool_call_id,
            decision: ref.decision,
            scope: ref.scope,
          },
        ],
      };
      await this.client.decide(ref.runId, caller, ref.revision, ref.channelId, decision, signal);
      const confirmation = decisionConfirmation(review.pendingAction, decision);
      const summary = `${confirmation} (${call.name})`;
      // The decision stands; a message that cannot be replaced gets a fresh private notice.
      if (await this.replaceAsked(interaction, summary, [summary], signal)) return;
      await this.identity
        .keep(
          ref.channelId,
          ref.actorId,
          confirmation,
          bundle,
          undefined,
          signal,
          interaction.threadTs,
        )
        .catch(() => {});
    } catch (error) {
      const stopped = interruptedText(error, this.appTitle);
      if (stopped) return this.rejectStopped(ref.runId, stopped, interaction, bundle, signal);
      if (isExhausted(error)) return this.reject(interaction, bundle, signal, EXHAUSTED);
      if (!expectedFailure(error)) throw error;
      await this.reject(interaction, bundle, signal);
    }
  }

  async submit(
    interaction: ReviewInteraction,
    bundle: ChannelBundle,
    signal?: AbortSignal,
  ): Promise<ReviewAck> {
    const caller = actor(interaction, bundle);
    if (interaction.view?.callbackId !== 'channel_native_review')
      throw new Error('Invalid native review submission');
    const ref = parseReference(interaction.view.privateMetadata);
    if (!validReference(ref, interaction, bundle)) return unavailableReview();
    try {
      const review = await this.client.review(
        ref.runId,
        caller,
        ref.revision,
        ref.channelId,
        signal,
      );
      if (!matches(ref, review)) return unavailableReview();
      let decision: ResponseReviewDecision;
      if (review.pendingDecision) {
        const saved = review.pendingDecision;
        if (
          !saved.intentId ||
          saved.decision.actionId !== ref.actionId ||
          (ref.savedIntentId && ref.savedIntentId !== saved.intentId)
        )
          return unavailableReview();
        if (!ref.savedIntentId)
          return {
            response_action: 'update',
            view: decisionReceipt(
              { ...ref, savedIntentId: saved.intentId },
              review.pendingAction,
              saved.decision,
            ),
          };
        decision = saved.decision;
      } else {
        if (ref.savedIntentId || !interaction.view.values) return unavailableReview();
        try {
          decision = nativeDecision(review.pendingAction, interaction.view.values);
        } catch (error) {
          if (!(error instanceof NativeDecisionError)) throw error;
          return {
            response_action: 'errors',
            errors: {
              [error.blockId]:
                'Choose or write one answer for this question, or a decision for this tool.',
            },
          };
        }
      }
      await this.client.decide(ref.runId, caller, ref.revision, ref.channelId, decision, signal);
      // Decorative acknowledgement cannot turn an accepted decision into a failed submission.
      void this.identity
        .keep(
          ref.channelId,
          ref.actorId,
          decisionConfirmation(review.pendingAction, decision),
          bundle,
          undefined,
          signal,
        )
        .catch(() => {});
      return { response_action: 'clear' };
    } catch (error) {
      const stopped = interruptedText(error, this.appTitle);
      if (stopped) {
        this.heard(ref.runId);
        return notice('Request stopped', stopped);
      }
      if (isExhausted(error)) return notice('Not enough balance', EXHAUSTED);
      return expectedFailure(error)
        ? unavailableReview()
        : notice(
            'Submission unconfirmed',
            "The decision submission was not confirmed. It may already be saved. Close this window and reopen the thread's review to check its current state and retry only the saved decision. Do not assume the tool ran or repeat the task.",
          );
    }
  }
}
