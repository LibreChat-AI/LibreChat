import { SLACK_CHANNEL_LIFECYCLE_EVENTS } from 'librechat-data-provider';
import type { SharedSlackGatewayBootstrap } from 'librechat-data-provider';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { SharedGatewayConfig } from '../config';
import type { ShortcutPromptCache } from '../app';
import type { SlackChannels } from '../providers';
import type { Logger } from '../types';
import {
  HOME_ACTION_IDS,
  WORKSPACE_HOME_ACTION_IDS,
  buildAgentPickerResponse,
  buildAppHomeView,
  parseSelectedChannelId,
} from '../home';
import { parseSignedWebhook, parseSlashCommand, normalizeEvent, isSlackMessage } from '../events';
import { SHORTCUT_ASK_BLOCK_ID, SHORTCUT_MODAL_CALLBACK_ID } from '../shortcuts';
import { ingressReaders, resolveGatewayConfig } from '../config';
import { SlackClient, SlackWriteError } from '../slack';
import { GatewayApp, interactionSchema } from '../app';
import { ServiceError } from '../transport';
import { WorkspaceClient } from './client';
import { slackRouteLookup } from './route';
import { SlackHTTPServer } from '../http';
import { ChannelClient } from '../client';

const callback = /^\/slack\/(events|interactions|commands)\/([-\w.]{1,128})\/(A[A-Z0-9]{1,255})$/;
const lifecycleEvents = new Set<string>(SLACK_CHANNEL_LIFECYCLE_EVENTS);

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
      dispatch: async (body, headers, interactive, signal, path) => {
        const scope = callback.exec(path);
        if (!scope) return { status: 404, body: { error: 'not_found' } };
        const [, kind, tenantId, appId] = scope;
        const settings = await client.bootstrap(signal);
        let security;
        try {
          security = await client.app(tenantId, appId, signal);
        } catch (error) {
          if (error instanceof ServiceError && error.status === 404)
            return { status: 404, body: { error: 'not_found' } };
          throw error;
        }
        if (kind === 'commands') {
          const parsedCommand = parseSlashCommand(body, headers, {
            signingSecret: security.signingSecret,
            signatureToleranceSeconds: settings.gateway.signatureToleranceSeconds,
          });
          if (!parsedCommand.ok)
            return { status: parsedCommand.status, body: { error: parsedCommand.code } };
          const cmd = parsedCommand.command;
          if (cmd.appId !== appId) return { status: 400, body: { error: 'invalid_payload' } };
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
            if (error instanceof ServiceError && error.status === 404)
              return {
                status: 200,
                body: {
                  response_type: 'ephemeral',
                  text: `This Slack workspace is not connected to ${config.APP_TITLE}.`,
                },
              };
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
        if (!parsed.ok) return { status: parsed.status, body: { error: parsed.code } };
        const request = parsed.request;
        if (request.kind === 'challenge')
          return { status: 200, body: { challenge: request.challenge } };
        if (request.kind === 'event' && lifecycleEvents.has(request.envelope.event.type)) {
          if (request.envelope.api_app_id !== appId)
            return { status: 400, body: { error: 'invalid_payload' } };
          await client.lifecycle(tenantId, appId, request.envelope.team_id, signal);
          return { status: 200, body: {} };
        }
        if (request.kind === 'event' && request.envelope.event.type === 'app_home_opened') {
          if (request.envelope.api_app_id !== appId)
            return { status: 400, body: { error: 'invalid_payload' } };
          const homeEvent = request.envelope.event;
          if (!homeEvent.user || homeEvent.bot_id) return { status: 200, body: {} };
          const actor = { appId, teamId: request.envelope.team_id, externalUserId: homeEvent.user };
          let snapshot;
          try {
            if ((homeEvent.tab ?? 'home') === 'home') {
              await publishHome(tenantId, actor, signal, homeEvent.view?.hash);
              return { status: 200, body: {} };
            }
            snapshot = await client.home(tenantId, actor, signal);
          } catch (error) {
            if (error instanceof ServiceError && error.status === 404)
              return { status: 200, body: {} };
            throw error;
          }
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
            if (cb.api_app_id !== appId) return { status: 400, body: { error: 'invalid_payload' } };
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
              if (error instanceof ServiceError && error.status === 404)
                return { status: 200, body: {} };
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
        if (!lookup) return { status: 200, body: {} };
        let route;
        try {
          route = await client.route(tenantId, lookup, signal);
        } catch (error) {
          // A removed installation or stale action is a definitive non-execution outcome.
          if (error instanceof ServiceError && error.status === 404)
            return { status: 200, body: {} };
          throw error;
        }
        if (route.kind !== 'bound') {
          if (
            (route.workspace.tenantId || '_') !== tenantId ||
            route.workspace.appId !== appId ||
            route.workspace.teamId !== lookup.teamId
          )
            throw new Error('Slack workspace scope changed');
          if (request.kind === 'event') {
            const event = adapter
              ? adapter.normalize(request.envelope, route.workspace.botUserId)
              : normalizeEvent(request.envelope, { channel: { slack: route.workspace } });
            if (event?.kind === 'message') {
              try {
                await slack.ephemeral(
                  route.botToken,
                  {
                    channel: event.admission.externalChannelId,
                    user: event.admission.actor.externalUserId,
                    text:
                      route.kind === 'retired_thread'
                        ? 'This thread’s agent connection is no longer available. Start a new thread after an administrator updates the connection.'
                        : 'No agent is configured for this Slack conversation. Ask your LibreChat administrator to connect an agent.',
                  },
                  signal,
                );
              } catch (error) {
                if (!(error instanceof SlackWriteError) || error.outcome !== 'permanent')
                  throw error;
                log.warn('slack_routing_notice_rejected');
              }
            }
          } else if (request.kind === 'interaction') {
            const parsedShortcut = interactionSchema.safeParse(request.payload);
            const routeMessage =
              route.kind === 'retired_thread'
                ? 'This thread’s agent connection is no longer available. Start a new thread after an administrator updates the connection.'
                : 'No agent is configured for this Slack conversation. Ask your LibreChat administrator to connect an agent.';
            if (
              parsedShortcut.success &&
              parsedShortcut.data.type === 'view_submission' &&
              parsedShortcut.data.view?.callback_id === SHORTCUT_MODAL_CALLBACK_ID
            ) {
              return {
                status: 200,
                body: {
                  response_action: 'errors',
                  errors: { [SHORTCUT_ASK_BLOCK_ID]: routeMessage },
                },
              };
            }
            if (
              parsedShortcut.success &&
              parsedShortcut.data.type === 'message_action' &&
              parsedShortcut.data.channel?.id
            ) {
              try {
                await slack.ephemeral(
                  route.botToken,
                  {
                    channel: parsedShortcut.data.channel.id,
                    user: parsedShortcut.data.user.id,
                    text: routeMessage,
                  },
                  signal,
                );
              } catch (error) {
                if (!(error instanceof SlackWriteError) || error.outcome !== 'permanent')
                  throw error;
                log.warn('slack_routing_notice_rejected');
              }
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
        const app = new GatewayApp(scoped, channel, slack, log, this.shortcutPrompts);
        const payload = request.kind === 'event' ? request.envelope : request.payload;
        return {
          status: 200,
          body: (await app.dispatch(payload, interactive, signal, bundle, adapter)) ?? {},
        };
      },
    });
  }
  async http(request: IncomingMessage, response: ServerResponse): Promise<void> {
    await this.ingress.http(request, response);
  }
}
