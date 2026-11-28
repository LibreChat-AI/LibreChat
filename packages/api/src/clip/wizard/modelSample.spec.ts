import type { ServerRequest } from '~/types';
import { MODEL_RETRY_BASE_MS, MODEL_RETRY_MAX_MS, modelRetryDelayMs } from './modelSample';
import { createClipWizard } from './index';

const ENV = { REMOTION_SERVICE_URL: 'http://render:3000', REMOTION_SERVICE_TOKEN: 't'.repeat(40) };

const appConfig = (modelSamples: boolean) => ({
  config: {
    clipTools: {
      wizard: { enabled: true, access: 'everyone', images: { enabled: true, modelSamples } },
    },
  },
});

const request = (modelSamples = true): ServerRequest =>
  ({ user: { id: 'u1' }, config: appConfig(modelSamples), body: {} }) as unknown as ServerRequest;

const MODELS = [
  { id: 'img-a', label: 'A', source: 'openrouter', credits: 3 },
  { id: 'img-b', label: 'B', source: 'openrouter', credits: 4 },
  { id: 'hf-c', label: 'C', source: 'higgsfield', credits: 5 },
];

type Row = { mime?: string; base64?: string; failures: number; retryAt?: number };

function setup(sample: jest.Mock) {
  const rows = new Map<string, Row>();
  const modelSamples = {
    find: jest.fn(async (id: string) => rows.get(id) ?? null),
    save: jest.fn(async (s: { modelId: string; mime: string; base64: string }) => {
      rows.set(s.modelId, { mime: s.mime, base64: s.base64, failures: 0 });
    }),
    recordFailure: jest.fn(async (id: string, _code: string, retryAt: number) => {
      rows.set(id, { failures: (rows.get(id)?.failures ?? 0) + 1, retryAt });
    }),
  };
  const billing = { hold: jest.fn(), record: jest.fn() };
  const images = { models: () => MODELS, sample, generate: billing.hold };
  const wizard = createClipWizard({
    modelSamples,
    images: images as never,
    createMediaJob: jest.fn(),
    countPendingMediaJobs: jest.fn(async () => 0),
    findBalanceByUser: async () => ({ packId: null }),
    loadImage: jest.fn(async () => null),
    loadAudio: jest.fn(async () => null),
    env: ENV,
    stills: jest.fn(async () => ({ stills: [], warnings: [] })),
  } as never);
  return { wizard, rows, modelSamples, billing };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

describe('image model samples', () => {
  it('stores one sample per OpenRouter image model with a stubbed provider and charges nobody', async () => {
    const sample = jest.fn(async () => ({
      ok: true,
      buffer: Buffer.from('PNG'),
      type: 'image/png',
    }));
    const { wizard, rows, billing } = setup(sample);
    await wizard.config(request());
    await settle();
    expect(sample.mock.calls.map((call: unknown[]) => call[1])).toEqual(['img-a', 'img-b']);
    expect(rows.get('img-a')).toMatchObject({ mime: 'image/png', base64: 'UE5H', failures: 0 });
    expect(rows.has('hf-c')).toBe(false);
    expect(billing.hold).not.toHaveBeenCalled();
    const served = await wizard.styleSample({
      ...request(),
      body: { kind: 'image', id: 'img-b' },
    } as never);
    expect(served.body).toMatchObject({ kind: 'image', id: 'img-b', base64: 'UE5H' });
  });

  it('records a failure with a back-off, keeps the other models going, and retries later', async () => {
    let fails = true;
    const sample = jest.fn(async (_req: unknown, id: string) => {
      if (id === 'img-a' && fails) {
        throw new Error('401 bad token sk-secret');
      }
      return { ok: true, buffer: Buffer.from('PNG'), type: 'image/png' };
    });
    const { wizard, rows, modelSamples } = setup(sample);
    await wizard.config(request());
    await settle();
    expect(rows.get('img-a')).toMatchObject({ failures: 1 });
    expect(rows.get('img-a')?.base64).toBeUndefined();
    expect(rows.get('img-b')?.base64).toBe('UE5H');
    expect(modelSamples.recordFailure).toHaveBeenCalledWith(
      'img-a',
      'provider_failed',
      expect.any(Number),
    );
    expect(JSON.stringify(modelSamples.recordFailure.mock.calls)).not.toContain('sk-secret');
    const reply = await wizard.config(request());
    const body = reply.body as {
      imageModels: Array<{ id: string; hasSample?: boolean; samplePending?: boolean }>;
    };
    expect(
      body.imageModels.map((m) => [m.id, m.hasSample ?? false, m.samplePending ?? false]),
    ).toEqual([
      ['img-a', false, true],
      ['img-b', true, false],
    ]);
    /** The retry time has not come: the same instance, with the clock unchanged, does not retry. */
    fails = false;
    expect(sample).toHaveBeenCalledTimes(2);
  });

  it('retries a failed model once its retry time has passed', async () => {
    jest.useFakeTimers({ now: 1_000_000, doNotFake: ['setTimeout', 'setImmediate', 'nextTick'] });
    try {
      let fails = true;
      const sample = jest.fn(async () => {
        if (fails) {
          throw new Error('down');
        }
        return { ok: true, buffer: Buffer.from('PNG'), type: 'image/png' };
      });
      const { wizard, rows } = setup(sample);
      await wizard.config(request());
      await settle();
      expect(rows.get('img-a')?.failures).toBe(1);
      fails = false;
      jest.setSystemTime(1_000_000 + 11 * 60 * 1000);
      await wizard.config(request());
      await settle();
      expect(rows.get('img-a')).toMatchObject({ failures: 0, base64: 'UE5H' });
    } finally {
      jest.useRealTimers();
    }
  });

  it('makes nothing while the lever is off', async () => {
    const sample = jest.fn();
    const { wizard, rows } = setup(sample);
    const reply = await wizard.config(request(false));
    await settle();
    expect(sample).not.toHaveBeenCalled();
    expect(rows.size).toBe(0);
    const body = reply.body as { imageModels: Array<{ samplePending?: boolean }> };
    expect(body.imageModels.every((m) => m.samplePending === undefined)).toBe(true);
  });

  it('reports why images are missing: off, no models, or on', async () => {
    const sample = jest.fn();
    const { wizard } = setup(sample);
    const avail = async (wizardCfg: Record<string, unknown>) => {
      const req = {
        user: { id: 'u1' },
        body: {},
        config: {
          config: {
            clipTools: {
              wizard: { enabled: true, access: 'everyone', ...wizardCfg },
              voices: [
                { id: 'paid-voice', label: 'P', lang: 'fa', provider: 'openrouter', voice: 'v', model: 'm', format: 'mp3' },
              ],
            },
          },
        },
      } as unknown as ServerRequest;
      const reply = await wizard.config(req);
      return (reply.body as { availability: Record<string, unknown> }).availability;
    };
    expect(await avail({ images: { enabled: false } })).toMatchObject({ images: 'off' });
    expect(await avail({ images: { enabled: true, modelSamples: true } })).toMatchObject({
      images: 'on',
      modelSamples: true,
    });
    /** the fixture has no media.speech, so the configured paid voice is hidden */
    expect(await avail({ images: { enabled: true } })).toMatchObject({ paidVoicesHidden: true });
  });

  it('doubles the wait per failure up to a cap', () => {
    expect(modelRetryDelayMs(1)).toBe(MODEL_RETRY_BASE_MS);
    expect(modelRetryDelayMs(2)).toBe(MODEL_RETRY_BASE_MS * 2);
    expect(modelRetryDelayMs(30)).toBe(MODEL_RETRY_MAX_MS);
  });
});
