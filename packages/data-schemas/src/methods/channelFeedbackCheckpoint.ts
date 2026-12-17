import type { ChannelFeedbackLedger, ChannelFeedbackEventRecord } from '~/models/channelFeedback';
import {
  CHANNEL_FEEDBACK_RECEIPT_RETENTION_MS,
  CHANNEL_FEEDBACK_VOTE_SLOTS_HARD_MAX,
  channelFeedbackReactionIdentity,
  isLaterChannelFeedbackEvent,
} from './channelFeedbackProtocol';
import { sameFeedbackSource, ChannelFeedbackAuthorityError } from './channelFeedbackScope';

/** A missed attempt means that another vote was saved meanwhile. */
const CONTENTION_ATTEMPTS = 8;
const slotKey = (message: string, reaction: string) =>
  JSON.stringify([message, channelFeedbackReactionIdentity(reaction)]);

function feedbackCheckpoint(record: ChannelFeedbackLedger) {
  if (record.votes.length > CHANNEL_FEEDBACK_VOTE_SLOTS_HARD_MAX)
    throw new TypeError('Invalid feedback checkpoint footprint');
  return {
    ids: record.votes.map((vote) => vote.eventId),
    slots: new Map(
      record.votes.map((vote) => [slotKey(vote.externalMessageKey, vote.reaction), vote]),
    ),
  };
}

/**
 * Marks an event as processed and sorts the receipts of its ledger: those of current votes are
 * kept, replaced ones expire. Every write can be repeated. The ledger may change meanwhile, so
 * the work starts over until the ledger is still the one it was done for; the last vote that was
 * saved decides. The event itself comes last: until then the feedback worker repeats all of it.
 */
export async function acknowledgeFeedbackReceipt(
  mongoose: typeof import('mongoose'),
  record: ChannelFeedbackEventRecord,
): Promise<void> {
  const ledgers = mongoose.model<ChannelFeedbackLedger>('ChannelFeedback');
  const events = mongoose.model<ChannelFeedbackEventRecord>('ChannelFeedbackEvent');
  const { tenantId, channelId, eventId, digest, ledgerKey: key, event } = record;
  if (tenantId !== record.mapping.tenantId || channelId !== record.mapping.channelId)
    throw new ChannelFeedbackAuthorityError();
  for (let attempt = 0; attempt < CONTENTION_ATTEMPTS; attempt++) {
    const ledger = await ledgers.findOne({ tenantId, key }).read('primary').lean();
    if (!ledger || !sameFeedbackSource(ledger.mapping, record.mapping))
      throw new ChannelFeedbackAuthorityError();
    const { ids, slots } = feedbackCheckpoint(ledger);
    const current = slots.get(slotKey(event.externalMessageKey, event.reaction));
    if (!current || (current.eventId !== eventId && !isLaterChannelFeedbackEvent(current, event)))
      throw new Error('Feedback acknowledgement precedes its canonical checkpoint');
    const expiresAt = new Date(Date.now() + CHANNEL_FEEDBACK_RECEIPT_RETENTION_MS);
    const receipts = { tenantId, ledgerKey: key, processed: true };
    await events.updateMany(
      { ...receipts, eventId: { $in: ids }, receiptExpiresAt: { $exists: true } },
      { $unset: { receiptExpiresAt: '' } },
      { timestamps: false },
    );
    await events.updateMany(
      { ...receipts, eventId: { $nin: ids }, receiptExpiresAt: null },
      { $set: { receiptExpiresAt: expiresAt } },
      { timestamps: false },
    );
    await events.updateOne(
      { tenantId, channelId, eventId, digest },
      {
        $set: { processed: true },
        ...(ids.includes(eventId)
          ? { $unset: { receiptExpiresAt: '' } }
          : { $min: { receiptExpiresAt: expiresAt } }),
      },
    );
    if (await ledgers.exists({ tenantId, key, revision: ledger.revision }).read('primary')) return;
  }
  throw new Error('Channel feedback ledger is contended');
}
