import { z } from 'zod';
import { createHash } from 'node:crypto';
import {
  sanitizeSlackActorHandle,
  CHANNEL_SIGN_IN_REQUIRED,
  CHANNEL_SUMMARIZE_EVENT_PREFIX,
  CHANNEL_SUMMARIZE_OWN_EVENT_PREFIX,
} from 'librechat-data-provider';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WebhookHeaders, WebhookReply } from './http';
import type { ChannelBundle, Logger } from './types';
import type { GatewayRuntimeConfig } from './config';
import type { ReviewInteraction } from './review';
import type { SlackChannels } from './providers';
import type { SlackMessage } from './events';
import {
  SHORTCUT_ASK_ACTION_ID,
  SHORTCUT_ASK_BLOCK_ID,
  SHORTCUT_CALLBACK_IDS,
  SHORTCUT_MODAL_CALLBACK_ID,
  buildAskPrompt,
  buildAskShortcutModal,
  buildSummarizePrompt,
  parseAskShortcutMetadata,
} from './shortcuts';
import {
  bindingMismatch,
  eventTimestampUs,
  normalizeEvent,
  parseEnvelope,
  parseSlashCommand,
  parseWebhookRequest,
} from './events';
import { HOME_ACTION_IDS, buildAgentPickerResponse, buildAppHomeView } from './home';
import { fetchThreadMessages, formatThreadTranscript } from './threadContext';
import { INLINE_APPROVAL_ACTION_IDS, ReviewFlow } from './review';
import { Answers, UNDELIVERED, sendNotice, told } from './notice';
import { EventRecord, ignoredReason, recorded } from './record';
import { ADMISSION_REFUSALS, ServiceError } from './transport';
import { ingressReaders } from './config';
import { IdentityFlow } from './identity';
import { ChannelClient } from './client';
import { SlackHTTPServer } from './http';
import { SlackClient } from './slack';

const id = z.string().min(1).max(256);
const stateValue = z
  .object({
    value: z.string().nullable().optional(),
    selected_option: z.object({ value: z.string() }).nullable().optional(),
    selected_options: z
      .array(z.object({ value: z.string() }))
      .nullable()
      .optional(),
    selected_date: z.string().nullable().optional(),
    /** Up to the last second of the year 9999. */
    selected_date_time: z.number().int().min(0).max(253_402_300_799).nullable().optional(),
  })
  .transform((value) => ({
    value: value.value ?? undefined,
    selected_option: value.selected_option ?? undefined,
    selected_options: value.selected_options ?? undefined,
    selected_date: value.selected_date ?? undefined,
    selected_date_time: value.selected_date_time ?? undefined,
  }));
export type ShortcutPromptCache = Map<string, { prompt: string; expiresAt: number }>;

const SHORTCUT_PROMPT_CACHE_TTL_MS = 5 * 60_000;
const SHORTCUT_PROMPT_CACHE_MAX_ENTRIES = 500;
const SLACK_TS_PATTERN = /^\d{1,10}\.\d{1,6}$/;
const rawEventSchema = z.object({
  event: z.object({ type: z.string(), channel_type: z.string().optional() }),
});

type Admission = Parameters<ChannelClient['admit']>[0];

/** The thread of the person's message, under which a direct message is answered. */
function threadOf({ externalChannelId, externalThreadKey }: Admission): string {
  return externalThreadKey.slice(externalChannelId.length + 1);
}

export const interactionSchema = z
  .object({
    type: z.enum(['block_actions', 'view_submission', 'view_closed', 'message_action']),
    callback_id: id.optional(),
    action_ts: z.string().max(64).optional(),
    team: z.object({ id }),
    api_app_id: id.optional(),
    user: z.object({
      id,
      username: z.string().max(256).optional(),
      name: z.string().max(256).optional(),
    }),
    channel: z.object({ id }).optional(),
    trigger_id: z.string().optional(),
    response_url: z.string().max(2048).optional(),
    container: z
      .object({
        channel_id: id.optional(),
        message_ts: z.string().optional(),
        thread_ts: z.string().optional(),
      })
      .optional(),
    message: z
      .object({
        ts: z.string().optional(),
        thread_ts: z.string().optional(),
        user: id.optional(),
        text: z.string().max(40_000).optional(),
        blocks: z.unknown().optional(),
      })
      .optional(),
    actions: z
      .array(
        z.object({
          action_id: id,
          value: z.string().optional(),
          action_ts: z.string().optional(),
          selected_option: z.object({ value: z.string().max(512) }).optional(),
        }),
      )
      .max(1)
      .optional(),
    view: z
      .object({
        id: z.string().max(128).optional(),
        type: z.string().max(64).optional(),
        hash: z.string().max(256).optional(),
        callback_id: z.string().optional(),
        private_metadata: z.string().max(3000).optional(),
        state: z
          .object({ values: z.record(z.string(), z.record(z.string(), stateValue)) })
          .optional(),
      })
      .optional(),
  })
  .superRefine((value, ctx) => {
    if (value.type !== 'message_action' && !value.api_app_id) {
      ctx.addIssue({
        code: 'custom',
        path: ['api_app_id'],
        message: 'Required',
      });
    }
  });

export class GatewayApp {
  ready = false;
  connected = false;
  private active = 0;
  private readonly ingress: SlackHTTPServer;
  private socketAppId?: string;
  private readonly identity: IdentityFlow;
  private readonly review: ReviewFlow;
  private readonly shortcutPrompts: ShortcutPromptCache;
  constructor(
    private readonly config: GatewayRuntimeConfig,
    private readonly client: ChannelClient,
    private readonly slack: SlackClient,
    private readonly log: Logger,
    shortcutPrompts?: ShortcutPromptCache,
    private readonly answers: Answers = new Answers(),
  ) {
    this.identity = new IdentityFlow(client, slack, log);
    this.review = new ReviewFlow(client, slack);
    this.shortcutPrompts = shortcutPrompts ?? new Map();
    this.ingress = new SlackHTTPServer({
      ready: () =>
        this.ready &&
        (this.config.SLACK_TRANSPORT !== 'socket_mode' ||
          (this.connected && this.socketAppId !== undefined)),
      capacity: 64,
      readers: ingressReaders(this.config),
      log,
      match: (path) => {
        const route = path.match(/^\/slack\/(events|interactions|commands)\/([^/]+)\/([^/]+)$/);
        if (
          !route ||
          this.config.SLACK_TRANSPORT !== 'webhook' ||
          route[2] !== encodeURIComponent(this.config.CHANNEL_TENANT_ID) ||
          route[3] !== encodeURIComponent(this.config.CHANNEL_ID)
        )
          return undefined;
        return route[1] !== 'events';
      },
      dispatch: recorded(this.log, (record, body, headers, interactive, signal, path) =>
        this.receive(record, body, headers, interactive, signal, path),
      ),
    });
  }

  private async receive(
    record: EventRecord,
    body: Buffer,
    headers: WebhookHeaders,
    interactive: boolean,
    signal: AbortSignal,
    path: string,
  ): Promise<WebhookReply> {
    const bundle = await this.client.channel(signal);
    signal.throwIfAborted();
    this.assertPolicy(bundle);
    record.installation(bundle.channel.slack.appId);
    if (path.startsWith('/slack/commands/')) {
      record.describe('command');
      const parsed = parseSlashCommand(body, headers, {
        signingSecret: bundle.credentials.signingSecret ?? '',
        signatureToleranceSeconds: bundle.gateway.signatureToleranceSeconds,
      });
      if (!parsed.ok) {
        record.decide(parsed.code);
        return { status: parsed.status, body: { error: parsed.code } };
      }
      if (
        parsed.command.teamId !== bundle.channel.slack.teamId ||
        parsed.command.appId !== bundle.channel.slack.appId
      ) {
        record.decide('invalid_payload', 'workspace_or_app_mismatch');
        return { status: 400, body: { error: 'invalid_payload' } };
      }
      const reply = await this.dispatchCommand(parsed.command.command, bundle, signal);
      record.decide('handled');
      return { status: 200, body: reply };
    }
    const parsed = parseWebhookRequest(body, headers, bundle, interactive);
    if (!parsed.ok) {
      record.decide(parsed.code, parsed.reason);
      return { status: parsed.status, body: { error: parsed.code } };
    }
    if (parsed.request.kind === 'challenge') {
      record.describe('url_verification');
      record.decide('address_verified');
      return { status: 200, body: { challenge: parsed.request.challenge } };
    }
    const payload =
      parsed.request.kind === 'event' ? parsed.request.envelope : parsed.request.payload;
    return {
      status: 200,
      body: (await this.dispatch(payload, interactive, signal, bundle, undefined, record)) ?? {},
    };
  }

  async dispatchCommand(
    command: string,
    verifiedBundle?: ChannelBundle,
    parent?: AbortSignal,
    socketPayload?: unknown,
  ): Promise<object> {
    const signal = AbortSignal.any([AbortSignal.timeout(2000), ...(parent ? [parent] : [])]);
    const bundle = verifiedBundle ?? (await this.client.channel(signal));
    this.assertPolicy(bundle);
    if (socketPayload !== undefined) {
      const parsed = z
        .object({ team_id: id, api_app_id: id, command: z.string().min(1).max(64) })
        .parse(socketPayload);
      if (
        parsed.team_id !== bundle.channel.slack.teamId ||
        parsed.api_app_id !== bundle.channel.slack.appId
      )
        throw new Error('Command workspace or app changed');
      command = parsed.command;
    }
    if (command === '/agent')
      return buildAgentPickerResponse(
        { ok: false, error: 'single_agent' },
        { appTitle: this.config.APP_TITLE, singleAgentName: bundle.agent.name },
      );
    return { response_type: 'ephemeral', text: 'Unsupported command.' };
  }

  /** No queue before admission: overload is left unacknowledged for Slack redelivery. */
  async dispatch(
    body: unknown,
    interactive: boolean,
    parent?: AbortSignal,
    verifiedBundle?: ChannelBundle,
    channels?: SlackChannels,
    /** The caller's log line; without one this delivery writes its own. */
    record?: EventRecord,
  ): Promise<object | undefined> {
    if (this.active >= 64) throw new Error('Gateway capacity exhausted');
    this.active++;
    const line = record ?? new EventRecord();
    const signal = AbortSignal.any([AbortSignal.timeout(2000), ...(parent ? [parent] : [])]);
    try {
      signal.throwIfAborted();
      const bundle = verifiedBundle ?? (await this.client.channel(signal));
      this.assertPolicy(bundle);
      line.installation(bundle.channel.slack.appId);
      if (interactive) {
        const callback = interactionSchema.parse(body);
        line.describe(`interaction.${callback.type}`);
        const appId = callback.api_app_id ?? bundle.channel.slack.appId;
        if (
          callback.team.id !== bundle.channel.slack.teamId ||
          appId !== bundle.channel.slack.appId ||
          (callback.type !== 'message_action' && !callback.api_app_id)
        )
          throw new Error('Interaction workspace or app changed');
        const channelId = callback.channel?.id ?? callback.container?.channel_id ?? '';
        if (
          callback.channel?.id &&
          callback.container?.channel_id &&
          callback.channel.id !== callback.container.channel_id
        )
          throw new Error('Interaction channel mismatch');
        const interaction: ReviewInteraction = {
          teamId: callback.team.id,
          appId,
          actorId: callback.user.id,
          channelId,
          threadTs: callback.message?.thread_ts ?? callback.container?.thread_ts,
          triggerId: callback.trigger_id,
          responseUrl: callback.response_url,
          blocks: callback.message?.blocks,
          view: callback.view
            ? {
                id: callback.view.id,
                hash: callback.view.hash,
                callbackId: callback.view.callback_id ?? '',
                privateMetadata: callback.view.private_metadata ?? '',
                values: callback.view.state?.values,
              }
            : undefined,
        };
        if (callback.type === 'view_closed') {
          line.decide('ignored', 'view_closed');
          return;
        }
        if (callback.type === 'message_action') {
          await this.handleMessageShortcut(callback, appId, bundle, signal, line);
          signal.throwIfAborted();
          return;
        }
        if (callback.type === 'view_submission') {
          if (callback.view?.callback_id === SHORTCUT_MODAL_CALLBACK_ID) {
            return await this.handleAskModalSubmission(callback, appId, bundle, signal, line);
          }
          const reviewed = await this.review.submit(interaction, bundle, signal);
          line.decide('handled');
          return reviewed;
        }
        const action = callback.actions?.[0];
        if (!action) throw new Error('Missing Slack action');
        if (action.action_id === 'channel_feedback') {
          const target = callback.container?.message_ts;
          if (
            !channelId ||
            !target ||
            (callback.message?.ts && callback.message.ts !== target) ||
            !action.action_ts ||
            !['+1', '-1'].includes(action.value ?? '')
          )
            throw new Error('Invalid answer feedback');
          const eventId =
            'slack-feedback:' +
            createHash('sha256')
              .update(
                [
                  callback.team.id,
                  appId,
                  channelId,
                  target,
                  callback.user.id,
                  action.action_ts,
                  action.value,
                ].join(':'),
              )
              .digest('hex');
          await this.reaction(
            {
              eventId,
              eventTimestampUs: eventTimestampUs(action.action_ts),
              externalMessageKey: `${channelId}:${target}`,
              externalUserId: callback.user.id,
              reaction: action.value!,
              action: 'added',
            },
            signal,
          );
        } else if (action.action_id === 'channel_link_open') {
          await this.identity.open(
            callback.user.id,
            action.value ?? '',
            callback.response_url,
            signal,
            sanitizeSlackActorHandle(callback.user.username) ??
              sanitizeSlackActorHandle(callback.user.name),
          );
        } else if (action.action_id === 'channel_link_confirm')
          await this.identity.confirm(
            channelId,
            callback.user.id,
            action.value ?? '',
            bundle,
            signal,
            callback.response_url,
            sanitizeSlackActorHandle(callback.user.username) ??
              sanitizeSlackActorHandle(callback.user.name),
            interaction.threadTs,
          );
        else if (action.action_id.startsWith('channel_native_choice_'))
          await this.review.choice(action.value ?? '', interaction, bundle, signal);
        else if ((INLINE_APPROVAL_ACTION_IDS as readonly string[]).includes(action.action_id))
          await this.review.decideInline(
            action.action_id,
            action.value ?? '',
            interaction,
            bundle,
            signal,
          );
        else if (
          [
            'channel_run_cancel',
            'channel_run_retry',
            'channel_run_review',
            'channel_native_write',
          ].includes(action.action_id)
        )
          await this.review.control(
            action.action_id,
            action.value ?? '',
            interaction,
            bundle,
            signal,
          );
        else if (
          ![
            'channel_link_open',
            'channel_sign_in_open',
            'channel_run_open',
            HOME_ACTION_IDS.OPEN_THREAD,
            'channel_presentation_link_0',
            'channel_presentation_link_1',
            'channel_presentation_link_2',
          ].includes(action.action_id)
        )
          throw new Error('Unsupported Slack action');
        signal.throwIfAborted();
        line.decide('handled');
        return;
      }
      const raw = rawEventSchema.safeParse(body);
      if (raw.success) line.event(raw.data.event);
      const nativeStop = z
        .object({ event: z.object({ type: z.literal('agent_session_stopped') }) })
        .safeParse(body).success;
      let envelope;
      try {
        envelope = parseEnvelope(body, bundle);
      } catch (error) {
        if (nativeStop) {
          if (error instanceof z.ZodError) this.log.warn('native_stop_envelope_rejected');
          else
            this.log.warn(
              'native_stop_binding_rejected',
              bindingMismatch(body, bundle.channel.slack),
            );
        }
        throw error;
      }
      let event;
      try {
        event = channels
          ? channels.normalize(
              envelope,
              bundle.channel.slack.botUserId,
              this.config.SLACK_API_BASE_URL,
            )
          : normalizeEvent(envelope, bundle, this.config.SLACK_API_BASE_URL);
      } catch (error) {
        if (nativeStop) this.log.warn('native_stop_event_rejected');
        throw error;
      }
      if (envelope.event.type === 'agent_session_stopped' && !event)
        this.log.warn('native_stop_actor_ignored');
      if (!event) {
        line.decide('ignored', ignoredReason(envelope.event, bundle.channel.slack.botUserId));
        return;
      }
      if (event.kind === 'app_home_opened') {
        try {
          const snapshot = await this.client.home(event.actor, signal);
          if (event.tab === 'home') {
            try {
              await this.slack.publishHome(
                bundle.credentials.botToken,
                event.actor.externalUserId,
                buildAppHomeView(snapshot, this.config.APP_TITLE),
                event.viewHash,
                signal,
              );
            } catch {
              this.log.warn('slack_home_publish_unavailable');
            }
          } else if (
            bundle.gateway.nativeSessions &&
            snapshot.linked &&
            snapshot.suggestedPrompts?.length &&
            event.externalChannelId
          ) {
            try {
              await this.slack.setSuggestedPrompts(
                bundle.credentials.botToken,
                {
                  channelId: event.externalChannelId,
                  prompts: snapshot.suggestedPrompts,
                },
                signal,
              );
            } catch {
              this.log.warn('slack_assistant_prompts_unavailable');
            }
          }
          line.decide('handled');
        } catch (error) {
          if (!(error instanceof ServiceError && [400, 403, 404].includes(error.status)))
            throw error;
          this.log.warn('slack_home_rejected');
          line.decide('refused');
        }
      } else if (event.kind === 'assistant_thread') {
        try {
          const result = await this.client.assistantThread(
            {
              kind: event.action,
              actor: event.actor,
              externalChannelId: event.externalChannelId,
              externalThreadKey: event.externalThreadKey,
              ...(event.eventAtUs == null ? {} : { eventAtUs: event.eventAtUs }),
              ...(event.context ? { context: event.context } : {}),
            },
            signal,
          );
          if (
            event.action === 'started' &&
            bundle.gateway.nativeSessions &&
            result.authorized &&
            result.suggestedPrompts?.length
          ) {
            try {
              await this.slack.setSuggestedPrompts(
                bundle.credentials.botToken,
                {
                  channelId: event.externalChannelId,
                  threadTs: event.threadTs,
                  prompts: result.suggestedPrompts,
                },
                signal,
              );
            } catch {
              this.log.warn('slack_assistant_prompts_unavailable');
            }
          }
          line.decide('handled');
        } catch (error) {
          if (!(error instanceof ServiceError && [400, 403, 404].includes(error.status)))
            throw error;
          this.log.warn('slack_assistant_thread_rejected');
          line.decide('refused');
        }
      } else if (event.kind === 'stop') {
        if (event.eventAt > Date.now()) this.log.warn('native_stop_future_timestamp');
        // Emission policy does not revoke cancellation for an already-created native session.
        // The service binds clock-skew normalization to one durable target across retries.
        signal.throwIfAborted();
        try {
          const result = await this.client.stop(
            event.actor,
            event.externalThreadKey,
            event.eventAt,
            event.externalChannelId,
            signal,
          );
          this.log.info(
            result.cancellationRequested ? 'native_stop_requested' : 'native_stop_no_active_run',
          );
          line.decide(result.cancellationRequested ? 'stop_requested' : 'no_active_run');
        } catch (error) {
          if (!(error instanceof ServiceError && [400, 403].includes(error.status))) throw error;
          this.log.warn(
            error.status === 400 ? 'native_stop_invalid_request' : 'native_stop_forbidden',
          );
          if (error.status === 400) throw error;
          line.decide('refused');
        }
      } else if (event.kind === 'reaction') {
        await this.reaction(event.reaction, signal);
        line.decide('recorded');
      } else if (!event.admission.input && !event.admission.files?.length) {
        // The notice is all this message gets, so its failure reaches Slack for another try.
        const decision = await this.answers.once(this.answerKey(event.admission), () =>
          event.unreadableFiles
            ? told(this.attachmentNotice(event, bundle, signal), 'attachment_notice')
            : told(this.say(event, 'How can I help?', bundle, signal), 'asked_for_question'),
        );
        line.decide(decision ?? 'already_answered');
      } else {
        try {
          const admitted = await this.client.admit(event.admission, signal);
          if (!admitted.runId) throw new Error('Admission not confirmed');
          line.decide(admitted.duplicate ? 'already_accepted' : 'run_started');
          if (event.unreadableFiles && !admitted.duplicate)
            await this.attachmentNotice(event, bundle, signal).catch(() =>
              this.log.warn('slack_attachment_notice_failed'),
            );
        } catch (error) {
          line.decide(
            await this.answerRefusal(error, event.admission, bundle, signal, {
              pendingPrompt: event.admission.input ? event.admission : undefined,
              attachments:
                event.unreadableFiles || event.admission.files?.length ? true : undefined,
            }),
          );
        }
      }
      signal.throwIfAborted();
    } finally {
      this.active--;
      if (!record) line.write(this.log);
    }
  }

  private answerKey({ actor, eventId }: Admission): string {
    return `${actor.appId}:${actor.teamId}:${eventId}`;
  }

  /**
   * Says why LibreChat did not run a message, once for each event. Anything a later try may get
   * past is thrown, so that Slack sends the event again.
   */
  private async answerRefusal(
    error: unknown,
    admission: Admission,
    bundle: ChannelBundle,
    signal: AbortSignal,
    link: { pendingPrompt?: Admission; attachments?: true; fallbackHandle?: string },
  ): Promise<string> {
    if (!(error instanceof ServiceError)) throw error;
    const signIn = error.code === CHANNEL_SIGN_IN_REQUIRED ? error.url : undefined;
    const unlinked = error.code === 'channel_link_required';
    const final = error.status === 413 || ADMISSION_REFUSALS.has(error.code);
    if (!signIn && !unlinked && !final) throw error;
    const { externalChannelId: channel, actor } = admission;
    const thread = threadOf(admission);
    const decision = await this.answers.once(this.answerKey(admission), async () => {
      if (signIn) {
        const sent = this.identity.promptSignIn(
          channel,
          actor.externalUserId,
          signIn,
          bundle,
          signal,
          thread,
        );
        return told(sent, 'asked_to_sign_in');
      }
      if (unlinked)
        return this.identity.prompt(channel, actor.externalUserId, bundle, signal, {
          ...link,
          thread,
        });
      const sent = this.identity.refused(channel, actor.externalUserId, bundle, signal, thread);
      return told(sent, 'refused');
    });
    return decision ?? 'already_answered';
  }

  private readCachedShortcutPrompt(eventId: string): string | undefined {
    const entry = this.shortcutPrompts.get(eventId);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.shortcutPrompts.delete(eventId);
      return undefined;
    }
    return entry.prompt;
  }

  private cacheShortcutPrompt(eventId: string, prompt: string): void {
    const now = Date.now();
    for (const [key, entry] of this.shortcutPrompts) {
      if (entry.expiresAt <= now) this.shortcutPrompts.delete(key);
    }
    if (this.shortcutPrompts.size >= SHORTCUT_PROMPT_CACHE_MAX_ENTRIES) {
      const oldest = this.shortcutPrompts.keys().next().value;
      if (oldest !== undefined) this.shortcutPrompts.delete(oldest);
    }
    this.shortcutPrompts.set(eventId, { prompt, expiresAt: now + SHORTCUT_PROMPT_CACHE_TTL_MS });
  }

  /** Resolves false when a refusal could not be told to the sender. */
  private async admitShortcutRun(
    admission: Admission,
    bundle: ChannelBundle,
    signal: AbortSignal,
    line: EventRecord,
    fallbackHandle?: string,
  ): Promise<boolean> {
    try {
      const admitted = await this.client.admit(admission, signal);
      if (!admitted.runId) throw new Error('Admission not confirmed');
      line.decide(admitted.duplicate ? 'already_accepted' : 'run_started');
      return true;
    } catch (error) {
      if (
        error instanceof ServiceError &&
        error.status === 409 &&
        error.code === 'event_conflict' &&
        admission.eventId.startsWith(CHANNEL_SUMMARIZE_EVENT_PREFIX)
      ) {
        this.log.info('slack_shortcut_summarize_already_admitted');
        line.decide('already_accepted');
        return true;
      }
      const decision = await this.answerRefusal(error, admission, bundle, signal, {
        pendingPrompt: admission,
        ...(fallbackHandle ? { fallbackHandle } : {}),
      });
      line.decide(decision);
      if (decision !== UNDELIVERED) return true;
      // A window stays open to show this, so its next submit has to answer again.
      this.answers.forget(this.answerKey(admission));
      return false;
    }
  }

  private async handleMessageShortcut(
    callback: z.infer<typeof interactionSchema>,
    appId: string,
    bundle: ChannelBundle,
    signal: AbortSignal,
    line: EventRecord,
  ): Promise<void> {
    const channelId = callback.channel?.id;
    const messageTs = callback.message?.ts;
    if (!channelId || !messageTs) throw new Error('Missing Slack shortcut message');
    const threadTs = callback.message?.thread_ts ?? messageTs;
    if (callback.callback_id === SHORTCUT_CALLBACK_IDS.ASK) {
      if (!callback.trigger_id) throw new Error('Missing Slack shortcut trigger');
      const modal = buildAskShortcutModal(
        {
          channelId,
          messageTs,
          threadTs,
          messageText: callback.message?.text,
        },
        this.config.APP_TITLE,
      );
      await this.slack.openView(bundle.credentials.botToken, callback.trigger_id, modal, signal);
      line.decide('handled');
      return;
    }
    if (callback.callback_id !== SHORTCUT_CALLBACK_IDS.SUMMARIZE)
      throw new Error('Unsupported Slack message shortcut');
    const notice = async (text: string) => {
      try {
        const sent = sendNotice(
          this.slack,
          bundle.credentials.botToken,
          { channel: channelId, user: callback.user.id, text, thread: threadTs },
          this.log,
          signal,
        );
        line.decide(await told(sent, 'not_summarized'));
      } catch {
        this.log.warn('slack_shortcut_notice_failed');
      }
    };
    const { threadContext } = bundle.channel;
    if (threadContext === 'off') {
      await notice('Reading threads is turned off for this agent, so it can’t summarize this one.');
      return;
    }
    const ownOnly = threadContext === 'own';
    const eventId =
      (ownOnly ? CHANNEL_SUMMARIZE_OWN_EVENT_PREFIX : CHANNEL_SUMMARIZE_EVENT_PREFIX) +
      createHash('sha256')
        .update(
          [
            callback.team.id,
            appId,
            channelId,
            threadTs,
            callback.user.id,
            callback.action_ts ?? callback.trigger_id ?? messageTs,
          ].join(':'),
        )
        .digest('hex');
    let prompt: string | null | undefined = this.readCachedShortcutPrompt(eventId);
    if (!prompt) {
      const latest =
        callback.action_ts &&
        SLACK_TS_PATTERN.test(callback.action_ts) &&
        (!SLACK_TS_PATTERN.test(messageTs) ||
          eventTimestampUs(callback.action_ts) >= eventTimestampUs(messageTs))
          ? callback.action_ts
          : undefined;
      const fetched = await fetchThreadMessages(
        this.slack,
        bundle.credentials.botToken,
        {
          channel: channelId,
          threadTs,
          botUserId: bundle.channel.slack.botUserId,
          botName: bundle.agent.name,
          requesterUserId: callback.user.id,
          ownOnly,
          ...(latest ? { latest } : {}),
        },
        signal,
      );
      prompt = buildSummarizePrompt(
        fetched.ok && fetched.messages.length
          ? { transcript: formatThreadTranscript(fetched.messages, fetched.truncated) }
          : {
              fallbackText:
                ownOnly && callback.message?.user !== callback.user.id
                  ? undefined
                  : callback.message?.text,
              historyFailure: fetched.ok ? undefined : fetched.reason,
            },
      );
      if (!prompt) {
        let text =
          'No readable message text was found in this thread. Invite the app to this channel or select a message with text.';
        if (!fetched.ok && fetched.reason === 'missing_scope')
          text =
            'Cannot read channel thread history because channel history scopes are not enabled for this Slack app.';
        else if (fetched.ok && ownOnly)
          text = 'This agent reads only your own messages, and you have none in this thread.';
        await notice(text);
        return;
      }
      this.cacheShortcutPrompt(eventId, prompt);
    }
    await this.admitShortcutRun(
      {
        eventId,
        externalChannelId: channelId,
        externalThreadKey: `${channelId}:${threadTs}`,
        externalMessageKey: `${channelId}:${messageTs}`,
        actor: {
          teamId: callback.team.id,
          appId,
          externalUserId: callback.user.id,
        },
        input: prompt,
      },
      bundle,
      signal,
      line,
      sanitizeSlackActorHandle(callback.user.username) ??
        sanitizeSlackActorHandle(callback.user.name),
    );
  }

  private async handleAskModalSubmission(
    callback: z.infer<typeof interactionSchema>,
    appId: string,
    bundle: ChannelBundle,
    signal: AbortSignal,
    line: EventRecord,
  ): Promise<object | undefined> {
    const metadata = parseAskShortcutMetadata(callback.view?.private_metadata);
    if (!metadata) throw new Error('Invalid shortcut modal metadata');
    const question =
      callback.view?.state?.values?.[SHORTCUT_ASK_BLOCK_ID]?.[
        SHORTCUT_ASK_ACTION_ID
      ]?.value?.trim() ?? '';
    if (!question) {
      line.decide('asked_for_question');
      return {
        response_action: 'errors',
        errors: { [SHORTCUT_ASK_BLOCK_ID]: 'Please enter a question.' },
      };
    }
    const eventId =
      'slack-shortcut-ask:' +
      createHash('sha256')
        .update(
          [
            callback.team.id,
            appId,
            metadata.channelId,
            metadata.threadTs,
            callback.user.id,
            callback.view?.id ?? `${metadata.messageTs}:${question}`,
          ].join(':'),
        )
        .digest('hex');
    const answered = await this.admitShortcutRun(
      {
        eventId,
        externalChannelId: metadata.channelId,
        externalThreadKey: `${metadata.channelId}:${metadata.threadTs}`,
        externalMessageKey: `${metadata.channelId}:${metadata.messageTs}`,
        actor: {
          teamId: callback.team.id,
          appId,
          externalUserId: callback.user.id,
        },
        input: buildAskPrompt(question, metadata.quotedText),
      },
      bundle,
      signal,
      line,
      sanitizeSlackActorHandle(callback.user.username) ??
        sanitizeSlackActorHandle(callback.user.name),
    );
    if (answered) return undefined;
    return {
      response_action: 'errors',
      errors: {
        [SHORTCUT_ASK_BLOCK_ID]:
          'I can’t send you a message in this conversation. Send me a direct message instead.',
      },
    };
  }

  /** Said to the sender alone, about the message they sent. */
  private say(
    { admission }: SlackMessage,
    text: string,
    bundle: ChannelBundle,
    signal: AbortSignal,
  ): Promise<boolean> {
    const thread = threadOf(admission);
    return sendNotice(
      this.slack,
      bundle.credentials.botToken,
      {
        channel: admission.externalChannelId,
        user: admission.actor.externalUserId,
        text,
        thread,
        // Slack shows a private message in a thread only once the thread has replies.
        ...(admission.externalThreadKey !== admission.externalMessageKey && {
          channelThread: thread,
        }),
      },
      this.log,
      signal,
    );
  }

  private attachmentNotice(
    message: SlackMessage,
    bundle: ChannelBundle,
    signal: AbortSignal,
  ): Promise<boolean> {
    const text = message.admission.input
      ? 'I couldn’t read external or unavailable Slack attachments, so I’m using only your message.'
      : 'I couldn’t read external or unavailable Slack attachments. Upload the file directly in Slack or paste the text here.';
    return this.say(message, text, bundle, signal);
  }

  bindSocketApp(appId: string): void {
    if (
      !appId ||
      this.config.SLACK_TRANSPORT !== 'socket_mode' ||
      (this.socketAppId !== undefined && this.socketAppId !== appId)
    ) {
      this.ready = false;
      this.connected = false;
      throw new Error('Socket application binding changed; restart required');
    }
    this.socketAppId = appId;
  }

  private assertPolicy(bundle: ChannelBundle): void {
    if (
      bundle.gateway.transport !== this.config.SLACK_TRANSPORT ||
      (this.config.SLACK_TRANSPORT === 'socket_mode' &&
        bundle.channel.slack.appId !== this.socketAppId)
    ) {
      this.ready = false;
      this.connected = false;
      throw new Error('Gateway ingress policy changed; restart required');
    }
  }

  private async reaction(record: object, signal: AbortSignal): Promise<void> {
    try {
      await this.client.request(this.client.root + '/reactions', record, signal);
    } catch (error) {
      if (!(error instanceof ServiceError && error.status === 404)) throw error;
    }
  }

  async http(request: IncomingMessage, response: ServerResponse): Promise<void> {
    await this.ingress.http(request, response);
  }
}
