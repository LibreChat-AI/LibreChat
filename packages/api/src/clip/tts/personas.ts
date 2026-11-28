import type { StylePreset } from './styles';

export const PERSONA_IDS = [
  'support_agent',
  'documentary_narrator',
  'friendly_host',
  'storyteller',
] as const;
export type PersonaId = (typeof PERSONA_IDS)[number];

export interface TtsPersona {
  id: PersonaId;
  /** Persian UI name */
  label: string;
  /** Gemini only: how this role reads, added after the style instruction */
  geminiInstructions: string;
  /** Preset used when the voice entry sets none */
  defaultStyle: StylePreset;
  /**
   * Editable starting points per model, to be confirmed by listening to Persian output. These are
   * not benchmark results and not native Persian voices.
   */
  defaultVoiceByModel: Readonly<Record<string, string>>;
}

export const PERSONAS: Readonly<Record<PersonaId, TtsPersona>> = {
  support_agent: {
    id: 'support_agent',
    label: 'کارشناس پشتیبانی',
    geminiInstructions: 'گرم و حرفه‌ای بخوان؛ اعداد و گزینه‌های منو را شمرده بگو و بین مراحل مکث کوتاه داشته باش.',
    defaultStyle: 'warm',
    defaultVoiceByModel: {
      'google/gemini-3.8-flash-tts': 'Kore',
      'google/gemini-3.8-flash-lite-tts': 'Kore',
      'elevenlabs/eleven-v4': 'sarah',
      'elevenlabs/eleven-v4-turbo': 'sarah',
    },
  },
  documentary_narrator: {
    id: 'documentary_narrator',
    label: 'راوی مستند',
    geminiInstructions: 'آرام و مطمئن بخوان؛ روی اسم‌ها تأکید ملایم داشته باش، بدون اغراق.',
    defaultStyle: 'neutral',
    defaultVoiceByModel: {
      'google/gemini-3.8-flash-tts': 'Charon',
      'google/gemini-3.8-flash-lite-tts': 'Charon',
      'elevenlabs/eleven-v4': 'george',
      'elevenlabs/eleven-v4-turbo': 'george',
    },
  },
  friendly_host: {
    id: 'friendly_host',
    label: 'مجری گفت‌وگو',
    geminiInstructions: 'فارسی محاوره‌ای ملایم؛ صمیمی و پرانرژی بخوان، بدون تندخوانی.',
    defaultStyle: 'warm',
    defaultVoiceByModel: {
      'google/gemini-3.8-flash-tts': 'Puck',
      'google/gemini-3.8-flash-lite-tts': 'Puck',
      'elevenlabs/eleven-v4': 'jessica',
      'elevenlabs/eleven-v4-turbo': 'liam',
    },
  },
  storyteller: {
    id: 'storyteller',
    label: 'قصه‌گو',
    geminiInstructions: 'مکث طبیعی داشته باش و شدت صدا را متناسب با جمله تغییر بده؛ نه اجرای نمایشی در تمام متن.',
    defaultStyle: 'neutral',
    defaultVoiceByModel: {
      'google/gemini-3.8-flash-tts': 'Aoede',
      'google/gemini-3.8-flash-lite-tts': 'Aoede',
      'elevenlabs/eleven-v4': 'alice',
      'elevenlabs/eleven-v4-turbo': 'alice',
    },
  },
};

export const isPersonaId = (value: unknown): value is PersonaId =>
  typeof value === 'string' && (PERSONA_IDS as readonly string[]).includes(value);
