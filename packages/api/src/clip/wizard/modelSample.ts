import { logger } from '@librechat/data-schemas';
import type { ClipModelSampleStore, ClipWizardDeps } from './types';
import type { ServerRequest } from '~/types';
import { getSafeErrorMetadata } from '~/utils/errors';
import { getClipConfig } from '../config';
import { wizardImagesOn } from './effect';
import { openWizard } from './access';

type Sample = { mime: string; base64: string };
type ModelDeps = Pick<ClipWizardDeps, 'findBalanceByUser' | 'images' | 'modelSamples'>;

/** The first retry waits this long; each further failure of the same model doubles it. */
export const MODEL_RETRY_BASE_MS: number = 10 * 60 * 1000;
/** The longest wait between two tries of a failing model. */
export const MODEL_RETRY_MAX_MS: number = 6 * 60 * 60 * 1000;
/** How often a config request may start a background pass over the models that lack a sample. */
export const MODEL_WARM_EVERY_MS: number = 10 * 60 * 1000;

/** The wait after the `failures`-th failure in a row. */
export const modelRetryDelayMs = (failures: number): number =>
  Math.min(MODEL_RETRY_BASE_MS * 2 ** Math.max(0, failures - 1), MODEL_RETRY_MAX_MS);

export interface ModelSampler {
  /** The stored picture of an image model, or null; nothing is ever made here. */
  read: (deps: ModelDeps, modelId: string) => Promise<Sample | null>;
  /**
   * For each id: `ready` when a picture is stored, `pending` when samples are on and it is still
   * to be made (or retried), absent when samples are off. Read only.
   */
  status: (
    req: ServerRequest,
    deps: ModelDeps,
    ids: string[],
  ) => Promise<Map<string, 'ready' | 'pending'>>;
  /**
   * Makes the missing pictures one at a time in the background, one per OpenRouter image model,
   * when `clipTools.wizard.images.modelSamples` is on. A failure is recorded with a back-off and
   * skipped; it never throws and never charges anyone.
   */
  warm: (req: ServerRequest, deps: ModelDeps) => Promise<void>;
}

/**
 * Sample pictures of the AI image models, made once at the platform's cost through the image
 * service's `sample` path (no hold, no ledger row) and stored through `deps.modelSamples`. A
 * failed model records its failure count and a retry time that doubles per failure, so a bad
 * token is not hammered and a corrected one works on a later pass.
 */
export function createModelSampler(now: () => number = () => Date.now()): ModelSampler {
  const memo = new Map<string, Sample>();
  const memory = new Map<
    string,
    { mime?: string; base64?: string; failures: number; retryAt?: number }
  >();
  let lastWarm = 0;
  let warming = false;

  const fallback: ClipModelSampleStore = {
    find: async (modelId) => memory.get(modelId) ?? null,
    save: async ({ modelId, mime, base64 }) => {
      memory.set(modelId, { mime, base64, failures: 0 });
    },
    recordFailure: async (modelId, _code, retryAt) => {
      const prior = memory.get(modelId);
      memory.set(modelId, { failures: (prior?.failures ?? 0) + 1, retryAt });
    },
  };
  const storeOf = (deps: ModelDeps): ClipModelSampleStore => deps.modelSamples ?? fallback;

  async function read(deps: ModelDeps, modelId: string): Promise<Sample | null> {
    const hit = memo.get(modelId);
    if (hit) {
      return hit;
    }
    try {
      const found = await storeOf(deps).find(modelId);
      if (found?.mime && found.base64) {
        const sample = { mime: found.mime, base64: found.base64 };
        memo.set(modelId, sample);
        return sample;
      }
    } catch (error) {
      logger.error(`[clip] model sample store read failed model=${modelId}`, getSafeErrorMetadata(error));
    }
    return null;
  }

  const leverOn = (req: ServerRequest): boolean => {
    const config = getClipConfig(req.config);
    return config.wizard.images.modelSamples && wizardImagesOn(config);
  };

  async function status(
    req: ServerRequest,
    deps: ModelDeps,
    ids: string[],
  ): Promise<Map<string, 'ready' | 'pending'>> {
    const out = new Map<string, 'ready' | 'pending'>();
    const on = leverOn(req);
    for (const id of ids) {
      if (await read(deps, id)) {
        out.set(id, 'ready');
      } else if (on) {
        out.set(id, 'pending');
      }
    }
    return out;
  }

  /** Makes and stores one picture; on failure records it with the back-off. Never throws. */
  async function make(req: ServerRequest, deps: ModelDeps, modelId: string): Promise<void> {
    const store = storeOf(deps);
    const failed = async (code: string, detail: string): Promise<void> => {
      logger.warn(`[clip] model sample failed model=${modelId}: ${detail}`);
      try {
        const prior = await store.find(modelId);
        await store.recordFailure(
          modelId,
          code,
          now() + modelRetryDelayMs((prior?.failures ?? 0) + 1),
        );
      } catch (error) {
        logger.error(
          `[clip] model sample failure record failed model=${modelId}`,
          getSafeErrorMetadata(error),
        );
      }
    };
    try {
      const made = await deps.images?.sample?.(req, modelId);
      if (!made) {
        return await failed('unavailable', 'sample path not wired');
      }
      if (!made.ok) {
        return await failed(made.code, `refused ${made.code}`);
      }
      const sample = { mime: made.type, base64: made.buffer.toString('base64') };
      await store.save({ modelId, ...sample });
      memo.set(modelId, sample);
    } catch (error) {
      await failed('provider_failed', 'provider error');
    }
  }

  async function warm(req: ServerRequest, deps: ModelDeps): Promise<void> {
    if (warming || now() - lastWarm < MODEL_WARM_EVERY_MS || !deps.images?.sample) {
      return;
    }
    warming = true;
    lastWarm = now();
    try {
      const gate = await openWizard(req, deps);
      if (!gate.ok || !leverOn(req)) {
        return;
      }
      const models = (deps.images.models?.(req) ?? []).filter(
        (item) => item.source === 'openrouter',
      );
      for (const model of models) {
        if (await read(deps, model.id)) {
          continue;
        }
        const state = await storeOf(deps)
          .find(model.id)
          .catch(() => null);
        if ((state?.retryAt ?? 0) <= now()) {
          await make(req, deps, model.id);
        }
      }
    } catch (error) {
      logger.error('[clip] model sample warm-up failed', getSafeErrorMetadata(error));
    } finally {
      warming = false;
    }
  }

  return { read, status, warm };
}
