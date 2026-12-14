const {
  cacheConfig,
  ioredisClient,
  createTitleService,
  registerShutdownTask,
} = require('@librechat/api');
const { logger } = require('@librechat/data-schemas');
const { CacheKeys } = require('librechat-data-provider');
const getLogStores = require('~/cache/getLogStores');
const db = require('~/models');

const markers = () => getLogStores(CacheKeys.TITLE_TASKS);

const titles = createTitleService({
  saveConvo: db.saveConvo,
  getConvoTitleState: db.getConvoTitleState,
  markers: {
    get: (key) => markers().get(key),
    set: (key, marker, ttl) => markers().set(key, marker, ttl),
    delete: (key) => markers().delete(key),
  },
  cache: { set: (key, title, ttl) => getLogStores(CacheKeys.GEN_TITLE).set(key, title, ttl) },
  logger,
});

registerShutdownTask('title streams prepare', () => titles.prepareForShutdown(), {
  phase: 'pre-drain',
  priority: 100,
});
registerShutdownTask('title streams', () => titles.destroy(), { priority: 90 });

module.exports = {
  titleTasks: titles.tasks,
  titleStreamHandler: titles.handler,
  configureTitleStream: () =>
    titles.configure({ enabled: cacheConfig.USE_REDIS, client: ioredisClient }),
};
