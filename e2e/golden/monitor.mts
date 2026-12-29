import { Redis } from 'ioredis';
import { REDIS_URI } from './server.mts';

/** What ioredis says of a reply that answers no command of its own. */
const EARLY = 'Command queue state error';

/**
 * A connection that is sent every command Redis gets. With `monitor()` of ioredis a busy Redis
 * fails it: the first commands can come in one packet with the answer to `MONITOR`, and ioredis
 * takes them for replies to nothing. It then leaves the connection open, which keeps a test file
 * from ending.
 */
export async function watch(uri = REDIS_URI): Promise<Redis> {
  const redis = new Redis(uri, { monitor: true, lazyConnect: true });
  try {
    await new Promise<void>((resolve, reject) => {
      redis.once('monitoring', resolve);
      redis.on('error', (error) => {
        if (!error.message.startsWith(EARLY)) reject(error);
      });
      redis.connect().catch(reject);
    });
    return redis;
  } catch (error) {
    redis.disconnect();
    throw error;
  }
}
