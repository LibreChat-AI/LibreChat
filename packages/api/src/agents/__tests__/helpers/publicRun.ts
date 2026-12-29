import type { Response } from 'express';
import type { KeyRunRequest } from '../../keyRuns';
import { createOwnAccessContext, keyRunContext } from '../../keyRuns';

/** Runs `work` some time after the start of a channel run that others can read, for a person who has
 * the stored MCP servers `shared` together with others. `allow` answers whether it may use the
 * person's access. */
export function inPublicRun<T>(
  work: () => Promise<T>,
  shared: string[] = [],
  allow: () => Promise<boolean> = async () => false,
): Promise<T> {
  const req = { apiKeyId: 'key', user: { id: 'user' } } as unknown as KeyRunRequest;
  const context = createOwnAccessContext({
    allowOwnAccess: allow,
    findAudience: async () => 'everyone',
    findAccessibleResources: async () => shared,
  });
  return new Promise((resolve, reject) => {
    keyRunContext(req, { statusCode: 200 }, () =>
      context(req, {} as Response, () => {
        setTimeout(() => work().then(resolve, reject), 5);
      }),
    );
  });
}
