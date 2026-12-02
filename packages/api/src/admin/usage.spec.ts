import { Types } from 'mongoose';
import type { Response } from 'express';
import type { ServerRequest } from '~/types/http';
import type { AdminUsageDeps } from './usage';
import { createAdminUsageHandlers } from './usage';

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

function createReqRes(query: Record<string, string | undefined> = {}) {
  const req = {
    query,
    params: {},
    body: {},
    user: { _id: new Types.ObjectId(), role: 'ADMIN' },
  } as unknown as ServerRequest;

  const json = jest.fn();
  const status = jest.fn().mockReturnValue({ json });
  const res = { status, json } as unknown as Response;

  return { req, res, status, json };
}

describe('createAdminUsageHandlers', () => {
  function createHandlers(overrides: Partial<AdminUsageDeps> = {}) {
    const getUserUsageSummary = jest.fn().mockResolvedValue({ items: [], total: 0 });
    const deps: AdminUsageDeps = { getUserUsageSummary, ...overrides };
    return { handlers: createAdminUsageHandlers(deps), getUserUsageSummary };
  }

  describe('getUsageSummary', () => {
    it('parses pagination and returns the summary payload', async () => {
      const items = [
        {
          user: 'u1',
          name: 'Alice',
          email: 'alice@example.com',
          totalCost: 500,
          transactionCount: 3,
        },
      ];
      const { handlers, getUserUsageSummary } = createHandlers();
      getUserUsageSummary.mockResolvedValue({ items, total: 1 });
      const { req, res, status, json } = createReqRes({ limit: '10', offset: '0' });

      await handlers.getUsageSummary(req, res);

      expect(getUserUsageSummary).toHaveBeenCalledWith({
        startDate: undefined,
        endDate: undefined,
        limit: 10,
        offset: 0,
      });
      expect(status).toHaveBeenCalledWith(200);
      expect(json).toHaveBeenCalledWith({ items, total: 1, limit: 10, offset: 0 });
    });

    it('includes the entire UTC day in a date-only report', async () => {
      const { handlers, getUserUsageSummary } = createHandlers();
      const { req, res } = createReqRes({ startDate: '2026-02-01', endDate: '2026-02-01' });

      await handlers.getUsageSummary(req, res);

      expect(getUserUsageSummary).toHaveBeenCalledWith(
        expect.objectContaining({
          startDate: new Date('2026-02-01T00:00:00.000Z'),
          endDate: new Date('2026-02-01T23:59:59.999Z'),
        }),
      );
    });

    it('honors an explicit timestamp including its offset', async () => {
      const { handlers, getUserUsageSummary } = createHandlers();
      const { req, res } = createReqRes({ endDate: '2026-02-01T09:30:45+01:00' });

      await handlers.getUsageSummary(req, res);

      expect(getUserUsageSummary.mock.calls[0][0].endDate).toEqual(
        new Date('2026-02-01T08:30:45Z'),
      );
    });

    it.each([
      { startDate: 'not-a-date' },
      { endDate: '2026-02-30' },
      { startDate: '2026-03-02', endDate: '2026-03-01' },
    ])('rejects invalid date filters before querying: %o', async (query) => {
      const { handlers, getUserUsageSummary } = createHandlers();
      const { req, res, status } = createReqRes(query);

      await handlers.getUsageSummary(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(getUserUsageSummary).not.toHaveBeenCalled();
    });

    it('returns 500 when the aggregation throws', async () => {
      const { handlers, getUserUsageSummary } = createHandlers();
      getUserUsageSummary.mockRejectedValue(new Error('db down'));
      const { req, res, status, json } = createReqRes();

      await handlers.getUsageSummary(req, res);

      expect(status).toHaveBeenCalledWith(500);
      expect(json).toHaveBeenCalledWith({ error: 'Failed to load usage summary' });
    });
  });
});
