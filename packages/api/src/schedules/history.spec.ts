import type { Response } from 'express';
import type { SchedulesHandlersDeps } from './handlers';
import type { ServerRequest } from '~/types';
import { decodeRunCursor, encodeRunCursor, createSchedulesHandlers } from './handlers';
import { DEFAULT_RUN_HISTORY_PAGE } from './types';
import { runHistoryPage } from './service';

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

const ID_A = 'a'.repeat(24);
const ID_B = 'b'.repeat(24);

function respond() {
  const captured: { status?: number; body?: unknown } = {};
  const res = {
    status(code: number) {
      captured.status = code;
      return this;
    },
    json(payload: unknown) {
      captured.body = payload;
      return this;
    },
  };
  return { res: res as unknown as Response, captured };
}

function request(query: Record<string, string> = {}): ServerRequest {
  return {
    query,
    user: { id: 'user-1', tenantId: 't1', role: 'USER' },
  } as unknown as ServerRequest;
}

function handlers(
  listScheduleRunHistory: jest.Mock,
  history: { pageSize: number; maxPageSize: number } | undefined = DEFAULT_RUN_HISTORY_PAGE,
  listAwayDeliveries?: jest.Mock,
) {
  return createSchedulesHandlers({
    listAwayDeliveries,
    methods: { listScheduleRunHistory },
    getLimits: jest.fn().mockResolvedValue({ history }),
  } as unknown as SchedulesHandlersDeps);
}

const row = (id: string, minute: number) => ({
  _id: id,
  scheduleId: 'sched-1',
  scheduledFor: new Date(Date.UTC(2026, 11, 1, 9, minute)),
  firedAt: new Date(Date.UTC(2026, 11, 1, 9, minute)),
  status: 'success',
  conversationId: `convo-${minute}`,
  user: 'user-1',
});

describe('schedule run history', () => {
  it('says which runs a person stopped, and why one was passed over', async () => {
    const rows = [
      { ...row(ID_A, 3), status: 'interrupted', abortSource: 'stop' },
      { ...row(ID_A, 2), status: 'interrupted', abortSource: 'deletion', error: 'raw text' },
      { ...row(ID_A, 1), status: 'skipped_overlap', error: 'previous_waiting' },
    ];
    const { res, captured } = respond();
    await handlers(jest.fn().mockResolvedValue(rows)).listRunHistory(request(), res);
    const { runs } = captured.body as { runs: Array<Record<string, unknown>> };
    expect(runs.map(({ stopped, reason }) => ({ stopped, reason }))).toEqual([
      { stopped: true, reason: undefined },
      { stopped: undefined, reason: undefined },
      { stopped: undefined, reason: 'previous_waiting' },
    ]);
  });

  it('says which started runs still wait for a process, with one read', async () => {
    const started = { status: 'started', conversationId: undefined };
    const rows = [
      { ...row(ID_A, 3), ...started, deliveryKey: 'key-3' },
      { ...row(ID_A, 2), ...started, deliveryKey: 'key-2' },
      { ...row(ID_A, 1), deliveryKey: 'key-1' },
    ];
    const listAwayDeliveries = jest.fn().mockResolvedValue([{ deliveryKey: 'key-3', attempts: 0 }]);
    const { res, captured } = respond();
    await handlers(jest.fn().mockResolvedValue(rows), undefined, listAwayDeliveries).listRunHistory(
      request(),
      res,
    );
    expect(listAwayDeliveries).toHaveBeenCalledTimes(1);
    expect(listAwayDeliveries).toHaveBeenCalledWith(['key-3', 'key-2']);
    const { runs } = captured.body as { runs: Array<Record<string, unknown>> };
    expect(runs.map(({ waiting }) => waiting)).toStrictEqual([true, undefined, undefined]);
    expect(JSON.stringify(runs)).not.toContain('key-');
  });

  it.each([
    ['ended without an answer', { certainty: 'ambiguous' }, undefined],
    ['answered with an error of the server', { certainty: 'definite', status: 500 }, undefined],
    ['was surely refused', { certainty: 'definite', status: 429 }, true],
  ])('tells a run apart that waited and whose next try %s', async (_name, error, waiting) => {
    const listAwayDeliveries = jest.fn().mockResolvedValue([
      {
        deliveryKey: 'key-1',
        attempts: 1,
        history: [{ attempt: 1, outcome: 'retry', at: new Date(), error }],
      },
    ]);
    const list = jest
      .fn()
      .mockResolvedValue([{ ...row(ID_A, 1), status: 'started', deliveryKey: 'key-1' }]);
    const { res, captured } = respond();
    await handlers(list, undefined, listAwayDeliveries).listRunHistory(request(), res);
    const { runs } = captured.body as { runs: Array<Record<string, unknown>> };
    expect(runs[0].conversationId).toBe('convo-1');
    expect(runs[0].waiting).toBe(waiting);
  });

  it('reads no deliveries without a started run, and shows the runs when that read fails', async () => {
    const listAwayDeliveries = jest.fn().mockRejectedValue(new Error('away'));
    const list = jest.fn().mockResolvedValue([{ ...row(ID_A, 1), deliveryKey: 'key-1' }]);
    await handlers(list, undefined, listAwayDeliveries).listRunHistory(request(), respond().res);
    expect(listAwayDeliveries).not.toHaveBeenCalled();

    list.mockResolvedValue([{ ...row(ID_A, 1), status: 'started', deliveryKey: 'key-1' }]);
    const { res, captured } = respond();
    await handlers(list, undefined, listAwayDeliveries).listRunHistory(request(), res);
    expect(captured.body).toMatchObject({ runs: [{ id: ID_A, status: 'started' }] });
  });

  it('says that a run was refused for lack of access, and not how', async () => {
    const list = jest
      .fn()
      .mockResolvedValue([{ ...row(ID_A, 1), status: 'error', error: 'no_access' }]);
    const { res, captured } = respond();
    await handlers(list).listRunHistory(request(), res);
    expect(captured.body).toMatchObject({ runs: [{ status: 'error', reason: 'no_access' }] });
  });

  it('reads the caller’s runs and hands back a cursor after a full page', async () => {
    const list = jest.fn().mockResolvedValue([row(ID_A, 2), row(ID_B, 1)]);
    const { res, captured } = respond();
    await handlers(list).listRunHistory(request({ limit: '2' }), res);
    expect(list).toHaveBeenCalledWith('user-1', { limit: 2 });
    const body = captured.body as { runs: Array<Record<string, unknown>>; next?: string };
    expect(body.runs).toEqual([
      {
        id: ID_A,
        scheduleId: 'sched-1',
        scheduledFor: '2026-12-01T09:02:00.000Z',
        firedAt: '2026-12-01T09:02:00.000Z',
        status: 'success',
        conversationId: 'convo-2',
      },
      expect.objectContaining({ id: ID_B }),
    ]);
    expect(body.runs[0]).not.toHaveProperty('user');
    expect(decodeRunCursor(body.next as string)).toEqual({
      firedAt: new Date('2026-12-01T09:01:00.000Z'),
      id: ID_B,
    });
  });

  it('gives no cursor on a short page, and passes a given cursor on', async () => {
    const list = jest.fn().mockResolvedValue([row(ID_A, 2)]);
    const { res, captured } = respond();
    const before = encodeRunCursor(row(ID_B, 5)) as string;
    await handlers(list).listRunHistory(request({ before }), res);
    expect(list).toHaveBeenCalledWith('user-1', {
      before: { firedAt: new Date('2026-12-01T09:05:00.000Z'), id: ID_B },
      limit: DEFAULT_RUN_HISTORY_PAGE.pageSize,
    });
    expect(captured.body).not.toHaveProperty('next');
  });

  it('holds the page size to its maximum', async () => {
    const list = jest.fn().mockResolvedValue([]);
    await handlers(list).listRunHistory(request({ limit: '500' }), respond().res);
    expect(list).toHaveBeenCalledWith('user-1', { limit: DEFAULT_RUN_HISTORY_PAGE.maxPageSize });
  });

  it('reads page sizes from the deployment, and never sends a stored error', async () => {
    const list = jest
      .fn()
      .mockResolvedValue([{ ...row(ID_A, 2), error: 'connect ECONNREFUSED 10.0.0.5:6379' }]);
    const { res, captured } = respond();
    await handlers(list, { pageSize: 5, maxPageSize: 8 }).listRunHistory(
      request({ limit: '30' }),
      res,
    );
    expect(list).toHaveBeenCalledWith('user-1', { limit: 8 });
    const body = captured.body as { runs: Array<Record<string, unknown>> };
    expect(body.runs[0]).not.toHaveProperty('error');
    expect(JSON.stringify(captured.body)).not.toContain('ECONNREFUSED');
  });

  it('uses the defaults where the limits carry no history', async () => {
    const list = jest.fn().mockResolvedValue([]);
    await handlers(list, undefined).listRunHistory(request(), respond().res);
    expect(list).toHaveBeenCalledWith('user-1', { limit: DEFAULT_RUN_HISTORY_PAGE.pageSize });
  });

  it('refuses a cursor this server did not issue, without reading', async () => {
    const list = jest.fn();
    const { res, captured } = respond();
    await handlers(list).listRunHistory(request({ before: 'not-a-cursor' }), res);
    expect(captured).toEqual({ status: 400, body: { code: 'invalid_cursor' } });
    expect(list).not.toHaveBeenCalled();
  });

  it('answers a failed read with a stable code and no error text', async () => {
    const list = jest.fn().mockRejectedValue(new Error('connection refused at mongo:27017'));
    const { res, captured } = respond();
    await handlers(list).listRunHistory(request(), res);
    expect(captured).toEqual({ status: 500, body: { code: 'schedule_runs_unavailable' } });
  });
});

describe('runHistoryPage', () => {
  it('keeps the defaults when nothing is set', () => {
    expect(runHistoryPage(undefined)).toEqual({ pageSize: 20, maxPageSize: 50 });
  });

  it('holds a configured page size to the maximum', () => {
    expect(runHistoryPage({ pageSize: 100, maxPageSize: 30 })).toEqual({
      pageSize: 30,
      maxPageSize: 30,
    });
  });
});
