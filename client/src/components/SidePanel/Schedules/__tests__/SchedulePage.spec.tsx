import { createElement } from 'react';
import { useAtomValue } from 'jotai';
import { MemoryRouter } from 'react-router-dom';
import { ToastProvider } from '@librechat/client';
import userEvent from '@testing-library/user-event';
import { act, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TSchedule } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import { leaveGuardAtom } from '~/components/Workspace/Page/guard';
import SchedulePage from '../SchedulePage';

const mockMutate = jest.fn();
const mockConfirm = jest.fn();
const mockFetchProjects = jest.fn();
let mockProjectsFailed = false;
let mockFirstProjectsFailed = false;
const mockRefetchProjects = jest.fn();
let mockCreateLands = false;
let mockMinInterval = 0;
let mockRequireProject = false;
/** What another tab stored, which the Enabled switch's response carries back. */
let mockToggleChanges: Partial<TSchedule> = {};
const mockStoredSchedule = (): TSchedule => stored;
let mockCanWrite = true;
let mockCanUseProjects = true;
let mockConsent = false;
let mockWorkspaces = false;
let mockCreating = false;
let mockUpdating = false;
/** Outcomes for the next field saves, in order: a stored schedule or an error. */
const mockOutcomes: Array<TSchedule | Error> = [];

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useClockFormat: () => true,
  useWeekStart: () => 0,
  useHasAccess: () => mockCanWrite,
  useProjectsAccess: () => ({ loaded: true, canUse: mockCanUseProjects, canCreate: true }),
}));

jest.mock('react-i18next', () => ({
  Trans: ({ children }: { children?: ReactNode }) => children ?? null,
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en-US' } }),
}));

jest.mock('~/Providers', () => ({
  useAgentsMapContext: () => ({}),
  useLiveAnnouncer: () => ({ announcePolite: jest.fn(), announceAssertive: jest.fn() }),
}));

jest.mock('../errors', () => ({
  ...jest.requireActual('../errors'),
  scheduleMCPErrorOutcomes: (error: unknown) =>
    (error as Error | undefined)?.message === 'mcp' ? [{ kind: 'stub' }] : [],
}));

jest.mock('../ScheduleMCPRecovery', () => ({
  __esModule: true,
  default: ({ onOpenAgent }: { onOpenAgent: (id: string) => void }) => (
    <button type="button" aria-label="open-agent" onClick={() => onOpenAgent('agent-1')} />
  ),
}));

jest.mock('~/hooks/Agents/useCodeWorkspace', () => () => ({ visible: false, environments: [] }));

jest.mock('../Authorize', () => ({
  __esModule: true,
  default: ({ onChange, scope }: { onChange: (next: unknown) => void; scope?: string }) => (
    <button
      type="button"
      aria-label="authorize"
      onClick={() =>
        onChange({ scope, value: { mcpServers: ['docs'] }, owed: false, unsaved: true })
      }
    />
  ),
}));

jest.mock('~/data-provider', () => ({
  useProjectQuery: () => ({ data: undefined }),
  useGetAgentByIdQuery: () => ({ data: undefined }),
  useListAgentsQuery: () => ({ data: [{ id: 'agent-1', name: 'Research Agent' }] }),
  useSchedulesQuery: () => ({
    data: {
      schedules: [],
      limits: {
        maxPerUser: 10,
        minIntervalMinutes: mockMinInterval,
        requireProject: mockRequireProject,
        mcpConsent: mockConsent,
        codeWorkspaces: mockWorkspaces,
      },
    },
  }),
  useProjectsInfiniteQuery: () => ({
    data: mockFirstProjectsFailed
      ? undefined
      : { pages: [{ projects: [], nextCursor: mockProjectsFailed ? 'cursor-2' : null }] },
    fetchNextPage: mockFetchProjects,
    refetch: mockRefetchProjects,
    isFetchingNextPage: false,
    isLoading: false,
    isError: mockProjectsFailed || mockFirstProjectsFailed,
  }),
  useCreateScheduleMutation: (options?: { onSuccess?: (created: TSchedule) => void }) => ({
    mutate: (variables: unknown) => {
      mockMutate(variables);
      if (mockCreateLands) {
        options?.onSuccess?.({ ...mockStoredSchedule(), id: 'sched-new' });
      }
    },
    isLoading: mockCreating,
    reset: jest.fn(),
  }),
  useUpdateScheduleMutation: (options?: {
    onSuccess?: (updated: TSchedule, variables: unknown) => void;
    onError?: (error: Error) => void;
  }) => ({
    mutate: (variables: { payload: { enabled?: boolean } }) => {
      mockMutate(variables);
      const outcome = mockOutcomes.shift();
      if (outcome instanceof Error) {
        options?.onError?.(outcome);
        return;
      }
      if (outcome != null) {
        options?.onSuccess?.(outcome, variables);
        return;
      }
      if (variables.payload.enabled != null) {
        options?.onSuccess?.(
          {
            ...mockStoredSchedule(),
            ...mockToggleChanges,
            enabled: variables.payload.enabled,
            configRevision: 4,
          },
          variables,
        );
      }
    },
    isLoading: mockUpdating,
    reset: jest.fn(),
  }),
  useDeleteScheduleMutation: () => ({ mutate: jest.fn(), isLoading: false }),
  useDecideScheduleWaitMutation: () => ({ mutate: jest.fn(), isLoading: false }),
  useRunScheduleNowMutation: () => ({ mutate: jest.fn(), isLoading: false }),
}));

jest.mock('~/data-provider/Schedules/consent', () => ({
  useScheduleMCPConsentMutations: () => ({
    confirm: {
      mutate: (variables: unknown, options?: { onSuccess?: () => void }) => {
        mockConfirm(variables);
        options?.onSuccess?.();
      },
      isLoading: false,
      isError: false,
      reset: jest.fn(),
    },
  }),
  useScheduleMCPOfferRefresh: () => jest.fn(),
}));

const stored = {
  id: 'sched-1',
  name: 'Digest',
  prompt: 'Summarize',
  agent_id: 'agent-1',
  cadence: { frequency: 'daily', hour: 8, minute: 0 },
  timezone: 'America/New_York',
  target: 'new',
  enabled: true,
  configRevision: 3,
  runCount: 0,
  failureCount: 0,
} as TSchedule;

const renderPage = (schedule?: TSchedule, onLeave = jest.fn(), extra?: ReactNode) => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <>
      <SchedulePage schedule={schedule} consentEnabled={false} onLeave={onLeave} />
      {extra}
    </>,
    {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(MemoryRouter, null, createElement(ToastProvider, null, children)),
        ),
    },
  );
};

describe('SchedulePage', () => {
  afterEach(() => {
    jest.clearAllMocks();
    jest.restoreAllMocks();
    mockCanWrite = true;
    mockCanUseProjects = true;
    mockConsent = false;
    mockWorkspaces = false;
    mockCreating = false;
    mockUpdating = false;
    mockProjectsFailed = false;
    mockFirstProjectsFailed = false;
    mockCreateLands = false;
    mockMinInterval = 0;
    mockRequireProject = false;
    mockToggleChanges = {};
    mockOutcomes.length = 0;
  });

  it('goes where a save-and-leave asked once a new schedule is created', async () => {
    const user = userEvent.setup();
    const onLeave = jest.fn();
    mockCreateLands = true;
    let guard: ((go: () => void) => void) | null = null;
    function ReadGuard() {
      guard = useAtomValue(leaveGuardAtom);
      return null;
    }
    renderPage(undefined, onLeave, <ReadGuard />);
    await user.type(screen.getByPlaceholderText('com_ui_schedule_name_placeholder'), 'Digest');
    await user.type(screen.getByPlaceholderText('com_ui_schedule_prompt_placeholder'), 'Summarize');
    await user.click(screen.getByRole('combobox', { name: 'com_ui_agent' }));
    await user.click(await screen.findByRole('option', { name: /Research Agent/ }));
    const go = jest.fn();
    act(() => guard?.(go));
    await user.click(await screen.findByRole('button', { name: 'com_agents_editor_leave_save' }));
    await waitFor(() => expect(mockMutate).toHaveBeenCalled());
    expect(go).toHaveBeenCalledTimes(1);
    expect(onLeave).not.toHaveBeenCalled();
  });

  it('offers to ask again for projects when even the first page failed', async () => {
    const user = userEvent.setup();
    mockFirstProjectsFailed = true;
    renderPage(stored);
    expect(screen.getByRole('alert')).toHaveTextContent('com_ui_projects_load_error');
    await user.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    expect(mockRefetchProjects).toHaveBeenCalled();
    expect(mockFetchProjects).not.toHaveBeenCalled();
  });

  it('offers to ask again for projects when a later page of them failed', async () => {
    const user = userEvent.setup();
    mockProjectsFailed = true;
    /* The failed request was the next page, as the query state records it. */
    jest
      .spyOn(QueryClient.prototype, 'getQueryState')
      .mockReturnValue({ fetchMeta: { fetchMore: { direction: 'forward' } } } as never);
    renderPage(stored);
    expect(screen.getByRole('alert')).toHaveTextContent('com_ui_projects_load_error');
    await user.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    expect(mockFetchProjects).toHaveBeenCalled();
  });

  it('asks again for the whole list when a refresh failed while a later page remains', async () => {
    const user = userEvent.setup();
    mockProjectsFailed = true;
    renderPage(stored);
    await user.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    expect(mockRefetchProjects).toHaveBeenCalled();
    expect(mockFetchProjects).not.toHaveBeenCalled();
  });

  it.each([
    [{ status: 'missed', reason: 'not_started' }, 'missed', 'missed_not_started'],
    [{ status: 'skipped_balance' }, 'skipped', 'skipped_balance'],
    [{ status: 'skipped_overlap' }, 'skipped', 'skipped_overlap'],
  ] as const)('says why the last run did not take place: %j', (run, result, reason) => {
    renderPage({
      ...stored,
      lastRun: { ...run, conversationId: 'conv-1', firedAt: '2026-11-30T08:00:00.000Z' },
    });
    expect(screen.getByText(`com_ui_automations_result_${result}`)).toBeInTheDocument();
    expect(screen.getByText(`com_ui_automations_${reason}`)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'com_ui_open' })).not.toBeInTheDocument();
  });

  it.each([true, false])('says that the last run worked, switched on: %s', (enabled) => {
    renderPage({
      ...stored,
      enabled,
      lastRun: { conversationId: 'conv-1', status: 'success', firedAt: '2026-11-30T08:00:00.000Z' },
    });
    expect(screen.getByText('com_ui_events_activity_run_success')).toBeInTheDocument();
  });

  it('asks before the last run link leaves unsaved edits', async () => {
    const user = userEvent.setup();
    renderPage({
      ...stored,
      lastRun: { conversationId: 'conv-1', status: 'success', firedAt: '2026-11-30T08:00:00.000Z' },
    } as TSchedule);
    await user.type(screen.getByPlaceholderText('com_ui_schedule_name_placeholder'), ' 2');
    await user.click(screen.getByRole('link', { name: 'com_ui_open' }));
    expect(
      await screen.findByRole('button', { name: 'com_agents_editor_leave_save' }),
    ).toBeInTheDocument();
  });

  it('locks the fields while a new schedule is being created', () => {
    mockCreating = true;
    renderPage();
    expect(screen.getByPlaceholderText('com_ui_schedule_name_placeholder')).toBeDisabled();
  });

  it('locks the fields and revision-mutating actions while a stored schedule is being saved', () => {
    mockUpdating = true;
    renderPage(stored);
    expect(screen.getByPlaceholderText('com_ui_schedule_name_placeholder')).toBeDisabled();
    expect(screen.getByRole('switch', { name: 'com_ui_schedule_enabled' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'com_ui_delete' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'com_ui_schedule_run_now' })).toBeDisabled();
    for (const button of screen.getAllByRole('button', { name: 'com_ui_save' })) {
      expect(button).toBeDisabled();
    }
  });

  it('does not leave on a later plain save after a save-and-leave failed', async () => {
    const user = userEvent.setup();
    const onLeave = jest.fn();
    mockOutcomes.push(new Error('boom'), { ...stored, name: 'Digest 23', configRevision: 4 });
    renderPage(stored, onLeave);
    const name = screen.getByPlaceholderText('com_ui_schedule_name_placeholder');
    await user.type(name, ' 2');
    await user.click(screen.getByRole('button', { name: 'com_ui_schedule_back' }));
    await user.click(screen.getByRole('button', { name: 'com_agents_editor_leave_save' }));
    await waitFor(() => expect(mockMutate).toHaveBeenCalledTimes(1));
    await user.type(name, '3');
    await user.click(screen.getAllByRole('button', { name: 'com_ui_save' })[0]);
    await waitFor(() => expect(mockMutate).toHaveBeenCalledTimes(2));
    expect(onLeave).not.toHaveBeenCalled();
  });

  it('does not leave on a later plain save after a save-and-leave was rejected', async () => {
    const user = userEvent.setup();
    const onLeave = jest.fn();
    mockOutcomes.push({ ...stored, name: 'Fixed', configRevision: 4 });
    renderPage(stored, onLeave);
    const name = screen.getByPlaceholderText('com_ui_schedule_name_placeholder');
    await user.clear(name);
    await user.click(screen.getByRole('button', { name: 'com_ui_schedule_back' }));
    await user.click(screen.getByRole('button', { name: 'com_agents_editor_leave_save' }));
    expect(await screen.findAllByText('com_ui_field_required')).not.toHaveLength(0);
    expect(mockMutate).not.toHaveBeenCalled();
    await user.type(name, 'Fixed');
    await user.click(screen.getAllByRole('button', { name: 'com_ui_save' })[0]);
    await waitFor(() => expect(mockMutate).toHaveBeenCalledTimes(1));
    expect(onLeave).not.toHaveBeenCalled();
  });

  it('is saved and clean again after a save that only changed the authorization', async () => {
    const user = userEvent.setup();
    const onLeave = jest.fn();
    mockConsent = true;
    renderPage(stored, onLeave);
    await user.click(screen.getByRole('button', { name: 'authorize' }));
    const save = screen.getAllByRole('button', { name: 'com_ui_save' })[0];
    await waitFor(() => expect(save).toBeEnabled());
    await user.click(save);
    await waitFor(() => expect(mockConfirm).toHaveBeenCalledTimes(1));
    expect(mockMutate).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(screen.getAllByRole('button', { name: 'com_ui_save' })[0]).toBeDisabled(),
    );
    await user.click(screen.getByRole('button', { name: 'com_ui_schedule_back' }));
    expect(onLeave).toHaveBeenCalled();
  });

  it('asks before leaving when only the authorization changed', async () => {
    const user = userEvent.setup();
    const onLeave = jest.fn();
    mockConsent = true;
    renderPage(stored, onLeave);
    await user.click(screen.getByRole('button', { name: 'authorize' }));
    await user.click(screen.getByRole('button', { name: 'com_ui_schedule_back' }));
    expect(
      await screen.findByRole('button', { name: 'com_agents_editor_leave_save' }),
    ).toBeInTheDocument();
    expect(onLeave).not.toHaveBeenCalled();
  });

  it('confirms changed workspace defaults and the matching tool choice in one save', async () => {
    const user = userEvent.setup();
    mockConsent = true;
    mockWorkspaces = true;
    renderPage({ ...stored, codeWorkspaces: [{ environmentId: 'worker', workspaceId: 'notes' }] });
    expect(screen.getByRole('region', { name: 'com_ui_events_grant_title' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'com_ui_clear' }));
    await user.click(screen.getByRole('button', { name: 'authorize' }));
    const save = screen.getAllByRole('button', { name: 'com_ui_save' })[0];
    expect(save).toBeDisabled();
    await user.click(screen.getByRole('checkbox', { name: 'com_ui_schedule_workspaces_confirm' }));
    await user.click(save);
    expect(mockMutate).toHaveBeenCalledWith({
      id: stored.id,
      payload: {
        codeWorkspaces: null,
        authorization: { mcpServers: ['docs'] },
        expectedConfigRevision: 3,
      },
    });
    expect(mockConfirm).not.toHaveBeenCalled();
  });

  it('is a wide page with one form for the fields and the cadence', () => {
    const { container } = renderPage();
    expect(container.querySelector('[data-workspace-wide][data-page]')).not.toBeNull();
    expect(screen.getAllByRole('form', { name: 'com_ui_schedule_new' })).toHaveLength(1);
    expect(screen.getByRole('heading', { name: 'com_ui_schedule' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'com_ui_schedule_frequency' })).toBeInTheDocument();
  });

  it('keeps Create off while fields are empty, and names them when saved by shortcut', async () => {
    const user = userEvent.setup();
    renderPage();
    expect(screen.getAllByRole('button', { name: 'com_ui_create' })[0]).toBeDisabled();
    await user.keyboard('{Control>}s{/Control}');
    expect(await screen.findAllByText('com_ui_field_required')).not.toHaveLength(0);
    expect(mockMutate).not.toHaveBeenCalled();
  });

  it('keeps Save off until a stored schedule changes, then sends only what changed', async () => {
    const user = userEvent.setup();
    renderPage(stored);
    const save = screen.getAllByRole('button', { name: 'com_ui_save' })[0];
    expect(save).toBeDisabled();
    await user.type(screen.getByPlaceholderText('com_ui_schedule_name_placeholder'), ' 2');
    await waitFor(() => expect(save).toBeEnabled());
    await user.click(save);
    await waitFor(() => expect(mockMutate).toHaveBeenCalled());
    expect(mockMutate.mock.calls[0][0]).toEqual({
      id: 'sched-1',
      payload: { name: 'Digest 2', expectedConfigRevision: 3 },
    });
  });

  it('fences the next save on the revision the Enabled switch produced, keeping typed edits', async () => {
    const user = userEvent.setup();
    renderPage(stored);
    const name = screen.getByPlaceholderText('com_ui_schedule_name_placeholder');
    await user.type(name, ' 2');
    await user.click(screen.getByRole('switch', { name: 'com_ui_schedule_enabled' }));
    expect(name).toHaveValue('Digest 2');
    const save = screen.getAllByRole('button', { name: 'com_ui_save' })[0];
    await waitFor(() => expect(save).toBeEnabled());
    await user.click(save);
    await waitFor(() => expect(mockMutate).toHaveBeenCalledTimes(2));
    expect(mockMutate.mock.calls[1][0]).toEqual({
      id: 'sched-1',
      payload: { name: 'Digest 2', expectedConfigRevision: 4 },
    });
  });

  it('takes what the switch response stored for the fields not edited here', async () => {
    const user = userEvent.setup();
    mockToggleChanges = { prompt: 'Changed in another tab' };
    renderPage(stored);
    const name = screen.getByPlaceholderText('com_ui_schedule_name_placeholder');
    await user.type(name, ' 2');
    await user.click(screen.getByRole('switch', { name: 'com_ui_schedule_enabled' }));
    await waitFor(() =>
      expect(screen.getByPlaceholderText('com_ui_schedule_prompt_placeholder')).toHaveValue(
        'Changed in another tab',
      ),
    );
    expect(name).toHaveValue('Digest 2');
  });

  it('keeps the switch revision through a save that only changed the authorization', async () => {
    const user = userEvent.setup();
    mockConsent = true;
    renderPage(stored);
    await user.click(screen.getByRole('switch', { name: 'com_ui_schedule_enabled' }));
    await user.click(screen.getByRole('button', { name: 'authorize' }));
    await user.click(screen.getAllByRole('button', { name: 'com_ui_save' })[0]);
    await waitFor(() => expect(mockConfirm).toHaveBeenCalledTimes(1));
    await user.type(screen.getByPlaceholderText('com_ui_schedule_name_placeholder'), ' 2');
    await user.click(screen.getAllByRole('button', { name: 'com_ui_save' })[0]);
    await waitFor(() =>
      expect(mockMutate).toHaveBeenLastCalledWith({
        id: 'sched-1',
        payload: { name: 'Digest 2', expectedConfigRevision: 4 },
      }),
    );
  });

  it('asks before the MCP recovery link leaves a failed save', async () => {
    const user = userEvent.setup();
    mockOutcomes.push(new Error('mcp'));
    renderPage(stored);
    await user.type(screen.getByPlaceholderText('com_ui_schedule_name_placeholder'), ' 2');
    await user.click(screen.getAllByRole('button', { name: 'com_ui_save' })[0]);
    await user.click((await screen.findAllByRole('button', { name: 'open-agent' }))[0]);
    expect(
      await screen.findByRole('button', { name: 'com_agents_editor_leave_save' }),
    ).toBeInTheDocument();
  });

  it('lets a schedule disabled by the switch save without the project a running one needs', async () => {
    const user = userEvent.setup();
    mockRequireProject = true;
    renderPage(stored);
    await user.click(screen.getByRole('switch', { name: 'com_ui_schedule_enabled' }));
    await user.type(screen.getByPlaceholderText('com_ui_schedule_name_placeholder'), ' 2');
    await user.click(screen.getAllByRole('button', { name: 'com_ui_save' })[0]);
    await waitFor(() =>
      expect(mockMutate).toHaveBeenLastCalledWith(
        expect.objectContaining({ payload: expect.objectContaining({ name: 'Digest 2' }) }),
      ),
    );
  });

  it('refuses the save shortcut while the cadence check fails', async () => {
    const user = userEvent.setup();
    mockMinInterval = 2000;
    renderPage(stored);
    await user.type(screen.getByPlaceholderText('com_ui_schedule_name_placeholder'), ' 2');
    expect(screen.getAllByRole('button', { name: 'com_ui_save' })[0]).toBeDisabled();
    await user.keyboard('{Control>}s{/Control}');
    expect(mockMutate).not.toHaveBeenCalled();
  });

  it('lets a schedule disabled by the switch be renamed below a raised interval floor', async () => {
    const user = userEvent.setup();
    mockMinInterval = 2000;
    renderPage(stored);
    await user.click(screen.getByRole('switch', { name: 'com_ui_schedule_enabled' }));
    await user.type(screen.getByPlaceholderText('com_ui_schedule_name_placeholder'), ' 2');
    await waitFor(() =>
      expect(screen.getAllByRole('button', { name: 'com_ui_save' })[0]).toBeEnabled(),
    );
  });

  it('offers Delete beside Save and the switch for a stored schedule only', () => {
    const { unmount } = renderPage(stored);
    expect(screen.getByRole('button', { name: 'com_ui_delete' })).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: 'com_ui_schedule_enabled' })).toBeChecked();
    unmount();
    renderPage();
    expect(screen.queryByRole('button', { name: 'com_ui_delete' })).not.toBeInTheDocument();
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
  });

  it('is read only without create access', () => {
    mockCanWrite = false;
    renderPage(stored);
    expect(screen.queryAllByRole('button', { name: 'com_ui_save' })).toHaveLength(0);
    expect(screen.queryByRole('button', { name: 'com_ui_create' })).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText('com_ui_schedule_name_placeholder')).toBeDisabled();
    expect(screen.getByRole('switch', { name: 'com_ui_schedule_enabled' })).toBeDisabled();
  });

  it('hides the project field from a role without Chat Projects', () => {
    mockCanUseProjects = false;
    renderPage(stored);
    expect(document.getElementById('schedule-project')?.closest('[hidden]')).not.toBeNull();
  });

  it('keeps the project field for a role with Chat Projects', () => {
    renderPage(stored);
    expect(document.getElementById('schedule-project')?.closest('[hidden]') ?? null).toBeNull();
  });

  it('keeps a required project in view for a role without Chat Projects', () => {
    mockCanUseProjects = false;
    mockRequireProject = true;
    renderPage(stored);
    expect(document.getElementById('schedule-project')?.closest('[hidden]') ?? null).toBeNull();
  });
});
