import type { ConversationMethods } from '@librechat/data-schemas';
import type { Cluster, Redis } from 'ioredis';
import type { TitleOwner, TitleSettlement, TitleSubscriber } from './stream';
import type { LegacyTitleCache, TitleMarkers, TitleTasks } from './task';
import { InMemoryEventTransport } from '~/stream/implementations/InMemoryEventTransport';
import { createIoRedisSubscriber, duplicateIoRedisClient } from '~/cache/redisUtils';
import { RedisEventTransport } from '~/stream/implementations/RedisEventTransport';
import { createTitleStreamHandler } from './route';
import { createTitleTasks } from './task';
import { TitleStream } from './stream';

type Logger = Parameters<typeof createTitleTasks>[0]['logger'];

export type TitleServiceDependencies = Pick<
  ConversationMethods,
  'saveConvo' | 'getConvoTitleState'
> & {
  markers: TitleMarkers;
  cache: LegacyTitleCache;
  logger: Logger;
};

export type TitleService = {
  tasks: TitleTasks;
  handler: ReturnType<typeof createTitleStreamHandler>;
  /** Moves delivery onto Redis so a browser on any replica hears every attempt. Idempotent;
   *  a disabled or absent Redis keeps the in-process transport. */
  configure: (redis: { enabled: boolean; client?: Redis | Cluster | null }) => void;
  /** Closes this process's title responses before HTTP drain; browsers reconnect elsewhere. */
  prepareForShutdown: () => void;
  destroy: () => void;
};

/** The title tasks, their SSE route and the transport they share, behind one lifecycle. */
export function createTitleService(deps: TitleServiceDependencies): TitleService {
  let stream = new TitleStream(new InMemoryEventTransport());
  let disconnect = (): void => undefined;
  let redis = false;

  /** Resolves the current transport per call, so `configure` can replace it at startup. */
  const delivery = {
    settle: (owner: TitleOwner, settlement: TitleSettlement) => stream.settle(owner, settlement),
    subscribe: (owner: TitleOwner, subscriber: TitleSubscriber) =>
      stream.subscribe(owner, subscriber),
  };

  const tasks = createTitleTasks({
    saveConvo: deps.saveConvo,
    getConvoTitleState: deps.getConvoTitleState,
    markers: deps.markers,
    cache: deps.cache,
    stream: delivery,
    logger: deps.logger,
  });
  const handler = createTitleStreamHandler({
    getConvoTitleState: deps.getConvoTitleState,
    markers: deps.markers,
    stream: delivery,
    logger: deps.logger,
  });

  const configure: TitleService['configure'] = ({ enabled, client }) => {
    if (redis || !enabled) {
      return;
    }
    if (client == null || typeof client.duplicate !== 'function') {
      throw new Error('Redis title streams require a dedicated subscriber connection.');
    }
    const subscriber = createIoRedisSubscriber(client, '[titles] subscriber');
    const publisher = duplicateIoRedisClient(client, { enableOfflineQueue: false });
    const previous = stream;
    stream = new TitleStream(new RedisEventTransport(publisher, subscriber));
    previous.destroy();
    redis = true;
    disconnect = () => {
      subscriber.disconnect();
      publisher.disconnect();
    };
  };

  return {
    tasks,
    handler,
    configure,
    prepareForShutdown: () => stream.prepareForShutdown(),
    destroy: () => {
      stream.destroy();
      disconnect();
    },
  };
}
