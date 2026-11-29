import { z } from 'zod';

/** The eleven narration tones the clip wizard offers; ids are stable, wording is the owner's to tune. */
export const CLIP_TONE_IDS = [
  'documentary',
  'news',
  'explainer',
  'storytelling',
  'motivational',
  'advertising',
  'calm',
  'conversational',
  'luxury',
  'children',
  'suspense',
] as const;

/**
 * A narration tone, separate from the voice. It never picks a voice: it changes how the chosen
 * voice reads (a Persian instruction for Gemini, an English audio tag for ElevenLabs v4) and how
 * fast the duration estimate assumes it reads.
 */
export const clipToneSchema = z.object({
  /** Lowercase id the wizard sends; the eleven built-in ids are listed in `CLIP_TONE_IDS` */
  id: z.string().regex(/^[a-z][a-z0-9_-]{1,39}$/),
  /** Persian name the user picks by */
  label: z.string().min(1).max(60),
  /** Gemini TTS `instructions`: how this tone reads, in Persian, added after the voice's own style */
  instruction: z.string().min(1).max(400),
  /** ElevenLabs v4 audio tag placed before the text, in English brackets (for example `[calm]`); none when unset */
  elevenTag: z
    .string()
    .regex(/^\[[a-z][a-z ]{1,29}\]$/)
    .optional(),
  /** `clipTools.voices` ids that suit this tone, offered as a quick pick; the user may choose any voice */
  voices: z.array(z.string().min(1).max(60)).max(12).default([]),
  /** How fast it reads compared with a neutral voice (below 1 is slower); the duration helper uses it */
  speed: z.number().min(0.5).max(1.5).default(1),
});

export type TClipTone = z.infer<typeof clipToneSchema>;

/** The tones offered when `clipTools.tones` is not set. */
export const DEFAULT_CLIP_TONES: TClipTone[] = [
  {
    id: 'documentary',
    label: 'مستند',
    instruction:
      'آرام، مطمئن و موقر بخوان، مثل راوی مستند؛ بین جمله‌ها مکث کوتاه بگذار و روی نام‌ها تأکید ملایم داشته باش.',
    voices: [],
    speed: 0.95,
  },
  {
    id: 'news',
    label: 'خبری',
    instruction:
      'رسمی، شفاف و بی‌طرف بخوان، مثل گوینده خبر؛ ریتم یکنواخت و کلمات روشن، بدون احساسات اضافه.',
    voices: [],
    speed: 1.05,
  },
  {
    id: 'explainer',
    label: 'آموزشی و توضیحی',
    instruction:
      'دوستانه و صبور بخوان، مثل معلمی که مطلب را قدم به قدم توضیح می‌دهد؛ روی نکته‌های کلیدی کمی مکث کن.',
    voices: [],
    speed: 1.0,
  },
  {
    id: 'storytelling',
    label: 'قصه‌گویی',
    instruction:
      'مثل قصه‌گو بخوان؛ شدت و سرعت صدا را با ماجرا تغییر بده و مکث‌های طبیعی داشته باش، بدون نمایش بیش از حد.',
    voices: [],
    speed: 0.92,
  },
  {
    id: 'motivational',
    label: 'انگیزشی',
    instruction:
      'پرانرژی، قاطع و امیدوار بخوان؛ روی کلمه‌های مهم تأکید بده و جمله‌های پایانی را با اطمینان تمام کن.',
    elevenTag: '[excited]',
    voices: [],
    speed: 1.02,
  },
  {
    id: 'advertising',
    label: 'تبلیغاتی',
    instruction:
      'شاد، پرانرژی و جذاب بخوان، مثل آگهی بازرگانی؛ سرعت کمی بالاتر و جملهٔ آخر را روشن و ماندگار بگو.',
    elevenTag: '[excited]',
    voices: [],
    speed: 1.08,
  },
  {
    id: 'calm',
    label: 'آرام و آرامش‌بخش',
    instruction:
      'بسیار آرام، نرم و آهسته بخوان؛ نفس‌های بلند و مکث‌های کشیده داشته باش، بدون هیجان.',
    elevenTag: '[calm]',
    voices: [],
    speed: 0.88,
  },
  {
    id: 'conversational',
    label: 'گفت‌وگویی و صمیمی',
    instruction: 'صمیمی و طبیعی بخوان، مثل صحبت با یک دوست؛ فارسی محاوره‌ای ملایم و بدون تندخوانی.',
    elevenTag: '[casual]',
    voices: [],
    speed: 1.05,
  },
  {
    id: 'luxury',
    label: 'لوکس و باوقار',
    instruction: 'آهسته، عمیق و باوقار بخوان؛ صدا را نرم نگه دار و هر کلمه را با ظرافت ادا کن.',
    elevenTag: '[softly]',
    voices: [],
    speed: 0.9,
  },
  {
    id: 'children',
    label: 'کودکانه',
    instruction:
      'شاد، مهربان و با حوصله بخوان، مثل مربی کودک؛ واضح و آهسته، با آهنگ نرم و بالا و پایین.',
    elevenTag: '[cheerful]',
    voices: [],
    speed: 0.9,
  },
  {
    id: 'suspense',
    label: 'تعلیقی و هیجانی',
    instruction:
      'آهسته و محتاط بخوان؛ صدا را پایین بیاور، پیش از کلمه‌های مهم مکث کوتاه بگذار و حس تعلیق بساز.',
    elevenTag: '[whispers]',
    voices: [],
    speed: 0.88,
  },
];
