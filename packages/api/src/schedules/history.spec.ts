import type { Response } from 'express';
import type { SchedulesHandlersDeps } from './handlers';
import type { ServerRequest } from '~/types';
import {
  RUN_HISTORY_PAGE,
  decodeRunCursor,
  encodeRunCursor,
  createSchedulesHandlers,
} from './handlers';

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

function handlers(listScheduleRunHistory: jest.Mock) {
  return createSchedulesHandlers({
    methods: { listScheduleRunHistory },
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
      limit: RUN_HISTORY_PAGE.default,
    });
    expect(captured.body).not.toHaveProperty('next');
  });

  it('holds the page size to its maximum', async () => {
    const list = jest.fn().mockResolvedValue([]);
    await handlers(list).listRunHistory(request({ limit: '500' }), respond().res);
    expect(list).toHaveBeenCalledWith('user-1', { limit: RUN_HISTORY_PAGE.max });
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
