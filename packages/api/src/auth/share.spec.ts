import { getTenantId } from '@librechat/data-schemas';
import type { Response } from 'express';
import type { ServerRequest } from '~/types/http';
import { requireFileViewer } from './share';

const visit = (user?: object) => {
  const status = jest.fn().mockReturnThis();
  const res = { status, json: jest.fn() } as unknown as Response;
  const seen: Array<string | undefined> = [];
  const next = jest.fn(() => seen.push(getTenantId()));
  requireFileViewer({ user } as unknown as ServerRequest, res, next);
  return { status, next, seen };
};

describe('requireFileViewer', () => {
  it('refuses a request nobody signed in for', () => {
    const { status, next } = visit();
    expect(status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
  });

  it('goes on in the tenant of whoever signed in', () => {
    const { next, seen } = visit({ id: 'u-1', role: 'USER', tenantId: 'tenant-a' });
    expect(next).toHaveBeenCalledTimes(1);
    expect(seen).toEqual(['tenant-a']);
  });
});
