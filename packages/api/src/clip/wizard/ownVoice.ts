import { logger } from '@librechat/data-schemas';
import { clipWizardVoiceUploadRequestSchema } from 'librechat-data-provider';
import type { TClipToolsConfig, TClipWizardVoiceUploadResponse } from 'librechat-data-provider';
import type { ClipWizardDeps, WizardReply, WizardErrorBody } from './types';
import type { ServerRequest } from '~/types';
import { audioSeconds, sniffAudio } from '../audioProbe';
import { getSafeErrorMetadata } from '~/utils/errors';
import { openWizard } from './access';
import { fail } from './types';

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
/** Scene lengths the clip format takes, in tenths of a second (1 to 30 seconds) */
const MIN_UNITS = 10;
const MAX_UNITS = 300;

/** The longest own-voice audio accepted: the lever, never above the clip limit. */
export const ownVoiceMaxSeconds = (config: TClipToolsConfig): number =>
  Math.min(config.wizard.ownVoice.maxSeconds, config.maxDurationSec);

/** The file's real type and length, or a safe refusal; bytes decide, not names or client numbers. */
export function inspectOwnVoice(
  buffer: Buffer,
  config: TClipToolsConfig,
): { ok: true; mime: string; ext: string; durationSec: number } | { ok: false } {
  if (buffer.length > config.wizard.ownVoice.maxUploadMb * 1024 * 1024) {
    return { ok: false };
  }
  const kind = sniffAudio(buffer);
  if (!kind) {
    return { ok: false };
  }
  const seconds = audioSeconds(buffer, kind);
  if (seconds == null || seconds > ownVoiceMaxSeconds(config)) {
    return { ok: false };
  }
  return { ok: true, mime: kind.mime, ext: kind.ext, durationSec: Math.round(seconds * 10) / 10 };
}

/**
 * Scene lengths (seconds, one decimal) that add up to `totalSec` and follow each scene's share of
 * the narration characters. Word timing is not known, so the boundaries are approximate. Null when
 * the audio cannot fill the scenes (each lasts 1 to 30 seconds).
 */
export function allocateSceneSeconds(
  narrations: ReadonlyArray<string | undefined>,
  totalSec: number,
): number[] | null {
  const count = narrations.length;
  const total = Math.round(totalSec * 10);
  if (count === 0 || total < count * MIN_UNITS || total > count * MAX_UNITS) {
    return null;
  }
  const weights = narrations.map((text) => Math.max(1, [...(text ?? '').trim()].length));
  const units: number[] = new Array(count).fill(0);
  const fixed = new Set<number>();
  /** Clamp, then share what is left among the scenes that are not clamped, until none moves */
  for (let round = 0; round <= count; round += 1) {
    const free = weights.map((_, index) => index).filter((index) => !fixed.has(index));
    const left = total - [...fixed].reduce((sum, index) => sum + units[index], 0);
    const weight = free.reduce((sum, index) => sum + weights[index], 0);
    let moved = false;
    for (const index of free) {
      const share = (left * weights[index]) / weight;
      const clamped = Math.min(MAX_UNITS, Math.max(MIN_UNITS, share));
      units[index] = share;
      if (clamped !== share) {
        units[index] = clamped;
        fixed.add(index);
        moved = true;
      }
    }
    if (!moved) {
      break;
    }
  }
  /** Whole tenths by largest remainder, so the sum is exactly the total */
  const floors = units.map((value) => Math.floor(value + 1e-9));
  let rest = total - floors.reduce((sum, value) => sum + value, 0);
  const order = units
    .map((value, index) => ({ index, frac: value - floors[index] }))
    .sort((a, b) => b.frac - a.frac);
  for (const { index } of order) {
    if (rest <= 0) {
      break;
    }
    if (floors[index] < MAX_UNITS) {
      floors[index] += 1;
      rest -= 1;
    }
  }
  return rest === 0 ? floors.map((value) => value / 10) : null;
}

/**
 * Scene lengths (seconds, one decimal) from the user's own scene-start markers: `count - 1` times in
 * the audio, in order. Null when the count is wrong or any scene would last under 1 or over 30
 * seconds, so a bad marker never reaches the renderer.
 */
export function sceneSecondsFromMarkers(
  markers: readonly number[],
  count: number,
  totalSec: number,
): number[] | null {
  if (count < 1 || markers.length !== count - 1 || markers.some((m) => !Number.isFinite(m))) {
    return null;
  }
  const edges = [0, ...markers.map((m) => Math.round(m * 10)), Math.round(totalSec * 10)];
  const units = edges.slice(1).map((edge, index) => edge - edges[index]);
  return units.every((value) => value >= MIN_UNITS && value <= MAX_UNITS)
    ? units.map((value) => value / 10)
    : null;
}

/**
 * Speech-to-text alignment is not built: no transcription API with word timestamps could be
 * verified, so this always declines and the caller falls back to the text-share allocation. It sits
 * behind `wizard.ownVoice.sttAlign` (off by default) so a provider can be added in one place.
 */
export function alignWithStt(): null {
  return null;
}

export type OwnVoiceApplied =
  | { ok: true; fileId: string; scenes: Array<Record<string, unknown>> }
  | { ok: false; code: 'invalid_audio' };

/**
 * Loads the user's own file (only theirs), reads its length again and sets every scene's length
 * from it. The clip then plays that audio, with no speech call and no narration charge.
 */
export async function applyOwnVoice(
  req: ServerRequest,
  deps: Pick<ClipWizardDeps, 'loadAudio'>,
  config: TClipToolsConfig,
  fileId: string,
  rawScenes: unknown,
  markers?: readonly number[],
): Promise<OwnVoiceApplied> {
  const scenes = Array.isArray(rawScenes) ? (rawScenes as unknown[]) : [];
  const records = scenes.filter(
    (scene): scene is Record<string, unknown> =>
      scene != null && typeof scene === 'object' && !Array.isArray(scene),
  );
  if (!config.wizard.ownVoice.enabled || records.length === 0 || records.length !== scenes.length) {
    return { ok: false, code: 'invalid_audio' };
  }
  const file = await deps.loadAudio(req, fileId);
  if (!file) {
    return { ok: false, code: 'invalid_audio' };
  }
  const info = inspectOwnVoice(file.buffer, config);
  if (!info.ok) {
    return { ok: false, code: 'invalid_audio' };
  }
  const narrations = records.map((scene) =>
    typeof scene.narration === 'string' ? scene.narration : undefined,
  );
  /** Markers the user set win; they are checked, never guessed at */
  const seconds =
    markers && markers.length > 0
      ? sceneSecondsFromMarkers(markers, records.length, info.durationSec)
      : ((config.wizard.ownVoice.sttAlign ? alignWithStt() : null) ??
        allocateSceneSeconds(narrations, info.durationSec));
  if (!seconds) {
    return { ok: false, code: 'invalid_audio' };
  }
  return {
    ok: true,
    fileId,
    scenes: records.map((scene, index) => ({ ...scene, duration_sec: seconds[index] })),
  };
}

/** POST voice-upload: the user's own narration as audio, checked by its bytes, saved as their file. */
export async function uploadOwnVoice(
  req: ServerRequest,
  deps: ClipWizardDeps,
): Promise<WizardReply<TClipWizardVoiceUploadResponse | WizardErrorBody>> {
  const gate = await openWizard(req, deps);
  if (!gate.ok) {
    return gate.reply;
  }
  if (!gate.config.wizard.ownVoice.enabled || !deps.saveUpload) {
    return fail('unavailable');
  }
  const body = clipWizardVoiceUploadRequestSchema.safeParse(req.body);
  if (!body.success || !BASE64.test(body.data.base64)) {
    return fail('invalid_request');
  }
  const buffer = Buffer.from(body.data.base64, 'base64');
  const info = inspectOwnVoice(buffer, gate.config);
  if (!info.ok) {
    return fail('invalid_audio');
  }
  try {
    const saved = await deps.saveUpload(req, {
      buffer,
      type: info.mime,
      filename: `clip-voice.${info.ext}`,
    });
    return {
      status: 200,
      body: { fileId: saved.file_id, mime: info.mime, durationSec: info.durationSec },
    };
  } catch (error) {
    logger.error('[clip] voice upload failed', getSafeErrorMetadata(error));
    return fail('server_error');
  }
}
