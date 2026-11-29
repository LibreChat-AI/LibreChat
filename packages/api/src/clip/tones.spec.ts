import { CLIP_TONE_IDS, DEFAULT_CLIP_TONES, clipToolsSchema } from 'librechat-data-provider';
import { resolveTtsSelection } from './tts/registry';
import { ElevenLabsTtsAdapter, GeminiTtsAdapter } from './tts/adapters';
import { narrationSec, TONE_SPEED, toneSpeedFactor } from './wizard/duration';
import { findClipTone, toneChoice, toneSpeeds } from './tones';
import { resolveClipVoice } from './voices';
import { wizardConfigBody } from './wizard/config';

const config = clipToolsSchema.parse({
  voices: [
    {
      id: 'gemini-kore',
      label: 'Kore',
      lang: 'fa',
      provider: 'openrouter',
      voice: 'Kore',
      model: 'google/gemini-3.8-flash-tts',
      format: 'wav',
    },
    {
      id: 'eleven-sarah',
      label: 'Sarah',
      lang: 'fa',
      provider: 'openrouter',
      voice: 'sarah',
      model: 'elevenlabs/eleven-v4',
      format: 'mp3',
    },
    { id: 'dilara', label: 'Dilara', lang: 'fa', provider: 'edge', voice: 'fa-IR-DilaraNeural' },
  ],
});

describe('clip narration tones', () => {
  it('ships all eleven tones with a Persian instruction and a speed', () => {
    expect(DEFAULT_CLIP_TONES.map((tone) => tone.id)).toEqual([...CLIP_TONE_IDS]);
    expect(CLIP_TONE_IDS).toHaveLength(11);
    expect(config.tones).toHaveLength(11);
    for (const tone of DEFAULT_CLIP_TONES) {
      expect(tone.instruction).toMatch(/[\u0600-\u06FF]/);
      expect(tone.label).toMatch(/[\u0600-\u06FF]/);
      expect(tone.speed).toBeGreaterThan(0.5);
      expect(tone.speed).toBeLessThan(1.5);
    }
  });

  it('keeps the duration helper table equal to the configured speeds', () => {
    expect(TONE_SPEED).toEqual(toneSpeeds(config));
  });

  it('refuses a malformed tag and an unsafe id', () => {
    const tone = { id: 'x1', label: 'x', instruction: 'y' };
    expect(() => clipToolsSchema.parse({ tones: [{ ...tone, elevenTag: 'calm' }] })).toThrow();
    expect(() => clipToolsSchema.parse({ tones: [{ ...tone, id: 'Bad Id' }] })).toThrow();
    expect(
      clipToolsSchema.parse({ tones: [{ ...tone, elevenTag: '[calm]' }] }).tones[0].speed,
    ).toBe(1);
  });

  describe.each(DEFAULT_CLIP_TONES.map((tone) => [tone.id, tone] as const))('%s', (id, tone) => {
    it('adds its instruction to a Gemini request and no tag', () => {
      const selection = resolveTtsSelection({
        modelId: 'google/gemini-3.8-flash-tts',
        voiceId: 'Kore',
      });
      const body = GeminiTtsAdapter.build(
        {
          modelId: selection.model.id,
          text: 'سلام',
          ...toneRequest(id),
        },
        selection,
      );
      expect(body.instructions).toContain(tone.instruction);
      expect(body.input).toBe('سلام');
    });

    it('adds its tag to an ElevenLabs v4 string when it has one', () => {
      const selection = resolveTtsSelection({ modelId: 'elevenlabs/eleven-v4', voiceId: 'sarah' });
      const body = ElevenLabsTtsAdapter.build(
        { modelId: selection.model.id, text: 'سلام', ...toneRequest(id) },
        selection,
      );
      expect(body.input).toBe(tone.elevenTag ? `${tone.elevenTag} سلام` : 'سلام');
      expect(body).not.toHaveProperty('instructions');
    });

    it('reads at its own speed in the length estimate', () => {
      const text = Array.from({ length: 22 }, () => 'کلمه').join(' ');
      expect(toneSpeedFactor(id)).toBe(tone.speed);
      expect(narrationSec(text, { tone: id })).toBeCloseTo(10 / tone.speed, 5);
    });
  });

  it('puts a tag after the style tag when both exist', () => {
    const selection = resolveTtsSelection({
      modelId: 'elevenlabs/eleven-v4',
      voiceId: 'sarah',
      stylePreset: 'dramatic',
    });
    const body = ElevenLabsTtsAdapter.build(
      { modelId: selection.model.id, text: 'سلام', toneTag: '[calm]' },
      selection,
    );
    expect(body.input).toBe('[dramatic] [calm] سلام');
  });

  it('uses the deployment speeds over the built-in table', () => {
    const slow = toneSpeeds({ tones: [{ ...DEFAULT_CLIP_TONES[0], speed: 0.5 }] });
    expect(narrationSec('یک دو', { tone: 'documentary', speeds: slow })).toBeCloseTo(
      2 / 2.2 / 0.5,
      5,
    );
  });

  describe('resolveClipVoice', () => {
    it('gives a paid voice the tone instruction and tag', () => {
      const resolved = resolveClipVoice(config, 'eleven-sarah', 'fa', 'calm');
      expect(resolved).toMatchObject({
        ok: true,
        choice: { toneId: 'calm', toneTag: '[calm]', toneInstruction: expect.any(String) },
      });
    });

    it('leaves a free Edge voice and a request without a tone unchanged', () => {
      expect(resolveClipVoice(config, 'dilara', 'fa', 'calm')).toEqual(
        resolveClipVoice(config, 'dilara', 'fa'),
      );
      const plain = resolveClipVoice(config, 'gemini-kore', 'fa');
      expect(plain).toMatchObject({ ok: true });
      expect(JSON.stringify(plain)).not.toContain('tone');
    });

    it('names the valid tones when the id is unknown', () => {
      const resolved = resolveClipVoice(config, 'gemini-kore', 'fa', 'nope');
      expect(resolved.ok).toBe(false);
      expect(JSON.stringify(resolved)).toContain('documentary');
    });
  });

  it('finds a tone by id', () => {
    expect(findClipTone(config, 'luxury')?.id).toBe('luxury');
    expect(findClipTone(config, undefined)).toBeUndefined();
  });

  it('shows the user the tones with only the voices they may use, and the project rules', () => {
    const custom = clipToolsSchema.parse({
      voices: config.voices,
      tones: [{ ...DEFAULT_CLIP_TONES[0], voices: ['eleven-sarah', 'gemini-kore', 'gone'] }],
      wizard: { projects: { maxPerUser: 5, retentionDays: 7 } },
    });
    const shown = wizardConfigBody(
      custom,
      {},
      { models: [], imageModels: [], speech: false, higgsfield: false },
    );
    expect(shown.tones).toEqual([{ id: 'documentary', label: 'مستند', voices: [], speed: 0.95 }]);
    expect(shown.projects).toEqual({ maxPerUser: 5, retentionDays: 7 });
    const withSpeech = wizardConfigBody(
      custom,
      {},
      { models: [], imageModels: [], speech: true, higgsfield: false },
    );
    expect(withSpeech.tones?.[0].voices).toEqual(['eleven-sarah', 'gemini-kore']);
    expect(JSON.stringify(shown.tones)).not.toContain('instruction');
  });

  it('defaults the wizard project rules to 20 projects kept 30 days', () => {
    expect(config.wizard.projects).toEqual({ maxPerUser: 20, retentionDays: 30 });
  });
});

function toneRequest(id: string): { toneInstruction: string; toneTag?: string } {
  const tone = findClipTone(config, id);
  if (!tone) {
    throw new Error(`no tone ${id}`);
  }
  const { toneId: _id, ...rest } = toneChoice(tone);
  return rest;
}
