import { renderHook } from '@testing-library/react';
import type { MCPServerStatus, TSchedule } from 'librechat-data-provider';
import useMissingServers from '../useMissingServers';

let mockStatus: Record<string, MCPServerStatus> | undefined;
const mockAsked = jest.fn();

jest.mock('~/hooks', () => ({
  useMCPConnectionStatus: ({ enabled }: { enabled: boolean }) => {
    mockAsked(enabled);
    return { connectionStatus: mockStatus };
  },
}));
jest.mock('~/data-provider', () => ({
  useMCPServersQuery: () => ({ data: { clickstack: { title: 'ClickStack' } } }),
}));

const schedule = (over: Partial<TSchedule> = {}) =>
  ({
    id: 's1',
    enabled: true,
    lastRun: {
      status: 'success',
      firedAt: '2026-12-25T14:03:25Z',
      mcp: [{ server: 'clickstack', status: 'mcp_unavailable', skipped: true }],
    },
    ...over,
  }) as TSchedule;

const read = (schedules: TSchedule[]) =>
  renderHook(() => useMissingServers(schedules)).result.current;

beforeEach(() => {
  mockAsked.mockClear();
  mockStatus = undefined;
});

it('names a server a run missed until it is connected again', () => {
  const schedules = [schedule()];
  expect([...read(schedules)]).toEqual([['s1', 'ClickStack']]);
  mockStatus = {
    clickstack: { requiresOAuth: false, connectionState: 'connected' } as MCPServerStatus,
  };
  expect(read(schedules).size).toBe(0);
});

it('reads no connections while no run missed a server', () => {
  expect(read([schedule({ lastRun: undefined }), schedule({ enabled: false })]).size).toBe(0);
  expect(mockAsked).toHaveBeenCalledWith(false);
  expect(mockAsked).not.toHaveBeenCalledWith(true);
});
