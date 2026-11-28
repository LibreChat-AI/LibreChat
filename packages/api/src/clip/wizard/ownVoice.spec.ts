import type { MediaJobCreateData, MediaJobRecord } from '@librechat/data-schemas';
import type { SpeechProviderClient } from '~/speech/types';
import type { MediaBilling } from '~/media/billing';
import type { ServerRequest } from '~/types';
import { allocateSceneSeconds, sceneSecondsFromMarkers } from './ownVoice';
import { createClipNarrationService } from '../narration';
import { mp3, opus, wav } from '../audio.fixture';
import { createClipWizard } from './index';

const ENV = {
  REMOTION_SERVICE_URL: 'http://remotion:3200',
  REMOTION_SERVICE_TOKEN: 't'.repeat(40),
};

const VOICES = [
  { id: 'eleven-sarah', label: 'S', lang: 'fa', provider: 'openrouter', voice: 'sarah', model: 'e/v3', format: 'mp3', estimateUsdPerKChar: 0.08 },
  { id: 'edge', label: 'E', lang: 'fa', provider: 'edge', voice: 'fa-IR-DilaraNeural' },
];

const storyboard = {
  title: 'Energy',
  scenes: [
    { type: 'hook', duration_sec: 3, headline: 'H', narration: 'a'.repeat(30) },
    { type: 'stat', duration_sec: 3, value: 30, label: 'x', narration: 'b'.repeat(10) },
  ],
};

const appConfig = (ownVoice: Record<string, unknown> = { enabled: true }) => ({
  clipTools: { wizard: { enabled: true, access: 'everyone', ownVoice }, voices: VOICES },
  mediaGeneration: {
    enabled: true,
    paidOnly: true,
    endpoint: 'OpenRouter',
    speech: { model: 'd/tts', voice: 'Kore', format: 'mp3', estimateUsd: 0.1, maxChars: 500 },
  },
  balance: { enabled: true },
  endpoints: {
    custom: [
      { name: 'OpenRouter', apiKey: 'sk-test', baseURL: 'https://openrouter.ai/api/v1', models: { default: ['x'] }, priceMultiplier: 1 },
    ],
  },
});

const request = (body: unknown, ownVoice?: Record<string, unknown>, id = 'u1') =>
  ({ user: { id }, config: appConfig(ownVoice), body }) as unknown as ServerRequest;

const code = (reply: { body: unknown }) => (reply.body as { error?: { code: string } }).error?.code;
const b64 = (buffer: Buffer) => buffer.toString('base64');

function setup(files: Record<string, { owner: string; buffer: Buffer; type: string }> = {}) {
  const billing: MediaBilling = {
    hold: jest.fn(async () => ({ release: jest.fn(async () => undefined) })),
    record: jest.fn(async () => undefined),
    refund: jest.fn(async () => true),
  };
  const speechClient: SpeechProviderClient = {
    transcribe: jest.fn(),
    synthesize: jest.fn(async () => ({ audio: Buffer.alloc(480), generationId: undefined })),
    getGenerationCost: jest.fn(),
  };
  const narration = createClipNarrationService({
    billing,
    findBalanceByUser: async () => ({ packId: 'starter' }),
    speechClient,
  });
  const createMediaJob = jest.fn(
    async (data: MediaJobCreateData) =>
      ({ ...data, id: 'job-1', status: 'pending', nextPollAt: new Date() }) as unknown as MediaJobRecord,
  );
  const saveUpload = jest.fn(async () => ({ file_id: 'file-1' }));
  /** Owner-scoped like the host's loader: only the signed-in user's own files */
  const loadAudio = jest.fn(async (req: ServerRequest, id: string) => {
    const file = files[id];
    return file && file.owner === req.user?.id ? { buffer: file.buffer, type: file.type } : null;
  });
  const wizard = createClipWizard({
    createMediaJob,
    countPendingMediaJobs: jest.fn(async () => 0),
    findBalanceByUser: async () => ({ packId: 'starter' }),
    loadImage: jest.fn(async () => null),
    loadAudio,
    narration,
    saveUpload,
    env: ENV,
  });
  return { wizard, billing, speechClient, createMediaJob, saveUpload };
}

describe('allocateSceneSeconds', () => {
  it('splits by narration characters and sums exactly to the audio length', () => {
    const out = allocateSceneSeconds(['a'.repeat(30), 'b'.repeat(10)], 20)!;
    expect(out).toEqual([15, 5]);
    const odd = allocateSceneSeconds(['abc', 'abcd', 'abcde'], 10)!;
    expect(Math.round(odd.reduce((a, b) => a + b, 0) * 10)).toBe(100);
  });

  it('keeps every scene within 1 to 30 seconds and refuses audio that cannot fit', () => {
    const out = allocateSceneSeconds(['a'.repeat(1000), 'b', undefined], 12)!;
    expect(out.every((sec) => sec >= 1 && sec <= 30)).toBe(true);
    expect(out.reduce((a, b) => a + b, 0)).toBeCloseTo(12, 5);
    expect(allocateSceneSeconds(['a', 'b', 'c'], 2)).toBeNull();
    expect(allocateSceneSeconds(['a', 'b'], 61)).toBeNull();
  });
});

describe('own voice upload', () => {
  it('is off by default', async () => {
    const { wizard } = setup();
    const reply = await wizard.voiceUpload(request({ base64: b64(wav(2)) }, {}));
    expect(code(reply)).toBe('unavailable');
  });

  it('saves a checked file as the user\'s own and reports the length read from it', async () => {
    const { wizard, saveUpload } = setup();
    const reply = await wizard.voiceUpload(request({ base64: b64(wav(3)) }));
    expect(reply).toEqual({ status: 200, body: { fileId: 'file-1', mime: 'audio/wav', durationSec: 3 } });
    expect(saveUpload).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ type: 'audio/wav' }));
  });

  it('refuses an unsupported type by its bytes with a safe code', async () => {
    const { wizard, saveUpload } = setup();
    const fake = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(200)]);
    const reply = await wizard.voiceUpload(request({ base64: b64(fake), filename: 'a.mp3' }));
    expect(reply.status).toBe(422);
    expect(code(reply)).toBe('invalid_audio');
    expect(JSON.stringify(reply.body)).not.toContain('MZ');
    expect(saveUpload).not.toHaveBeenCalled();
  });

  it('refuses a file over the size lever and audio over the length lever', async () => {
    const { wizard, saveUpload } = setup();
    const big = wav(1);
    const padded = Buffer.concat([big, Buffer.alloc(1024 * 1024 + 1)]);
    expect(code(await wizard.voiceUpload(request({ base64: b64(padded) }, { enabled: true, maxUploadMb: 1 })))).toBe('invalid_audio');
    expect(code(await wizard.voiceUpload(request({ base64: b64(wav(8)) }, { enabled: true, maxSeconds: 5 })))).toBe('invalid_audio');
    expect(saveUpload).not.toHaveBeenCalled();
  });

  it('refuses a body that is not base64', async () => {
    const { wizard } = setup();
    expect(code(await wizard.voiceUpload(request({ base64: '!!!not base64!!!!!!' })))).toBe('invalid_request');
  });
});

describe('render with own voice', () => {
  const body = (fileId = 'file-own-1') => ({ storyboard, settings: { ownVoice: { fileId }, voiceId: 'eleven-sarah' } });
  const files = { 'file-own-1': { owner: 'u1', buffer: wav(20), type: 'audio/wav' } };

  it('sets scene lengths that sum to the probed audio and makes no speech call or charge', async () => {
    const { wizard, createMediaJob, speechClient, billing } = setup(files);
    const reply = await wizard.render(request(body()));
    expect(reply).toEqual({ status: 200, body: { jobId: 'job-1' } });
    const payload = createMediaJob.mock.calls[0][0].payload as {
      request: {
        audio: { mode: string; fileId?: string; narration?: unknown };
        storyboard: { scenes: Array<{ durationSec: number }> };
        durationSec: number;
      };
    };
    expect(payload.request.audio).toEqual({ mode: 'upload', fileId: 'file-own-1' });
    const secs = payload.request.storyboard.scenes.map((scene) => scene.durationSec);
    expect(secs).toEqual([15, 5]);
    expect(payload.request.durationSec).toBe(20);
    expect(speechClient.synthesize).not.toHaveBeenCalled();
    expect(billing.hold).not.toHaveBeenCalled();
    expect(billing.record).not.toHaveBeenCalled();
  });

  it('cannot use another user\'s file, a missing file, or a file over the clip limit', async () => {
    const { wizard, createMediaJob } = setup({
      ...files,
      'file-theirs': { owner: 'u2', buffer: wav(20), type: 'audio/wav' },
      'file-long': { owner: 'u1', buffer: wav(95), type: 'audio/wav' },
    });
    expect(code(await wizard.render(request(body('file-theirs'))))).toBe('invalid_audio');
    expect(code(await wizard.render(request(body('file-nope'))))).toBe('invalid_audio');
    expect(code(await wizard.render(request(body('file-long'), { enabled: true, maxSeconds: 600, maxUploadMb: 2 })))).toBe('invalid_audio');
    expect(createMediaJob).not.toHaveBeenCalled();
  });

  it('refuses when the feature is off even for a file the user owns', async () => {
    const { wizard } = setup(files);
    expect(code(await wizard.render(request(body(), { enabled: false })))).toBe('invalid_audio');
  });

  it('estimates no narration credit with an own voice', async () => {
    const { wizard } = setup(files);
    const reply = await wizard.estimate(request({ storyboard, settings: { ownVoice: { fileId: 'file-own-1' }, voiceId: 'eleven-sarah' } }));
    expect((reply.body as { items: { narrationCredits: number } }).items.narrationCredits).toBe(0);
  });

  it('other formats the probe reads are accepted', async () => {
    const other = { 'file-mp3': { owner: 'u1', buffer: mp3(800), type: 'audio/mpeg' }, 'file-opus': { owner: 'u1', buffer: opus(12), type: 'audio/ogg' } };
    const { wizard } = setup(other);
    expect((await wizard.render(request(body('file-mp3')))).status).toBe(200);
    expect((await wizard.render(request(body('file-opus')))).status).toBe(200);
  });
});

describe('scene markers', () => {
  const files = { 'file-own-1': { owner: 'u1', buffer: wav(20), type: 'audio/wav' } };
  const withMarkers = (markers: number[]) => ({
    storyboard,
    settings: { ownVoice: { fileId: 'file-own-1', markers } },
  });
  const secsOf = (createMediaJob: jest.Mock) =>
    (
      createMediaJob.mock.calls[0][0].payload as {
        request: { storyboard: { scenes: Array<{ durationSec: number }> } };
      }
    ).request.storyboard.scenes.map((scene) => scene.durationSec);

  it('sets scene lengths from the marks, not from the text share', async () => {
    const { wizard, createMediaJob } = setup(files);
    expect((await wizard.render(request(withMarkers([12.34])))).status).toBe(200);
    expect(secsOf(createMediaJob as unknown as jest.Mock)).toEqual([12.3, 7.7]);
  });

  it('refuses a wrong count, scenes under 1 s or over 30 s, and marks outside the audio', async () => {
    const { wizard, createMediaJob } = setup(files);
    for (const markers of [[], [5, 10], [0.5], [19.5], [25], [-1]]) {
      const reply = await wizard.render(request(withMarkers(markers)));
      if (markers.length === 0) {
        expect(reply.status).toBe(200);
        continue;
      }
      expect(reply.status).toBeGreaterThanOrEqual(400);
    }
    expect(createMediaJob).toHaveBeenCalledTimes(1);
  });

  it('sceneSecondsFromMarkers checks count and bounds', () => {
    expect(sceneSecondsFromMarkers([5, 12], 3, 20)).toEqual([5, 7, 8]);
    expect(sceneSecondsFromMarkers([12, 5], 3, 20)).toBeNull();
    expect(sceneSecondsFromMarkers([40], 2, 90)).toBeNull();
    expect(sceneSecondsFromMarkers([Number.NaN], 2, 20)).toBeNull();
  });

  it('the speech-to-text flag does not change timing while it is unbuilt', async () => {
    const { wizard, createMediaJob } = setup(files);
    const reply = await wizard.render(
      request({ storyboard, settings: { ownVoice: { fileId: 'file-own-1' } } }, { enabled: true, sttAlign: true }),
    );
    expect(reply.status).toBe(200);
    expect(secsOf(createMediaJob as unknown as jest.Mock)).toEqual([15, 5]);
  });
});
