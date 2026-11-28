import type { TClipVoice } from 'librechat-data-provider';
import { resolveClipVoice } from './voices';

const entry = (extra: Partial<TClipVoice>): TClipVoice => ({
  id: 'v1',
  label: 'v',
  lang: 'fa',
  provider: 'openrouter',
  voice: 'Kore',
  model: 'google/gemini-3.8-flash-tts',
  ...extra,
});

describe('resolveClipVoice with Persian TTS options', () => {
  it('passes persona, style and text mode to the choice', () => {
    const result = resolveClipVoice(
      { voices: [entry({ personaId: 'friendly_host', stylePreset: 'warm', textMode: 'optimized' })] },
      'v1',
      'fa',
    );
    expect(result).toMatchObject({
      ok: true,
      choice: { personaId: 'friendly_host', stylePreset: 'warm', textMode: 'optimized' },
    });
  });

  it('refuses an unsupported combination with a message instead of changing it', () => {
    const bad = resolveClipVoice(
      { voices: [entry({ voice: 'liam', model: 'elevenlabs/eleven-v4-turbo', stylePreset: 'whisper' })] },
      'v1',
      'fa',
    );
    expect(bad).toMatchObject({ ok: false, error: expect.stringContaining('not enabled') });
    const wrongFamily = resolveClipVoice({ voices: [entry({ voice: 'george', stylePreset: 'warm' })] }, 'v1', 'fa');
    expect(wrongFamily.ok).toBe(false);
    const legacy = resolveClipVoice({ voices: [entry({ model: 'elevenlabs/eleven-v3', stylePreset: 'warm' })] }, 'v1', 'fa');
    expect(legacy.ok).toBe(false);
  });

  it('leaves a Gemini voice without options unchanged', () => {
    expect(resolveClipVoice({ voices: [entry({ format: 'pcm', voice: 'Zephyr' })] }, 'v1', 'fa')).toMatchObject({
      ok: true,
      choice: { voice: 'Zephyr', format: 'pcm' },
    });
  });
});
