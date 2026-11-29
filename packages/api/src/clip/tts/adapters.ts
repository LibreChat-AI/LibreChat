import type { ResolvedTtsSelection, TtsFamily, TtsFormat } from './registry';
import type { StylePreset } from './styles';
import { GEMINI_INSTRUCTIONS, elevenTag } from './styles';
import { PERSONAS } from './personas';
import { TtsError } from './errors';

/** One turn of a dialogue: the text and the voice that speaks it. */
export interface TtsTurn {
  text: string;
  voiceId: string;
  stylePreset?: StylePreset;
}

/**
 * The internal request. `personaId` and `stylePreset` are product concepts and are never sent to
 * OpenRouter as fields; each adapter turns them into the family's own control.
 */
export interface TtsRequest {
  modelId: string;
  text?: string;
  turns?: TtsTurn[];
  voiceId?: string;
  personaId?: string;
  stylePreset?: string;
  /** A narration tone chosen apart from the voice: Gemini reads the instruction, ElevenLabs the tag */
  toneInstruction?: string;
  toneTag?: string;
  format?: string;
}

export interface TtsAdapter {
  family: TtsFamily;
  /** The JSON body of `POST /audio/speech` for a validated selection; no `output_delivery` */
  build: (request: TtsRequest, selection: ResolvedTtsSelection) => Record<string, unknown>;
}

/** Format sent to the provider: Gemini has no mp3, so mp3 is made from the WAV afterwards. */
export const providerFormat = (selection: ResolvedTtsSelection): TtsFormat =>
  selection.model.family === 'gemini' && selection.format === 'mp3' ? 'wav' : selection.format;

const MAX_GEMINI_VOICES = 2;

function geminiInstructions(
  preset: StylePreset,
  personaId: ResolvedTtsSelection['personaId'],
  toneInstruction?: string,
): string {
  const persona = personaId ? PERSONAS[personaId].geminiInstructions : '';
  return [GEMINI_INSTRUCTIONS[preset], persona, toneInstruction].filter(Boolean).join(' ');
}

/** Gemini: `instructions` per request or per turn, voice per turn, input stays the spoken text only. */
export const GeminiTtsAdapter: TtsAdapter = {
  family: 'gemini',
  build(request, selection) {
    const base = { model: selection.model.id, response_format: providerFormat(selection) };
    if (request.turns?.length) {
      const voices = new Set(request.turns.map((turn) => turn.voiceId));
      if (voices.size > MAX_GEMINI_VOICES) {
        throw new TtsError(
          'unsupported_selection',
          'A Gemini dialogue supports two distinct voices.',
        );
      }
      for (const voice of voices) {
        if (!selection.model.voices.includes(voice)) {
          throw new TtsError(
            'unsupported_selection',
            `Voice "${voice}" is not available for ${selection.model.label}.`,
          );
        }
      }
      return {
        ...base,
        input: request.turns.map((turn) => ({
          text: turn.text,
          voice: turn.voiceId,
          instructions: geminiInstructions(
            turn.stylePreset ?? selection.stylePreset,
            selection.personaId,
            request.toneInstruction,
          ),
        })),
      };
    }
    return {
      ...base,
      input: request.text ?? '',
      voice: selection.voiceId,
      instructions: geminiInstructions(
        selection.stylePreset,
        selection.personaId,
        request.toneInstruction,
      ),
    };
  },
};

/**
 * ElevenLabs through OpenRouter: `input` is a string only, a style is an English audio tag in
 * brackets before the text, and there is no `instructions`, `speed` or `language_code`.
 */
export const ElevenLabsTtsAdapter: TtsAdapter = {
  family: 'elevenlabs',
  build(request, selection) {
    if (request.turns?.length) {
      throw new TtsError(
        'unsupported_selection',
        `${selection.model.label} takes one string; make each turn as its own call.`,
      );
    }
    const tag = [elevenTag(selection.model.id, selection.stylePreset), request.toneTag]
      .filter(Boolean)
      .join(' ');
    return {
      model: selection.model.id,
      input: tag ? `${tag} ${request.text ?? ''}` : (request.text ?? ''),
      voice: selection.voiceId,
      response_format: selection.format,
    };
  },
};

export const adapterFor = (family: TtsFamily): TtsAdapter =>
  family === 'gemini' ? GeminiTtsAdapter : ElevenLabsTtsAdapter;
