import { getDefaultStore } from 'jotai';
import { renderHook } from '@testing-library/react';
import type {
  MCPServerStatus,
  MCPServersListResponse,
  ScheduleMCPOutcome,
  TSchedule,
} from 'librechat-data-provider';
import { getMCPConnectKey, getMCPOwner } from '~/hooks/MCP/connection';
import useMissingServers from '../useMissingServers';
import { mcpConnectResultsAtom } from '~/store/mcp';

let mockStatus: Record<string, MCPServerStatus> | undefined;
let mockPending = false;
let mockServers: Record<string, { title: string; requestScoped?: boolean }> = {};
const mockAsked = jest.fn();

jest.mock('~/hooks', () => ({
  useAuthContext: () => ({ user: { id: 'u1' } }),
  useMCPConnectionStatus: ({ enabled }: { enabled: boolean }) => {
    mockAsked(enabled);
    return { connectionStatus: mockStatus, pending: mockPending };
  },
}));
jest.mock('~/data-provider', () => ({
  useMCPServersQuery: () => ({ data: mockServers }),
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

const read = (schedules: TSchedule[], acted?: ReadonlySet<string>) =>
  renderHook(() => useMissingServers(schedules, acted)).result.current;

const names = (schedules: TSchedule[]) =>
  [...read(schedules)].map(([id, missing]) => [id, missing.name]);

const connected = { requiresOAuth: false, connectionState: 'connected' } as MCPServerStatus;

beforeEach(() => {
  mockAsked.mockClear();
  mockStatus = undefined;
  mockPending = false;
  getDefaultStore().set(mcpConnectResultsAtom, {});
  mockServers = { clickstack: { title: 'ClickStack' }, notion: { title: 'Notion' } };
});

it('names a server a run missed until it is connected again', () => {
  const schedules = [schedule()];
  expect(names(schedules)).toEqual([['s1', 'ClickStack']]);
  mockStatus = {
    clickstack: connected,
  };
  expect(read(schedules).size).toBe(0);
});

it('asks for nothing until it knows whether the server is still missing', () => {
  mockPending = true;
  expect(read([schedule()]).get('s1')).toMatchObject({ name: 'ClickStack' });
  expect(read([schedule()]).get('s1')?.step).toBeUndefined();
  mockPending = false;
  expect(read([schedule()]).get('s1')?.step?.kind).toBe('connect');
});

it('reads no connections while no run missed a server', () => {
  expect(read([schedule({ lastRun: undefined }), schedule({ enabled: false })]).size).toBe(0);
  expect(mockAsked).toHaveBeenCalledWith(false);
  expect(mockAsked).not.toHaveBeenCalledWith(true);
});

it('names the server a due run waits for, and one a run was skipped for even once it is back', () => {
  const mcpWait = { servers: ['clickstack'], until: '2026-12-25T14:05:00Z' };
  expect(names([schedule({ lastRun: undefined, mcpWait })])).toEqual([['s1', 'ClickStack']]);
  mockStatus = {
    clickstack: connected,
  };
  const { lastRun } = schedule();
  const skipped = schedule({ lastRun: { ...lastRun!, status: 'skipped_mcp' } });
  expect(names([skipped])).toEqual([['s1', 'ClickStack']]);
});

describe('the step it offers', () => {
  const missed = (...mcp: ScheduleMCPOutcome[]) =>
    schedule({ lastRun: { ...schedule().lastRun!, mcp } });
  const down: ScheduleMCPOutcome = {
    server: 'clickstack',
    status: 'mcp_unavailable',
    skipped: true,
  };
  const signIn: ScheduleMCPOutcome = {
    server: 'notion',
    status: 'mcp_reauth_required',
    skipped: true,
  };
  const stepOf = (item: TSchedule, acted?: ReadonlySet<string>) => read([item], acted).get('s1');

  it('is a sign-in, the settings or another try, by what is wrong', () => {
    expect(stepOf(missed(signIn))?.step).toEqual({ kind: 'connect', label: 'com_ui_mcp_sign_in' });
    expect(stepOf(missed({ ...signIn, status: 'mcp_configuration_missing' }))?.step?.kind).toBe(
      'configure',
    );
    expect(stepOf(missed(down))?.step?.label).toBe('com_ui_schedule_mcp_try_again');
  });

  it('is what the owner can fix before what they can only try', () => {
    expect(stepOf(missed(down, signIn))?.name).toBe('Notion');
  });

  it('is a run where only a run can tell, once nothing else is left', () => {
    mockServers.clickstack.requestScoped = true;
    mockStatus = {
      clickstack: { requiresOAuth: false, connectionState: 'disconnected' } as MCPServerStatus,
    };
    expect(stepOf(missed(down))?.step?.kind).toBe('run');
    expect(stepOf(missed(down, signIn))?.step?.kind).toBe('connect');
  });

  it('is none for a server this user cannot see, or one an administrator must restore', () => {
    expect(stepOf(missed({ ...down, server: 'gone' }))).toMatchObject({ name: 'gone' });
    expect(stepOf(missed({ ...down, server: 'gone' }))?.step).toBeUndefined();
    expect(stepOf(missed({ ...down, status: 'mcp_permission_denied' }))?.step).toBeUndefined();
  });

  it('is the missed run once the owner got the server back, until a run has it again', () => {
    const item = missed(down);
    mockStatus = { clickstack: connected };
    expect(stepOf(item)).toBeUndefined();
    const acted = new Set(['clickstack']);
    expect(stepOf(item, acted)).toMatchObject({ back: true, step: { kind: 'run' } });
    expect(stepOf(missed(), acted)).toBeUndefined();
  });

  it('counts a try that reached a server which reads as idle right after', () => {
    const configKey = getMCPConnectKey(
      mockServers.clickstack as MCPServersListResponse[string],
      getMCPOwner({ id: 'u1' }),
    );
    mockStatus = {
      clickstack: {
        requiresOAuth: false,
        connectionState: 'disconnected',
        connectionStateSource: 'unobserved',
      } as MCPServerStatus,
    };
    const item = missed(down);
    expect(stepOf(item)?.step?.label).toBe('com_ui_schedule_mcp_try_again');
    getDefaultStore().set(mcpConnectResultsAtom, {
      clickstack: { id: 'c1', configKey, state: 'connected', settledAt: 1 },
    });
    expect(stepOf(item)).toBeUndefined();
    expect(stepOf(item, new Set(['clickstack']))?.step?.kind).toBe('run');
  });

  it('turns a schedule back on once the server that switched it off works', () => {
    const off = {
      ...missed({ ...signIn, skipped: undefined }),
      enabled: false,
      disabledReason: 'mcp_reauth_required',
    } as TSchedule;
    expect(stepOf(off)?.step?.kind).toBe('connect');
    mockStatus = { notion: connected };
    expect(stepOf(off)).toMatchObject({ back: true, step: { kind: 'enable' } });
  });
});
