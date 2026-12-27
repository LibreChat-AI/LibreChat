import { logger } from '@librechat/data-schemas';
import type { GoogleSTTConfig } from 'librechat-data-provider';
import { configuredRequestBudget } from '~/utils/timeouts';
import { createGoogleSTT } from './google';

jest.mock('@librechat/data-schemas', () => ({
  logger: { warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const config: GoogleSTTConfig = {
  model: 'gemini-transcribe-1',
};
const recording = {
  audioBuffer: Buffer.from([0, 1, 254, 255]),
  audioFile: { mimetype: 'audio/webm;codecs=opus' },
};

function setup(
  parts: unknown[] = [{ text: 'Hello' }],
  env: NodeJS.ProcessEnv = { GOOGLE_LOC: 'europe-west1' },
) {
  const post = jest.fn().mockResolvedValue({
    status: 200,
    data: { candidates: [{ finishReason: 'STOP', content: { parts } }] },
  });
  const getAccessToken = jest.fn().mockResolvedValue('test-token');
  const getProjectId = jest.fn().mockResolvedValue('voice-project');
  const transcribe = createGoogleSTT({
    http: { post },
    env,
    auth: { getAccessToken, getProjectId },
  });
  return { post, getAccessToken, getProjectId, transcribe };
}

describe('Google recorded speech', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('sends only audio with automatic language detection and the configured deadline', async () => {
    const { post, transcribe } = setup();
    const budget = configuredRequestBudget({ timeouts: { speechMs: 12000 } }, 'speechMs');
    await expect(transcribe(config, recording, undefined, budget)).resolves.toBe('Hello');

    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith(
      'https://aiplatform.eu.rep.googleapis.com/v1/projects/voice-project/locations/eu/publishers/google/models/gemini-transcribe-1:generateContent',
      {
        contents: [
          { role: 'user', parts: [{ inlineData: { mimeType: 'audio/webm', data: 'AAH+/w==' } }] },
        ],
        generationConfig: { audioTranscriptionConfig: { mode: 'VERBATIM' } },
      },
      expect.objectContaining({
        ...budget,
        maxRedirects: 0,
        headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
      }),
    );
  });

  it('uses the Vertex project override before credential discovery', async () => {
    const { post, getProjectId, transcribe } = setup(undefined, {
      GOOGLE_LOC: 'us-central1',
      VERTEX_PROJECT_ID: 'shared-project',
    });
    await transcribe(config, recording);
    expect(getProjectId).not.toHaveBeenCalled();
    expect(post.mock.calls[0][0]).toContain('/projects/shared-project/locations/us/');
  });

  it.each(['global', 'asia-east1', ''])(
    'rejects unsupported location %s before authentication',
    async (GOOGLE_LOC) => {
      const { post, getAccessToken, transcribe } = setup(undefined, { GOOGLE_LOC });
      await expect(transcribe(config, recording)).rejects.toThrow('GOOGLE_LOC');
      expect(getAccessToken).not.toHaveBeenCalled();
      expect(post).not.toHaveBeenCalled();
    },
  );

  it('keeps the language region and passes only opted-in formatting and vocabulary', async () => {
    const { post, transcribe } = setup();
    await transcribe(
      { ...config, location: 'us', mode: 'SMART', customVocabulary: ['LibreChat'] },
      { ...recording, language: ' pt-br ' },
    );
    const [url, body] = post.mock.calls[0];
    expect(url).toContain(
      'https://aiplatform.us.rep.googleapis.com/v1/projects/voice-project/locations/us/',
    );
    expect(body.generationConfig.audioTranscriptionConfig).toEqual({
      mode: 'SMART',
      customVocabulary: ['LibreChat'],
      languageCodes: ['pt-BR'],
    });
  });

  it.each(['', 'auto', 'invalid', 'en_US', 'en-US\nprivate'])(
    'omits unusable hints (case %#)',
    async (language) => {
      const { post, transcribe } = setup();
      await transcribe(config, { ...recording, language });
      expect(post.mock.calls[0][1].generationConfig.audioTranscriptionConfig).not.toHaveProperty(
        'languageCodes',
      );
    },
  );

  it.each([
    ['audio/mp4', 'audio/m4a'],
    ['audio/x-wav', 'audio/wav'],
    ['audio/x-flac', 'audio/flac'],
    ['application/ogg', 'audio/ogg'],
  ])('normalizes %s without changing audio bytes', async (mimetype, mimeType) => {
    const { post, transcribe } = setup();
    await transcribe(config, { ...recording, audioFile: { mimetype } });
    expect(post.mock.calls[0][1].contents[0].parts[0].inlineData).toEqual({
      mimeType,
      data: 'AAH+/w==',
    });
  });

  it('preserves text boundaries, skips thoughts and never duplicates segment text', async () => {
    const { transcribe } = setup([
      { thought: true, text: 'ignore' },
      { text: ' Hallo', audioTranscription: { text: 'Hallo' } },
      { text: ', Welt!' },
      { audioTranscription: { text: 'Guten Morgen.' } },
    ]);
    await expect(transcribe(config, recording)).resolves.toBe('Hallo, Welt! Guten Morgen.');
  });

  it('returns an empty string for a completed silent recording', async () => {
    await expect(setup([{ text: '' }]).transcribe(config, recording)).resolves.toBe('');
  });

  it.each([
    {},
    { promptFeedback: { blockReason: 'SAFETY' } },
    { candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: 'partial' }] } }] },
    { candidates: [{ finishReason: 'SAFETY', content: { parts: [{ text: 'blocked' }] } }] },
    { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 42 }] } }] },
  ])('rejects blocked, truncated or malformed responses (case %#)', async (data) => {
    const { post, transcribe } = setup();
    post.mockResolvedValueOnce({ status: 200, data });
    await expect(transcribe(config, recording)).rejects.toThrow('Google STT request failed');
  });

  it('stops before fetching a token if project discovery fails', async () => {
    const { getProjectId, getAccessToken, post, transcribe } = setup();
    getProjectId.mockRejectedValueOnce(new Error('private credential details'));
    await expect(transcribe(config, recording)).rejects.toThrow('Google STT request failed');
    expect(getAccessToken).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it('stops waiting for credentials at the speech deadline without sending audio later', async () => {
    const { getAccessToken, post, transcribe } = setup();
    const controller = new AbortController();
    const budget = configuredRequestBudget(undefined, 'speechMs', controller.signal);
    const refresh = Promise.withResolvers<string>();
    getAccessToken.mockReturnValueOnce(refresh.promise);
    const result = transcribe(config, recording, undefined, budget);
    controller.abort();
    await expect(result).rejects.toThrow('Google STT request failed');
    refresh.resolve('late-token');
    await refresh.promise;
    expect(post).not.toHaveBeenCalled();
  });

  it('does not send audio without credentials', async () => {
    const { getAccessToken, post, transcribe } = setup();
    getAccessToken.mockResolvedValueOnce(null);
    await expect(transcribe(config, recording)).rejects.toThrow('Google STT request failed');
    expect(post).not.toHaveBeenCalled();
  });

  it('keeps credentials, audio and raw provider details out of errors and logs', async () => {
    const { post, transcribe } = setup();
    post.mockRejectedValueOnce(
      Object.assign(new Error('private details'), {
        config: { headers: { Authorization: 'Bearer test-token' }, data: 'AAH+/w==' },
        response: { status: 403, data: 'private transcript' },
      }),
    );
    await expect(transcribe(config, recording)).rejects.toEqual(
      new Error('Google STT request failed'),
    );
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith('[STT] Google transcription failed', {
      type: 'Error',
      status: 403,
    });
  });
});
