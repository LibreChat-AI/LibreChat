import express from 'express';
import request from 'supertest';
import { FileSources, APP_REVISION_HEADER } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { AppRevisionCodes } from './revision';
import { createAppRevision, stampSettingsRevision } from './revision';

const html = '<!doctype html><html lang="en-US"><head><meta charset="utf-8" /></head></html>';
const secret = 'test-secret';
const base: AppConfig = {
  config: {},
  revision: 'r1',
  imageOutputType: 'png',
  fileStrategy: FileSources.local,
};

const settingsOf = (env?: NodeJS.ProcessEnv) =>
  createAppRevision({ html, secret, env }).describe(base);

const pageCode = (codes: AppRevisionCodes) =>
  codes.tag(html).match(/<meta name="app-revision" content="([^"]+)">/)?.[1];

function serve(codes: AppRevisionCodes, user?: object, config: AppConfig = base) {
  const app = express();
  app.locals.appRevision = codes;
  app.use(['/health', '/api'], codes.mark);
  app.get('/health', (_req, res) => void res.send('OK'));
  app.get('/api/settings', (req, res) => {
    stampSettingsRevision({ user, config, app: req.app }, res);
    res.json({});
  });
  app.get('/other', (_req, res) => void res.send('OK'));
  return request(app);
}

describe('createAppRevision', () => {
  it('names the same app files in the page and on replies', async () => {
    const codes = createAppRevision({ html, secret });
    const { headers } = await serve(codes).get('/health');
    expect(headers[APP_REVISION_HEADER]).toMatch(/^[0-9a-f]{12}$/);
    expect(pageCode(codes)).toBe(headers[APP_REVISION_HEADER]);
  });

  it('gives every instance of a deployment the same code, and another build another one', () => {
    const code = pageCode(createAppRevision({ html, secret }));
    expect(pageCode(createAppRevision({ html, secret }))).toBe(code);
    expect(pageCode(createAppRevision({ html: `${html} `, secret }))).not.toBe(code);
    expect(pageCode(createAppRevision({ html, secret: 'another' }))).not.toBe(code);
  });

  it('leaves pages and replies alone when the notice is off or no secret is set', async () => {
    for (const options of [{ html, secret, enabled: false }, { html }]) {
      const codes = createAppRevision(options);
      expect(codes.tag(html)).toBe(html);
      const { headers } = await serve(codes, { id: 'u' }).get('/api/settings');
      expect(headers[APP_REVISION_HEADER]).toBeUndefined();
    }
  });

  it('marks only the API and the health check', async () => {
    const { headers } = await serve(createAppRevision({ html, secret })).get('/other');
    expect(headers[APP_REVISION_HEADER]).toBeUndefined();
  });
});

describe('stampSettingsRevision', () => {
  const read = async (
    user: object | undefined,
    config: AppConfig = base,
    startup: object = { helpAndFaqURL: 'a' },
  ): Promise<string | undefined> => {
    const codes = createAppRevision({ html, secret, startup });
    const { headers } = await serve(codes, user, config).get('/api/settings');
    return headers[APP_REVISION_HEADER];
  };

  it('adds the settings code for a signed-in person only', async () => {
    expect(await read({ id: 'u' })).toMatch(/^[0-9a-f]{12}\.[0-9a-f]{12}$/);
    expect(await read(undefined)).toMatch(/^[0-9a-f]{12}$/);
  });

  it('changes with the person’s settings and with the deployment’s environment', async () => {
    const code = await read({ id: 'u' });
    expect(await read({ id: 'another' })).toBe(code);
    expect(await read({ id: 'u' }, { ...base, revision: 'r2' })).not.toBe(code);
    expect(await read({ id: 'u' }, base, { helpAndFaqURL: 'b' })).not.toBe(code);
  });

  it('sends no code to somebody the notice is off for', async () => {
    const off = { ...base, interfaceConfig: { updateNotice: false } };
    expect(await read({ id: 'u' }, off)).toBeUndefined();
  });

  it('does nothing in an app that set no codes up', () => {
    const res = { setHeader: jest.fn(), removeHeader: jest.fn() };
    stampSettingsRevision({ user: { id: 'u' }, config: base, app: { locals: {} } }, res);
    expect(res.setHeader).not.toHaveBeenCalled();
    expect(res.removeHeader).not.toHaveBeenCalled();
  });

  it.each([
    'ENDPOINTS',
    'OPENAI_MODELS',
    'AZURE_OPENAI_MODELS',
    'ANTHROPIC_MODELS',
    'GOOGLE_MODELS',
    'BEDROCK_AWS_MODELS',
  ])('names other settings when %s changes', (key) => {
    const before = settingsOf({ [key]: 'one' });
    expect(before).toBe(settingsOf({ [key]: 'one' }));
    expect(before).not.toBe(settingsOf({ [key]: 'one,two' }));
    expect(before).not.toBe(settingsOf());
    expect(before).toMatch(/^[0-9a-f]{12}\.[0-9a-f]{12}$/);
  });

  it('is not changed by anything else in the environment', () => {
    expect(settingsOf({ OPENAI_API_KEY: 'one' })).toBe(settingsOf({ OPENAI_API_KEY: 'two' }));
  });
});
