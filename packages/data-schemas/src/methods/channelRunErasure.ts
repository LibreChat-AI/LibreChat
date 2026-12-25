import type { ResponseOwner } from '~/models/response';
import { createChannelRunModel } from '~/models/channelRun';
import { activeStates } from './channelProtocol';

/** What a run was asked besides its message: the thread it was asked in and the files sent along. */
const context = {
  inboundFiles: 1,
  'admission.files': 1,
  'execution.threadContext': 1,
  'execution.viewedChannelId': 1,
  'execution.timezone': 1,
} as const;

/**
 * Takes the question and the answer out of a finished run. The record itself stays: it is what
 * recognizes a message that the provider delivers a second time.
 */
export const withoutChannelText: {
  $set: Record<string, string>;
  $unset: Record<string, 1>;
} = {
  $set: { 'admission.input': '' },
  $unset: { ...context, snapshot: 1, progress: 1, plan: 1 },
};

/**
 * Removes what channel runs keep of deleted conversations. Call only after the response scopes of
 * the conversations are closed.
 *
 * A run whose answer was still being written becomes a stopped one that never started, because its
 * response is gone. Its worker then tells the person so and frees the thread. A run whose answer is
 * already being sent keeps it until then, and loses it when it ends.
 */
export async function eraseChannelRunText(
  mongoose: typeof import('mongoose'),
  owner: ResponseOwner,
  conversationIds: readonly string[],
): Promise<void> {
  const runs = createChannelRunModel(mongoose);
  const deleted = {
    tenantId: owner.tenantId || '_',
    'principal.userId': owner.userId,
    'execution.conversationId': { $in: conversationIds },
  };
  await runs.updateMany(
    {
      ...deleted,
      state: { $in: activeStates },
      'execution.responseId': { $type: 'string' },
      plan: { $exists: false },
    },
    {
      $set: { 'admission.input': '', cancellationRequested: true, leaseExpiresAt: 0 },
      $unset: {
        ...context,
        snapshot: 1,
        leaseOwner: 1,
        'execution.apiKeyId': 1,
        'execution.responseId': 1,
        'execution.encryptedApiKey': 1,
        'execution.generationCreatedAt': 1,
      },
    },
  );
  // Second, so that a run that ended in between is found here.
  await runs.updateMany({ ...deleted, state: { $nin: activeStates } }, withoutChannelText);
}
