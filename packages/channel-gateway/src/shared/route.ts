import { z } from 'zod';
import type { SharedSlackRouteLookup } from 'librechat-data-provider';
import type { SlackWebhookRequest } from '../events';
import {
  SHORTCUT_CALLBACK_IDS,
  SHORTCUT_MODAL_CALLBACK_ID,
  parseAskShortcutMetadata,
} from '../shortcuts';
import { isSlackMessage, isSlackNotice } from '../events';
import { INLINE_APPROVAL_ACTION_IDS } from '../review';
import { interactionSchema } from '../app';
import { POST_ACTION } from '../private';

const reference = z.object({ runId: z.string().min(1).max(256) });
const linkReference = z.object({ linkId: z.string().min(1).max(256) });
const messageItem = z.object({ type: z.literal('message'), channel: z.string(), ts: z.string() });

/** This chooses a lookup only; the bound dispatch still validates the complete actor/action. */
export function slackRouteLookup(
  request: Exclude<SlackWebhookRequest, { kind: 'challenge' }>,
  appId: string,
): SharedSlackRouteLookup | undefined {
  if (request.kind === 'event') {
    const { envelope } = request;
    if (envelope.api_app_id !== appId) throw new Error('Slack app mismatch');
    const event = envelope.event;
    if (
      event.type === 'assistant_thread_started' ||
      event.type === 'assistant_thread_context_changed'
    ) {
      const thread = event.assistant_thread;
      if (!thread) return;
      return {
        appId,
        teamId: envelope.team_id,
        target: {
          kind: 'thread',
          actorId: thread.user_id,
          externalChannelId: thread.channel_id,
          externalThreadKey: `${thread.channel_id}:${thread.thread_ts}`,
        },
      };
    }
    if (!event.user || event.bot_id || isSlackNotice(event)) return;
    if (['reaction_added', 'reaction_removed'].includes(event.type)) {
      const item = messageItem.safeParse(event.item);
      if (!item.success) return;
      return {
        appId,
        teamId: envelope.team_id,
        target: { kind: 'message', externalMessageKey: `${item.data.channel}:${item.data.ts}` },
      };
    }
    if (!isSlackMessage(event) && event.type !== 'agent_session_stopped') return;
    const timestamp =
      event.thread_ts ?? (event.type !== 'agent_session_stopped' ? event.ts : undefined);
    if (!event.channel || !timestamp) throw new Error('Missing Slack thread');
    return {
      appId,
      teamId: envelope.team_id,
      target: {
        kind: 'thread',
        actorId: event.user,
        externalChannelId: event.channel,
        externalThreadKey: `${event.channel}:${timestamp}`,
      },
    };
  }
  const callback = interactionSchema.parse(request.payload);
  if (
    (callback.api_app_id !== undefined && callback.api_app_id !== appId) ||
    (callback.type !== 'message_action' && callback.api_app_id !== appId)
  )
    throw new Error('Slack app mismatch');
  if (callback.type === 'view_closed') return;
  const root = { appId, teamId: callback.team.id };
  if (callback.type === 'message_action') {
    if (
      callback.callback_id !== SHORTCUT_CALLBACK_IDS.ASK &&
      callback.callback_id !== SHORTCUT_CALLBACK_IDS.SUMMARIZE
    )
      throw new Error('Unsupported Slack message shortcut');
    const channel = callback.channel?.id;
    const ts = callback.message?.thread_ts ?? callback.message?.ts;
    if (!channel || !ts) throw new Error('Missing Slack shortcut message');
    return {
      ...root,
      target: {
        kind: 'thread',
        actorId: callback.user.id,
        externalChannelId: channel,
        externalThreadKey: `${channel}:${ts}`,
      },
    };
  }
  if (callback.type === 'view_submission') {
    if (callback.view?.callback_id === SHORTCUT_MODAL_CALLBACK_ID) {
      const meta = parseAskShortcutMetadata(callback.view.private_metadata);
      if (!meta) throw new Error('Invalid shortcut modal metadata');
      return {
        ...root,
        target: {
          kind: 'thread',
          actorId: callback.user.id,
          externalChannelId: meta.channelId,
          externalThreadKey: `${meta.channelId}:${meta.threadTs}`,
        },
      };
    }
    const data = reference.parse(JSON.parse(callback.view?.private_metadata ?? ''));
    return { ...root, target: { kind: 'run', runId: data.runId } };
  }
  const action = callback.actions?.[0];
  if (!action) throw new Error('Missing Slack action');
  if (
    [
      'channel_run_open',
      'channel_sign_in_open',
      'channel_presentation_link_0',
      'channel_presentation_link_1',
      'channel_presentation_link_2',
    ].includes(action.action_id)
  )
    return;
  if (action.action_id === 'channel_feedback') {
    const channel = callback.container?.channel_id ?? callback.channel?.id;
    if (!channel || !callback.container?.message_ts) throw new Error('Missing feedback message');
    return {
      ...root,
      target: {
        kind: 'message',
        externalMessageKey: `${channel}:${callback.container.message_ts}`,
      },
    };
  }
  if (['channel_link_confirm', 'channel_link_open'].includes(action.action_id)) {
    const data = linkReference.parse(JSON.parse(action.value ?? ''));
    return { ...root, target: { kind: 'link', linkId: data.linkId } };
  }
  if (
    ![
      'channel_run_cancel',
      'channel_run_retry',
      'channel_run_review',
      POST_ACTION,
      'channel_native_write',
    ].includes(action.action_id) &&
    !(INLINE_APPROVAL_ACTION_IDS as readonly string[]).includes(action.action_id) &&
    !action.action_id.startsWith('channel_native_choice_')
  )
    throw new Error('Unsupported Slack action');
  const data = reference.parse(JSON.parse(action.value ?? ''));
  return { ...root, target: { kind: 'run', runId: data.runId } };
}
