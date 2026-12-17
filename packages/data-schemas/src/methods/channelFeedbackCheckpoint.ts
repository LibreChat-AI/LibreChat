import type { ChannelFeedbackLedger, ChannelFeedbackEventRecord } from '~/models/channelFeedback';
import {
  CHANNEL_FEEDBACK_RECEIPT_RETENTION_MS,
  CHANNEL_FEEDBACK_VOTE_SLOTS_HARD_MAX,
  channelFeedbackReactionIdentity,
  isLaterChannelFeedbackEvent,
} from './channelFeedbackProtocol';
import { sameFeedbackSource, ChannelFeedbackAuthorityError } from './channelFeedbackScope';

/** Both names Slack may use for one reaction. */
function reactionNames(reaction: string): string[] {
  const name = channelFeedbackReactionIdentity(reaction);
  const alias = name.replace(/^thumbsup(?=::|$)/, '+1').replace(/^thumbsdown(?=::|$)/, '-1');
  return [...new Set([name, alias])];
}

/**
 * Marks an event as processed. Its receipt is kept while its vote counts, and those of older votes
 * with the same reaction expire. A vote that has been replaced never counts again, so this stays
 * right when the ledger changes meanwhile, and every write can be repeated. The event itself comes
 * last: until then the feedback worker repeats all of it.
 */
export async function acknowledgeFeedbackReceipt(
  mongoose: typeof import('mongoose'),
  record: ChannelFeedbackEventRecord,
): Promise<void> {
  const ledgers = mongoose.model<ChannelFeedbackLedger>('ChannelFeedback');
  const events = mongoose.model<ChannelFeedbackEventRecord>('ChannelFeedbackEvent');
  const { tenantId, channelId, eventId, digest, ledgerKey, event } = record;
  if (tenantId !== record.mapping.tenantId || channelId !== record.mapping.channelId)
    throw new ChannelFeedbackAuthorityError();
  const ledger = await ledgers.findOne({ tenantId, key: ledgerKey }).read('primary').lean();
  if (!ledger || !sameFeedbackSource(ledger.mapping, record.mapping))
    throw new ChannelFeedbackAuthorityError();
  if (ledger.votes.length > CHANNEL_FEEDBACK_VOTE_SLOTS_HARD_MAX)
    throw new TypeError('Invalid feedback checkpoint footprint');
  const names = reactionNames(event.reaction);
  const current = ledger.votes.find(
    (vote) => vote.externalMessageKey === event.externalMessageKey && names.includes(vote.reaction),
  );
  if (!current || (current.eventId !== eventId && !isLaterChannelFeedbackEvent(current, event)))
    throw new Error('Feedback acknowledgement precedes its canonical checkpoint');
  const { eventTimestampUs } = current;
  // Also those not processed yet: their own acknowledgement may still see an older ledger.
  await events.updateMany(
    {
      tenantId,
      ledgerKey,
      'event.externalMessageKey': event.externalMessageKey,
      'event.reaction': { $in: names },
      $or: [
        { 'event.eventTimestampUs': { $lt: eventTimestampUs } },
        { 'event.eventTimestampUs': eventTimestampUs, 'event.eventId': { $lt: current.eventId } },
      ],
      receiptExpiresAt: null,
    },
    { $set: { receiptExpiresAt: new Date(Date.now() + CHANNEL_FEEDBACK_RECEIPT_RETENTION_MS) } },
    { timestamps: false },
  );
  await events.updateOne({ tenantId, channelId, eventId, digest }, { $set: { processed: true } });
}
