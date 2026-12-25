const express = require('express');
const request = require('supertest');

jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  limiterCache: jest.fn(() => undefined),
}));
jest.mock('~/cache/getLogStores', () => {
  const { Keyv } = require('keyv');
  const stores = new Map();
  return (namespace) => {
    if (!stores.has(namespace)) {
      stores.set(namespace, new Keyv({ ttl: 0 }));
    }
    return stores.get(namespace);
  };
});
jest.mock('~/models', () => ({ deleteAllUserSessions: jest.fn() }));

const { limiterCache } = require('@librechat/api');
const getLogStores = require('~/cache/getLogStores');
const { deleteAllUserSessions } = require('~/models');
const original = process.env;
process.env = { ...original, BAN_VIOLATIONS: 'true', BAN_INTERVAL: '9', USE_REDIS: 'false' };

const families = [
  ['fork', 'FORK', 'file_upload_limit', 'requests', require('./forkLimiters').createForkLimiters],
  [
    'import',
    'IMPORT',
    'file_upload_limit',
    'conversation import requests',
    require('./importLimiters').createImportLimiters,
  ],
  ['stt', 'STT', 'stt_limit', 'STT requests', require('./sttLimiters')],
  ['tts', 'TTS', 'tts_limit', 'TTS requests', require('./ttsLimiters')],
  [
    'share',
    'SHARE',
    'share_limit',
    'shared link requests',
    require('./shareLimiters').createShareLimiters,
  ],
  [
    'fileUpload',
    'FILE_UPLOAD',
    'file_upload_limit',
    'file upload requests',
    require('./uploadLimiters').createFileLimiters,
  ],
];

beforeEach(async () => {
  process.env = { ...original, USE_REDIS: 'false' };
  for (const namespace of [
    'general',
    'ban',
    'file_upload_limit',
    'stt_limit',
    'tts_limit',
    'share_limit',
    'tool_call_limit',
  ]) {
    await getLogStores(namespace).clear();
  }
});
afterEach(() => {
  process.env = original;
  jest.clearAllMocks();
});

function appFor(limiter) {
  const app = express();
  app.use((req, _res, next) => {
    req.user = { id: 'test' };
    next();
  });
  app.get('/', limiter, (_req, res) => res.sendStatus(204));
  return app;
}

describe.each(families)('%s admission', (name, prefix, type, description, create) => {
  it.each(['ip', 'user'])('reads the configured %s budget at construction', async (scope) => {
    process.env[prefix + '_' + scope.toUpperCase() + '_MAX'] = '2';
    process.env[prefix + '_' + scope.toUpperCase() + '_WINDOW'] = '3';
    process.env[prefix + '_VIOLATION_SCORE'] = '9';
    const limiters = create();
    const app = appFor(limiters[name + (scope === 'ip' ? 'Ip' : 'User') + 'Limiter']);
    expect(limiterCache).toHaveBeenCalledWith(prefix.toLowerCase() + '_' + scope + '_limiter');
    await request(app).get('/').expect(204);
    await request(app).get('/').expect(204);
    const rejection = await request(app)
      .get('/')
      .expect(429, { message: 'Too many ' + description + '. Try again later' });
    expect(await getLogStores(type).get('test')).toBe(9);
    expect(await getLogStores('general').get('test')).toEqual([
      expect.objectContaining({
        type,
        max: 2,
        limiter: scope,
        windowInMinutes: 3,
        prev_count: 0,
        violation_count: 9,
      }),
    ]);
    expect(rejection.headers['set-cookie']).toEqual(
      expect.arrayContaining([expect.stringMatching(/^refreshToken=;/)]),
    );
    expect(deleteAllUserSessions).toHaveBeenCalledWith({ userId: 'test' });
  });
});

it('logs the upload violation before invoking the route-specific rejection', async () => {
  process.env.FILE_UPLOAD_USER_MAX = '1';
  const onLimit = async (_req, res) => {
    expect(await getLogStores('file_upload_limit').get('test')).toBe(1);
    res.sendStatus(413);
  };
  const { fileUploadUserLimiter } = require('./uploadLimiters').createFileLimiters({ onLimit });
  const app = appFor(fileUploadUserLimiter);
  await request(app).get('/').expect(204);
  await request(app).get('/').expect(413);
});

it('meters file usage separately and reads the upload violation score on rejection', async () => {
  process.env.FILE_USAGE_USER_MAX = '1';
  const app = appFor(require('./uploadLimiters').createFileUsageLimiter());
  process.env.FILE_UPLOAD_VIOLATION_SCORE = '7';
  await request(app).get('/').expect(204);
  await request(app)
    .get('/')
    .expect(429, { message: 'Too many file usage requests. Try again later' });
  expect(limiterCache).toHaveBeenCalledWith('file_usage_user_limiter');
  expect(await getLogStores('file_upload_limit').get('test')).toBe(7);
});

it.each([
  ['tool_call_limiter', () => require('./toolCallLimiter'), 1, 'tool call'],
  [
    'prompt_usage_limiter',
    () => require('./promptUsageLimiter').promptUsageLimiter,
    30,
    'prompt usage',
  ],
])('meters %s independently for each user', async (namespace, create, max, description) => {
  const app = express();
  app.use((req, _res, next) => {
    req.user = { id: req.get('x-test-user') };
    next();
  });
  app.get('/', create(), (_req, res) => res.sendStatus(204));
  expect(limiterCache).toHaveBeenCalledWith(namespace);
  for (let i = 0; i < max; i++) {
    await request(app).get('/').set('x-test-user', 'first').expect(204);
  }
  await request(app)
    .get('/')
    .set('x-test-user', 'first')
    .expect(429, {
      message: 'Too many ' + description + ' requests. Try again later',
    });
  await request(app).get('/').set('x-test-user', 'second').expect(204);
});
