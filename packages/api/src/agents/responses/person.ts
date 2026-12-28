import { isChannelKeyKind } from '@librechat/data-schemas';
import type { AllMethods } from '@librechat/data-schemas';
import { getBackgroundResponseWorkerRecord } from './worker';

export type RunKeyReader = Pick<AllMethods, 'getAgentApiKeyById'>;

/**
 * Whether a response answers a message of a channel, by the name the server gives such a run. Any
 * caller can choose a name like it, so this may only take something from a run.
 */
export function isChannelResponse(record: { requestKey?: string } | undefined): boolean {
  return record?.requestKey?.startsWith('channel:') === true;
}

export function hasChannelName(req: object): boolean {
  return isChannelResponse(getBackgroundResponseWorkerRecord(req));
}

const answers = new WeakMap<object, Promise<boolean>>();

async function read(req: object, db: RunKeyReader): Promise<boolean> {
  const record = getBackgroundResponseWorkerRecord(req);
  if (!record?.sourceKeyId || !hasChannelName(req)) return false;
  const key = await db.getAgentApiKeyById(record.sourceKeyId, record.userId);
  return isChannelKeyKind(key?.binding?.kind);
}

/**
 * Whether an API run was asked for by the person it runs for. A key may serve other people than its
 * owner, so it does not say. The one the server makes for a single message of a channel stands for
 * the person who wrote it. Any caller can choose a name like the one of such a run, so the key
 * itself is read, once for each request.
 */
export function isRunOfPerson(req: object, db: RunKeyReader): Promise<boolean> {
  let answer = answers.get(req);
  if (!answer) {
    answer = read(req, db);
    answers.set(req, answer);
  }
  return answer;
}
