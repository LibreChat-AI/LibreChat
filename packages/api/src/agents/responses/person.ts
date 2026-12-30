import type { AllMethods, AppConfig } from '@librechat/data-schemas';
import { getBackgroundResponseWorkerRecord } from './worker';
import { channelMessageText } from '~/channels/threadText';
import { isDelegatedKeyRun } from '~/apiKeys/grants';

export type RunKeyReader = Pick<AllMethods, 'getAgentApiKeyById'>;
type RunKey = Awaited<ReturnType<RunKeyReader['getAgentApiKeyById']>>;

/**
 * Whether an API run answers a message of a channel, by the name the server gives such a run. Any
 * caller can choose a name like it, so this may only take something from a run.
 */
export function hasChannelName(req: object): boolean {
  return getBackgroundResponseWorkerRecord(req)?.requestKey?.startsWith('channel:') === true;
}

const keys = new WeakMap<object, Promise<RunKey>>();

/** The key a background run was started with, read once for each request. */
function readKey(req: object, db: RunKeyReader): Promise<RunKey> {
  let key = keys.get(req);
  if (!key) {
    const record = getBackgroundResponseWorkerRecord(req);
    key = record?.sourceKeyId
      ? db.getAgentApiKeyById(record.sourceKeyId, record.userId)
      : Promise.resolve(null);
    keys.set(req, key);
  }
  return key;
}

export type ChannelMessageReader = RunKeyReader & Pick<AllMethods, 'getChannelMessage'>;

/** Only an ordinary API request uses the text of the Responses input for submission hooks. */
export async function readChannelMessage(
  req: object,
  db: ChannelMessageReader,
): Promise<string | undefined> {
  const record = getBackgroundResponseWorkerRecord(req);
  if (!record) throw new Error('Channel response unavailable');
  const key = await readKey(req, db);
  if (!key) throw new Error('Response key unavailable');
  if (key.binding?.kind !== 'channel_run') return;
  const [channelId, runId, extra] = key.binding.id.split('/');
  if (!channelId || !runId || extra != null || record.requestKey !== `channel:${runId}`) {
    throw new Error('Invalid channel response binding');
  }
  const { tenantId, userId, agentId } = record;
  const message = await db.getChannelMessage({
    tenantId,
    userId,
    agentId,
    channelId,
    runId,
    keyId: key.id,
  });
  if (!message) throw new Error('Channel message unavailable');
  return channelMessageText(message);
}

/**
 * Whether an API run was asked for by the person it runs for. A key may serve other people than its
 * owner, so it does not say. The one the server makes for a single message of a channel stands for
 * the person who wrote it. Any caller can choose a name like the one of such a run, so the key
 * itself is read.
 */
export async function isRunOfPerson(req: object, db: RunKeyReader): Promise<boolean> {
  if (!hasChannelName(req)) return false;
  const key = await readKey(req, db);
  return key?.binding?.kind === 'channel_run';
}

/**
 * Whether a background run acts for the owner of its key, who answers its questions signed in to
 * the browser. A key that is limited in what it reaches does not: one of an integration, one
 * limited to its own chats, and one limited to what it was granted.
 */
export async function isRunOfOwner(
  req: object,
  db: RunKeyReader,
  config?: AppConfig,
): Promise<boolean> {
  if (isDelegatedKeyRun(req, config)) return false;
  const key = await readKey(req, db);
  return key != null && key.binding == null && key.ownChatsOnly !== true;
}
