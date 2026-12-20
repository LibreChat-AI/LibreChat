import type { ChannelReplyMapping } from 'librechat-data-provider';
import { assertChannelTenant, hasChannelAuthority, isChannelScopeClosed } from './channelScope';
import { initializeResponseScopes, responseScopeKeys } from './responseScope';
import { SERVER_AUTHORED_MESSAGE_FILTER } from '~/utils/authored';
import { createResponseScopeModel } from '~/models/responseScope';

export class ChannelFeedbackAuthorityError extends Error {
  constructor() {
    super('Channel feedback authority unavailable');
    this.name = 'ChannelFeedbackAuthorityError';
  }
}

export function sameFeedbackSource(left: ChannelReplyMapping, right: ChannelReplyMapping): boolean {
  return [
    'tenantId',
    'channelId',
    'channelRevision',
    'teamId',
    'agentId',
    'runId',
    'responseId',
    'messageId',
    'conversationId',
    'principalId',
  ].every(
    (key) => left[key as keyof ChannelReplyMapping] === right[key as keyof ChannelReplyMapping],
  );
}

export interface ChannelFeedbackSourceState {
  expiredAt: Date | null;
  sampled?: boolean;
  destinationIds?: string[];
  langfuseRunId?: string;
  centralTraceExportEnabled?: boolean;
}

const ownerOf = (mapping: ChannelReplyMapping) => ({
  userId: mapping.principalId,
  tenantId: mapping.tenantId === '_' ? undefined : mapping.tenantId,
});

/** The earliest of these dates; one that is no date ends the authority. */
function earliest(dates: Array<Date | null | undefined>): Date | null {
  const times = dates.flatMap((date) => (date == null ? [] : [new Date(date).getTime()]));
  if (times.some((time) => !Number.isFinite(time))) throw new ChannelFeedbackAuthorityError();
  return times.length ? new Date(Math.min(...times)) : null;
}

const isExpired = ({ expiredAt }: ChannelFeedbackSourceState) =>
  expiredAt != null && expiredAt.getTime() <= Date.now();

/** The account's and the conversation's scope. `deadline` is one that their rows are just getting. */
function readAnchors(mongoose: typeof import('mongoose'), mapping: ChannelReplyMapping) {
  return createResponseScopeModel(mongoose)
    .find({ _id: { $in: responseScopeKeys(ownerOf(mapping), mapping.conversationId) } })
    .select('expiredAt deadline closed')
    .read('primary')
    .lean();
}

async function readSource(
  mongoose: typeof import('mongoose'),
  mapping: ChannelReplyMapping,
): Promise<ChannelFeedbackSourceState> {
  const { userId, tenantId } = ownerOf(mapping);
  const [message, anchors] = await Promise.all([
    mongoose
      .model('Message')
      .findOne({
        user: userId,
        tenantId: tenantId ?? { $in: [null, ''] },
        conversationId: mapping.conversationId,
        messageId: mapping.messageId,
        ...SERVER_AUTHORED_MESSAGE_FILTER,
      })
      .select(
        'expiredAt langfuseSampled langfuseDestinationIds langfuseRunId langfuseCentralTraceExportEnabled',
      )
      .read('primary')
      .lean<{
        expiredAt?: Date | null;
        langfuseSampled?: boolean;
        langfuseDestinationIds?: string[];
        langfuseRunId?: string;
        langfuseCentralTraceExportEnabled?: boolean;
      }>(),
    readAnchors(mongoose, mapping),
  ]);
  if (!message || anchors.length !== 2 || anchors.some((anchor) => anchor.closed))
    throw new ChannelFeedbackAuthorityError();
  return {
    expiredAt: earliest([
      message.expiredAt,
      ...anchors.flatMap((anchor) => [anchor.expiredAt, anchor.deadline]),
    ]),
    sampled: message.langfuseSampled,
    destinationIds: message.langfuseDestinationIds,
    langfuseRunId: message.langfuseRunId,
    centralTraceExportEnabled: message.langfuseCentralTraceExportEnabled,
  };
}

/**
 * Whether feedback on this reply may be kept now, and until when. This only reads: a writer
 * stores its row first and asks again afterwards, because a deletion closes the account, the
 * conversation or the channel before it looks for rows.
 */
export async function readChannelFeedbackAuthority(
  mongoose: typeof import('mongoose'),
  mapping: ChannelReplyMapping,
): Promise<ChannelFeedbackSourceState> {
  assertChannelTenant(mapping.tenantId);
  if (
    [
      mapping.principalId,
      mapping.conversationId,
      mapping.messageId,
      mapping.channelId,
      mapping.channelRevision,
      mapping.agentId,
      mapping.teamId,
    ].some((value) => typeof value !== 'string' || !value) ||
    mapping.messageId !== mapping.responseId
  )
    throw new ChannelFeedbackAuthorityError();
  await initializeResponseScopes(
    mongoose,
    responseScopeKeys(ownerOf(mapping), mapping.conversationId),
  );
  const { tenantId, channelId, agentId, channelRevision, teamId } = mapping;
  const [state, allowed] = await Promise.all([
    readSource(mongoose, mapping),
    hasChannelAuthority(mongoose, { tenantId, channelId, agentId, channelRevision, teamId }),
  ]);
  if (!allowed || isExpired(state)) throw new ChannelFeedbackAuthorityError();
  return state;
}

/**
 * For a row that was stored while feedback was allowed and no longer is. Null when something it
 * belongs to was deleted or has expired; a paused channel only takes no new feedback.
 */
export async function readStoredFeedback(
  mongoose: typeof import('mongoose'),
  mapping: ChannelReplyMapping,
): Promise<ChannelFeedbackSourceState | null> {
  if (await isChannelScopeClosed(mongoose, mapping.tenantId, mapping.channelId)) return null;
  try {
    const state = await readSource(mongoose, mapping);
    return isExpired(state) ? null : state;
  } catch (error) {
    if (error instanceof ChannelFeedbackAuthorityError) return null;
    throw error;
  }
}

/**
 * For a row whose writer stopped before its second look: the deadline that it has to keep, or
 * `erased` when its account, conversation or channel was deleted before it was stored.
 */
export async function readLateFeedback(
  mongoose: typeof import('mongoose'),
  mapping: ChannelReplyMapping,
): Promise<{ erased: boolean; expiredAt: Date | null }> {
  const [anchors, closed] = await Promise.all([
    readAnchors(mongoose, mapping),
    isChannelScopeClosed(mongoose, mapping.tenantId, mapping.channelId),
  ]);
  return {
    erased: closed || anchors.some((anchor) => anchor.closed),
    expiredAt: earliest(anchors.flatMap((anchor) => [anchor.expiredAt, anchor.deadline])),
  };
}
