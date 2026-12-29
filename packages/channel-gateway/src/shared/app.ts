import { SLACK_CHANNEL_LIFECYCLE_EVENTS } from 'librechat-data-provider';
import type { SharedSlackGatewayBootstrap, SharedSlackSigner } from 'librechat-data-provider';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { SharedGatewayConfig } from '../config';
import type { ShortcutPromptCache } from '../app';
import type { SlackChannels } from '../providers';
import type { Logger } from '../types';
import {
  parseSignedWebhook,
  parseSlashCommand,
  normalizeEvent,
  isSlackMessage,
  readSlackRoutingHint,
  readSlackRoutingForm,
  unnamedSlackRequest,
} from '../events';
import {
  HOME_ACTION_IDS,
  WORKSPACE_HOME_ACTION_IDS,
  buildAgentPickerResponse,
  buildAppHomeView,
  noAgentMessage,
  parseSelectedChannelId,
} from '../home';
import { SHORTCUT_ASK_BLOCK_ID, SHORTCUT_MODAL_CALLBACK_ID } from '../shortcuts';
import { ingressReaders, resolveGatewayConfig } from '../config';
import { GatewayApp, interactionSchema } from '../app';
import { Answers, sendNotice, told } from '../notice';
import { recorded, ignoredReason } from '../record';
import { unavailableReview } from '../review';
import { ServiceError } from '../transport';
import { WorkspaceClient } from './client';
import { slackRouteLookup } from './route';
import { SlackHTTPServer } from '../http';
import { ChannelClient } from '../client';
import { SlackClient } from '../slack';

/* Without an app ID: the address a manifest carries before Slack has assigned one. */
const callback =
  /^\/slack\/(events|interactions|commands)\/([-\w.]{1,128})(?:\/(A[A-Z0-9]{1,255}))?$/;
const lifecycleEvents = new Set<string>(SLACK_CHANNEL_LIFECYCLE_EVENTS);
const signatureShape = /^v0=[a-f0-9]{64}$/;
const timestampShape = /^\d{1,12}$/;
/* Slack's address check names no app and no team, so every saved secret is tried: it is tiny. */
const ADDRESS_CHECK_BYTES = 4 * 1024;
/* How long Slack's address check waits to be recorded, out of the 2 s a delivery has in all. */
const CHECK_RECORD_MS = 500;

export class SharedGatewayApp {
  ready = false;
  private readonly ingress: SlackHTTPServer;
  private readonly shortcutPrompts: ShortcutPromptCache = new Map();
  constructor(
    config: SharedGatewayConfig,
    client: WorkspaceClient,
    initial: SharedSlackGatewayBootstrap,
    log: Logger,
    channels: SlackChannels,
    transport: typeof fetch = fetch,
  ) {
    const slack = new SlackClient(config, log, transport);
    const answers = new Answers();
    // Read the selection inside the publication queue so a slow snapshot cannot overwrite a newer one.
    const publications = new Map<string, Promise<void>>();
    const publishHome = async (
      tenantId: string,
      actor: Parameters<WorkspaceClient['home']>[1],
      signal: AbortSignal,
      hash?: string,
    ) => {
      const key = JSON.stringify([tenantId, actor.appId, actor.teamId, actor.externalUserId]);
      const previous = publications.get(key) ?? Promise.resolve();
      const next = previous
        .catch(() => {})
        .then(async () => {
          signal.throwIfAborted();
          const snapshot = await client.home(tenantId, actor, signal);
          if (!snapshot.botToken) return;
          try {
            await slack.publishHome(
              snapshot.botToken,
              actor.externalUserId,
              buildAppHomeView(snapshot, config.APP_TITLE),
              hash,
              signal,
            );
          } catch {
            log.warn('slack_home_publish_unavailable');
          }
        });
      publications.set(key, next);
      try {
        await next;
      } finally {
        if (publications.get(key) === next) publications.delete(key);
      }
    };
    this.ingress = new SlackHTTPServer({
      ready: () => this.ready,
      capacity: initial.workers.ingressConcurrency,
      readers: ingressReaders(config),
      match: (path) => {
        const match = callback.exec(path);
        return match ? match[1] !== 'events' : undefined;
      },
      log,
      dispatch: recorded(log, async (record, body, headers, interactive, signal, path) => {
        const scope = callback.exec(path);
        if (!scope) return { status: 404, body: { error: 'not_found' } };
        const [, , tenantId, addressed] = scope;
        const kind = scope[1] as 'events' | 'interactions' | 'commands';
        if (addressed) record.installation(addressed);
        if (kind === 'commands') record.describe('command');
        const unsigned = { status: 401, body: { error: 'invalid_signature' } };
        const { signature, timestamp } = headers;
        /* The server refuses other shapes as a bad request, which would read as an outage. */
        const signed =
          typeof signature === 'string' &&
          typeof timestamp === 'string' &&
          signatureShape.test(signature) &&
          timestampShape.test(timestamp)
            ? { signature, timestamp }
            : undefined;
        if (!signed) {
          record.decide('invalid_signature');
          return unsigned;
        }
        const form = !addressed && kind !== 'events' ? readSlackRoutingForm(body) : undefined;
        if (!addressed && kind !== 'events' && !form) {
          record.decide('invalid_payload');
          return { status: 400, body: { error: 'invalid_payload' } };
        }
        const hint = addressed ? {} : readSlackRoutingHint(kind, body, form);
        const named = addressed ?? hint.appId;
        if (!named && kind === 'events' && body.length > ADDRESS_CHECK_BYTES) {
          record.decide('payload_too_large');
          return { status: 413, body: { error: 'payload_too_large' } };
        }
        /* What no saved app can have sent is refused here, before the server is asked. */
        const unnamed = !named
          ? unnamedSlackRequest(kind, hint, {
              timestamp: signed.timestamp,
              contentType: headers.contentType,
            })
          : undefined;
        if (!named && !unnamed) {
          record.decide('invalid_signature');
          return unsigned;
        }
        const settings = await client.bootstrap(signal);
        const signer = async (
          appId: string | undefined,
          addressCheck: boolean,
          until = signal,
        ): Promise<SharedSlackSigner> => {
          return client.signer(
            {
              tenantId,
              ...(appId && { appId }),
              ...(unnamed?.teamId && { teamId: unnamed.teamId }),
              ...signed,
              body: body.toString('base64'),
              addressCheck,
            },
            until,
          );
        };
        let appId = named;
        /* Slack's address check and some shortcuts name no app: whoever signed them is the app. */
        if (!appId) {
          const challenge = unnamed?.challenge;
          const found = await signer(undefined, challenge !== undefined);
          if (!found.signed && found.held && challenge !== undefined) {
            /* The app is still being created: Slack gets its answer, and nothing counts as checked. */
            record.describe('url_verification');
            record.decide('address_check_held');
            return { status: 200, body: challenge };
          }
          if (!found.signed || !found.appId) {
            /* Signed, yet no single app: two saved apps hold the secret. */
            record.decide('invalid_signature', found.signed ? 'shared_signing_secret' : undefined);
            return unsigned;
          }
          appId = found.appId;
          if (challenge !== undefined) {
            record.installation(appId);
            record.describe('url_verification');
            record.decide('address_verified');
            return { status: 200, body: { challenge } };
          }
        }
        let security;
        try {
          security = await client.app(tenantId, appId, signal);
        } catch (error) {
          if (error instanceof ServiceError && error.status === 404) {
            record.decide('app_not_found');
            /* A tenant's address answers an unknown app like a wrong signature. */
            return addressed ? { status: 404, body: { error: 'not_found' } } : unsigned;
          }
          throw error;
        }
        record.installation(appId);
        if (kind === 'commands') {
          const parsedCommand = parseSlashCommand(body, headers, {
            signingSecret: security.signingSecret,
            signatureToleranceSeconds: settings.gateway.signatureToleranceSeconds,
          });
          if (!parsedCommand.ok) {
            record.decide(parsedCommand.code);
            return { status: parsedCommand.status, body: { error: parsedCommand.code } };
          }
          const cmd = parsedCommand.command;
          if (cmd.appId !== appId) {
            record.decide('invalid_payload', 'workspace_or_app_mismatch');
            return { status: 400, body: { error: 'invalid_payload' } };
          }
          record.decide('handled');
          if (cmd.command !== '/agent')
            return {
              status: 200,
              body: { response_type: 'ephemeral', text: 'Unsupported command.' },
            };
          const arg = cmd.text.trim();
          const lower = arg.toLowerCase();
          let switchInput: { reset?: boolean; query?: string } = {};
          if (lower === 'reset' || lower === 'default') switchInput = { reset: true };
          else if (arg && lower !== 'list') switchInput = { query: arg };
          try {
            const result = await client.switchAgent(
              tenantId,
              {
                appId,
                teamId: cmd.teamId,
                externalUserId: cmd.userId,
                ...switchInput,
              },
              signal,
            );
            return {
              status: 200,
              body: buildAgentPickerResponse(result, { appTitle: config.APP_TITLE }),
            };
          } catch (error) {
            if (error instanceof ServiceError && error.status === 404) {
              record.decide('workspace_not_found');
              return {
                status: 200,
                body: {
                  response_type: 'ephemeral',
                  text: `This Slack workspace is not connected to ${config.APP_TITLE}.`,
                },
              };
            }
            record.decide('failed');
            throw error;
          }
        }
        const parsed = parseSignedWebhook(
          body,
          headers,
          {
            signingSecret: security.signingSecret,
            signatureToleranceSeconds: settings.gateway.signatureToleranceSeconds,
          },
          interactive,
        );
        if (!parsed.ok) {
          record.decide(parsed.code);
          return { status: parsed.status, body: { error: parsed.code } };
        }
        const request = parsed.request;
        if (request.kind === 'challenge') {
          record.describe('url_verification');
          /* Slack waits for the answer either way; an unrecorded check can be repeated there. */
          try {
            if (kind === 'events')
              await signer(
                appId,
                true,
                AbortSignal.any([signal, AbortSignal.timeout(CHECK_RECORD_MS)]),
              );
          } catch {
            log.warn('slack_address_check_unrecorded');
          }
          record.decide('address_verified');
          return { status: 200, body: { challenge: request.challenge } };
        }
        if (request.kind === 'event') record.event(request.envelope.event);
        else {
          const shape = interactionSchema.safeParse(request.payload);
          record.describe(shape.success ? `interaction.${shape.data.type}` : 'interaction');
        }
        // Says why the refusals below happen; each of them keeps its own status.
        if (request.kind === 'event' && request.envelope.api_app_id !== appId)
          record.decide('invalid_payload', 'workspace_or_app_mismatch');
        if (request.kind === 'event' && lifecycleEvents.has(request.envelope.event.type)) {
          if (request.envelope.api_app_id !== appId)
            return { status: 400, body: { error: 'invalid_payload' } };
          await client.lifecycle(tenantId, appId, request.envelope.team_id, signal);
          record.decide('handled');
          return { status: 200, body: {} };
        }
        if (request.kind === 'event' && request.envelope.event.type === 'app_home_opened') {
          if (request.envelope.api_app_id !== appId)
            return { status: 400, body: { error: 'invalid_payload' } };
          const homeEvent = request.envelope.event;
          if (!homeEvent.user || homeEvent.bot_id) {
            record.decide('ignored', ignoredReason(homeEvent));
            return { status: 200, body: {} };
          }
          const actor = { appId, teamId: request.envelope.team_id, externalUserId: homeEvent.user };
          let snapshot;
          try {
            if ((homeEvent.tab ?? 'home') === 'home') {
              await publishHome(tenantId, actor, signal, homeEvent.view?.hash);
              record.decide('handled');
              return { status: 200, body: {} };
            }
            snapshot = await client.home(tenantId, actor, signal);
          } catch (error) {
            if (error instanceof ServiceError && error.status === 404) {
              record.decide('workspace_not_found');
              return { status: 200, body: {} };
            }
            throw error;
          }
          record.decide('handled');
          if (
            snapshot.botToken &&
            snapshot.nativeSessions &&
            snapshot.linked &&
            snapshot.suggestedPrompts?.length &&
            homeEvent.channel
          ) {
            try {
              await slack.setSuggestedPrompts(
                snapshot.botToken,
                {
                  channelId: homeEvent.channel,
                  prompts: snapshot.suggestedPrompts,
                },
                signal,
              );
            } catch {
              log.warn('slack_assistant_prompts_unavailable');
            }
          }
          return { status: 200, body: {} };
        }
        if (request.kind === 'interaction') {
          const parsedAction = interactionSchema.safeParse(request.payload);
          const action =
            parsedAction.success && parsedAction.data.type === 'block_actions'
              ? parsedAction.data.actions?.[0]
              : undefined;
          if (parsedAction.success && action && WORKSPACE_HOME_ACTION_IDS.has(action.action_id)) {
            const cb = parsedAction.data;
            if (cb.api_app_id !== appId) {
              record.decide('invalid_payload', 'workspace_or_app_mismatch');
              return { status: 400, body: { error: 'invalid_payload' } };
            }
            record.decide('handled');
            if (action.action_id === HOME_ACTION_IDS.OPEN_THREAD) return { status: 200, body: {} };
            const reset = action.action_id === HOME_ACTION_IDS.RESET_INLINE;
            const channelId = reset
              ? undefined
              : parseSelectedChannelId(action.selected_option?.value ?? action.value);
            if (!reset && !channelId) return { status: 200, body: {} };
            let result;
            try {
              result = await client.switchAgent(
                tenantId,
                {
                  appId,
                  teamId: cb.team.id,
                  externalUserId: cb.user.id,
                  ...(reset ? { reset: true } : { channelId: channelId! }),
                },
                signal,
              );
            } catch (error) {
              if (error instanceof ServiceError && error.status === 404) {
                record.decide('workspace_not_found');
                return { status: 200, body: {} };
              }
              record.decide('failed');
              throw error;
            }
            const fromHome =
              action.action_id === HOME_ACTION_IDS.SELECT_HOME || cb.view?.type === 'home';
            if (fromHome) {
              try {
                await publishHome(
                  tenantId,
                  { appId, teamId: cb.team.id, externalUserId: cb.user.id },
                  signal,
                );
              } catch {
                log.warn('slack_home_publish_unavailable');
              }
            } else if (cb.response_url) {
              const picker = buildAgentPickerResponse(result, { appTitle: config.APP_TITLE });
              try {
                await slack.replacePrivateReply(
                  cb.response_url,
                  { text: picker.text, blocks: picker.blocks },
                  signal,
                );
              } catch {
                log.warn('slack_agent_picker_update_unavailable');
              }
            }
            return { status: 200, body: {} };
          }
        }
        const adapter =
          settings.messageAdapter &&
          request.kind === 'event' &&
          isSlackMessage(request.envelope.event)
            ? channels
            : undefined;
        const lookup = slackRouteLookup(request, appId);
        if (!lookup) {
          record.decide(
            'ignored',
            request.kind === 'event' ? ignoredReason(request.envelope.event) : 'no_action',
          );
          return { status: 200, body: {} };
        }
        let route;
        try {
          route = await client.route(tenantId, lookup, signal);
        } catch (error) {
          // A removed installation or stale action is a definitive non-execution outcome.
          if (error instanceof ServiceError && error.status === 404) {
            if (lookup.target.kind === 'thread') record.decide('workspace_not_found');
            else record.decide('ignored', 'unknown_target');
            return { status: 200, body: {} };
          }
          throw error;
        }
        if (route.kind !== 'bound') {
          if (
            (route.workspace.tenantId || '_') !== tenantId ||
            route.workspace.appId !== appId ||
            route.workspace.teamId !== lookup.teamId
          )
            throw new Error('Slack workspace scope changed');
          const decision = route.kind === 'retired_thread' ? 'retired_thread' : 'no_agent';
          const routeMessage =
            route.kind === 'retired_thread'
              ? 'This thread’s agent connection is no longer available. Start a new thread after an administrator updates the connection.'
              : noAgentMessage(config.APP_TITLE);
          const { botToken } = route;
          const tell = (channel: string, user: string, thread?: string, channelThread?: string) =>
            sendNotice(
              slack,
              botToken,
              {
                channel,
                user,
                text: routeMessage,
                thread,
                channelThread,
              },
              log,
              signal,
            );
          if (request.kind === 'event') {
            const event = adapter
              ? adapter.normalize(request.envelope, route.workspace.botUserId)
              : normalizeEvent(request.envelope, { channel: { slack: route.workspace } });
            if (event?.kind === 'message') {
              const { externalChannelId, externalThreadKey, actor, eventId } = event.admission;
              const thread = externalThreadKey.slice(externalChannelId.length + 1);
              const sent = await answers.once(`${actor.appId}:${actor.teamId}:${eventId}`, () =>
                told(tell(externalChannelId, actor.externalUserId, thread), decision),
              );
              record.decide(sent ?? 'already_answered');
            } else if (event) {
              record.decide(decision);
            } else {
              record.decide(
                'ignored',
                ignoredReason(request.envelope.event, route.workspace.botUserId),
              );
            }
          } else if (request.kind === 'interaction') {
            const parsedShortcut = interactionSchema.safeParse(request.payload);
            if (
              parsedShortcut.success &&
              parsedShortcut.data.type === 'view_submission' &&
              parsedShortcut.data.view?.callback_id === SHORTCUT_MODAL_CALLBACK_ID
            ) {
              record.decide(decision);
              return {
                status: 200,
                body: {
                  response_action: 'errors',
                  errors: { [SHORTCUT_ASK_BLOCK_ID]: routeMessage },
                },
              };
            }
            const callback = parsedShortcut.data;
            if (
              callback?.type === 'view_submission' &&
              callback.view?.callback_id === 'channel_native_review'
            ) {
              record.decide(decision);
              return { status: 200, body: unavailableReview(routeMessage) };
            }
            const channel = callback?.container?.channel_id ?? callback?.channel?.id;
            if (
              channel &&
              (callback?.type === 'message_action' || callback?.type === 'block_actions')
            ) {
              const { user, message, container } = callback;
              // A root timestamp can start a DM thread, but Slack hides a channel
              // ephemeral in an empty thread. Only an explicit parent is safe there.
              const parent = message?.thread_ts ?? container?.thread_ts;
              const timestamp = message?.ts ?? container?.message_ts;
              const thread = parent ?? timestamp;
              const channelThread = parent !== timestamp ? parent : undefined;
              const click =
                callback.trigger_id ?? callback.actions?.[0]?.action_ts ?? callback.action_ts;
              const send = () => told(tell(channel, user.id, thread, channelThread), decision);
              const sent = click
                ? await answers.once(`${appId}:${lookup.teamId}:click:${user.id}:${click}`, send)
                : await send();
              record.decide(sent ?? 'already_answered');
            } else {
              record.decide(decision);
            }
          }
          return { status: 200, body: {} };
        }
        if (route.tenantId !== tenantId) throw new Error('Slack route tenant changed');
        const scoped = resolveGatewayConfig(
          { ...config, CHANNEL_TENANT_ID: route.tenantId, CHANNEL_ID: route.channelId },
          settings.gateway,
        );
        const channel = new ChannelClient(scoped, transport);
        const bundle = await channel.channel(signal);
        if (
          bundle.channel.workspaceId !== route.workspaceId ||
          bundle.channel.slack.appId !== appId ||
          bundle.channel.slack.teamId !== lookup.teamId
        )
          throw new Error('Slack installation changed during dispatch');
        const app = new GatewayApp(scoped, channel, slack, log, this.shortcutPrompts, answers);
        const payload = request.kind === 'event' ? request.envelope : request.payload;
        return {
          status: 200,
          body: (await app.dispatch(payload, interactive, signal, bundle, adapter, record)) ?? {},
        };
      }),
    });
  }
  async http(request: IncomingMessage, response: ServerResponse): Promise<void> {
    await this.ingress.http(request, response);
  }
}
