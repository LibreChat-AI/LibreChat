import type { Request, Response } from 'express';

export interface DeletePresetLogger {
  debug: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
}

export interface DeletePresetHandlerDeps {
  deletePresets: (userId: string, filter?: Record<string, unknown>) => Promise<unknown>;
  logger: DeletePresetLogger;
}

export function resolvePresetDeleteFilter(
  body: unknown,
): { ok: true; filter: Record<string, unknown> } | { ok: false } {
  if (body !== undefined && (body === null || typeof body !== 'object' || Array.isArray(body))) {
    return { ok: false };
  }

  const keys = body ? Object.keys(body as Record<string, unknown>) : [];
  if (keys.length === 0) {
    return { ok: true, filter: {} };
  }

  const { presetId } = body as { presetId?: unknown };
  if (typeof presetId !== 'string' || presetId.trim() === '') {
    return { ok: false };
  }

  return { ok: true, filter: { presetId } };
}

export function createDeletePresetHandler(
  deps: DeletePresetHandlerDeps,
): (req: Request & { user?: { id?: string } }, res: Response) => Promise<Response> {
  return async function deletePresetHandler(req, res) {
    const parsed = resolvePresetDeleteFilter(req.body);
    if (!parsed.ok) {
      return res.status(400).json({ error: 'Invalid presetId' });
    }

    deps.logger.debug('[/presets/delete] delete preset filter', parsed.filter);

    try {
      const deleteCount = await deps.deletePresets(req.user?.id ?? '', parsed.filter);
      return res.status(201).json(deleteCount);
    } catch (error) {
      deps.logger.error('[/presets/delete] error deleting presets', error);
      return res.status(500).send('There was an error deleting the presets');
    }
  };
}
