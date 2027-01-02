import type { ChannelFeedbackActor, ChannelReplyMapping } from 'librechat-data-provider';
import { SERVER_AUTHORED_MESSAGE_FILTER } from '~/utils/authored';
import { assertChannelTenant } from './channelScope';

export type ChannelFeedbackReplySource = Omit<
  ChannelReplyMapping,
  'traceId' | 'centralTraceExportEnabled'
> & { langfuseRunId?: string; centralTraceExportEnabled?: boolean };

type DeliveredChannelRun = {
  tenantId: string;
  channelId: string;
  channelRevision: string;
  teamId: string;
  agentId: string;
  runId: string;
  responseId: string;
  conversationId?: string;
  principalId?: string;
};

type FeedbackReplyMessage = {
  messageId?: string;
  langfuseRunId?: string;
  langfuseCentralTraceExportEnabled?: boolean;
  langfuseSampled?: boolean;
  langfuseDestinationIds?: string[];
  isTemporary?: boolean;
};

/** Dedicated metadata projection for feedback on a delivered reply; never exposes history or credentials. */
export async function readChannelFeedbackReplySource(
  mongoose: typeof import('mongoose'),
  actor: ChannelFeedbackActor,
  externalMessageKey: string,
): Promise<ChannelFeedbackReplySource | null> {
  assertChannelTenant(actor.tenantId);
  // Two queries instead of a correlated `$lookup` so Amazon DocumentDB 5.0 accepts the read.
  const runs = await mongoose.model('ChannelRun').aggregate<DeliveredChannelRun>([
    {
      $match: {
        tenantId: actor.tenantId,
        channelId: actor.channelId,
        agentId: actor.agentId,
        state: 'delivered',
        'principal.channelRevision': actor.channelRevision,
        'admission.actor.teamId': actor.teamId,
        'execution.protocol': 'responses',
        'snapshot.responseId': { $type: 'string', $ne: '' },
        $expr: { $eq: ['$execution.responseId', '$snapshot.responseId'] },
        receipts: { $elemMatch: { outcome: 'confirmed', externalMessageKey } },
      },
    },
    { $limit: 2 },
    {
      $project: {
        _id: 0,
        tenantId: 1,
        channelId: 1,
        channelRevision: '$principal.channelRevision',
        teamId: '$admission.actor.teamId',
        agentId: 1,
        runId: 1,
        responseId: '$snapshot.responseId',
        conversationId: '$execution.conversationId',
        principalId: '$principal.userId',
      },
    },
  ]);
  if (runs.length !== 1) {
    return null;
  }
  const run = runs[0];
  if (!run.responseId || !run.conversationId || !run.principalId) {
    return null;
  }
  const message = await mongoose
    .model('Message')
    .findOne({
      tenantId: actor.tenantId === '_' ? { $in: [null, ''] } : actor.tenantId,
      user: run.principalId,
      conversationId: run.conversationId,
      messageId: run.responseId,
      ...SERVER_AUTHORED_MESSAGE_FILTER,
      $or: [{ expiredAt: null }, { expiredAt: { $gt: new Date() } }],
    })
    .select({
      _id: 0,
      messageId: 1,
      langfuseRunId: 1,
      langfuseCentralTraceExportEnabled: 1,
      langfuseSampled: 1,
      langfuseDestinationIds: 1,
      isTemporary: 1,
    })
    .lean<FeedbackReplyMessage | null>();
  if (!message?.messageId || message.messageId !== run.responseId) {
    return null;
  }
  return {
    tenantId: run.tenantId,
    channelId: run.channelId,
    channelRevision: run.channelRevision,
    teamId: run.teamId,
    agentId: run.agentId,
    externalMessageKey,
    runId: run.runId,
    responseId: run.responseId,
    messageId: message.messageId,
    conversationId: run.conversationId,
    principalId: run.principalId,
    ...(message.langfuseRunId !== undefined && { langfuseRunId: message.langfuseRunId }),
    ...(message.isTemporary !== undefined && { isTemporary: message.isTemporary }),
    ...(message.langfuseCentralTraceExportEnabled !== undefined && {
      centralTraceExportEnabled: message.langfuseCentralTraceExportEnabled,
    }),
    ...(message.langfuseSampled !== undefined && { sampled: message.langfuseSampled }),
    ...(message.langfuseDestinationIds !== undefined && {
      destinationIds: message.langfuseDestinationIds,
    }),
  };
}
