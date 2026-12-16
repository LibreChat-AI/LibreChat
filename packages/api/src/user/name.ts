import { logger } from '@librechat/data-schemas';
import { displayNameSchema, nameChangeEnabled } from 'librechat-data-provider';
import type { Response } from 'express';
import type { ServerRequest } from '~/types';

import { getSafeErrorMetadata } from '~/utils/errors';

type NameRequest = {
  user?: { id?: string };
  config?: Pick<NonNullable<ServerRequest['config']>, 'nameChange'>;
  body?: { name?: unknown };
};

export function createDisplayNameHandler(
  updateUser: (
    id: string,
    fields: { name: string; nameUserSet: true },
    guard: object,
    options: { preserveExpiresAt: true },
  ) => Promise<object | null>,
): (req: NameRequest, res: Response) => Promise<Response> {
  return async (req, res) => {
    if (!req.user?.id) return res.sendStatus(401);
    if (!nameChangeEnabled(req.config?.nameChange)) return res.sendStatus(403);
    const result = displayNameSchema.safeParse(req.body?.name);
    if (!result.success) return res.sendStatus(400);

    try {
      const user = await updateUser(
        req.user.id,
        { name: result.data, nameUserSet: true },
        {},
        { preserveExpiresAt: true },
      );
      if (!user) return res.sendStatus(404);
      return res.json({ name: result.data });
    } catch (error) {
      logger.error('[DisplayName] Failed to update name', getSafeErrorMetadata(error));
      return res.sendStatus(500);
    }
  };
}
