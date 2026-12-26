import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { render, screen } from '@testing-library/react';
import { createStore, Provider as JotaiProvider } from 'jotai';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TSchedule } from 'librechat-data-provider';
import SchedulePanelEditor from '~/components/Automations/SchedulePanelEditor';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useAuthContext: () => ({ isAuthenticated: true }),
  useHasAccess: () => false,
  useClockFormat: () => true,
  useWeekStart: () => 0,
  useProjectsAccess: () => ({ canUse: false, canCreate: false, loaded: true }),
}));
jest.mock('~/Providers', () => ({
  useAgentsMapContext: () => ({ root: { name: 'Root' } }),
  useLiveAnnouncer: () => ({ announcePolite: jest.fn(), announceAssertive: jest.fn() }),
}));
jest.mock('~/hooks/Agents/useAgentsMap', () => ({
  __esModule: true,
  default: () => ({ root: { name: 'Root' } }),
}));
jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en-US' } }),
  Trans: () => null,
}));
jest.mock('~/data-provider', () => ({
  ...jest.requireActual('~/data-provider'),
  useSchedulesQuery: () => ({ data: { schedules: [], limits: { mcpConsent: false } } }),
  useScheduleRunsQuery: () => ({ data: { runs: [] }, isLoading: false, isError: false }),
  useGetAgentByIdQuery: () => ({}),
  useCreateScheduleMutation: () => ({ mutate: jest.fn(), isLoading: false, reset: jest.fn() }),
  useUpdateScheduleMutation: () => ({ mutate: jest.fn(), isLoading: false, reset: jest.fn() }),
  useDeleteScheduleMutation: () => ({ mutate: jest.fn(), isLoading: false }),
  useDecideScheduleWaitMutation: () => ({ mutate: jest.fn(), isLoading: false }),
  useRunScheduleNowMutation: () => ({ mutate: jest.fn(), isLoading: false }),
  useScheduleMCPConsentMutations: () => ({
    confirm: { mutate: jest.fn(), isLoading: false },
    revoke: { mutate: jest.fn(), isLoading: false },
  }),
}));
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  dataService: {
    ...jest.requireActual('librechat-data-provider').dataService,
    getScheduleRuns: jest.fn().mockResolvedValue({ runs: [], hasMore: false }),
  },
}));
jest.mock('../Consent', () => ({
  __esModule: true,
  default: ({ canConfirm }: { canConfirm: boolean }) => (
    <div data-testid="consent-inspection">{String(canConfirm)}</div>
  ),
}));

const schedule: TSchedule = {
  id: 'schedule',
  user: 'owner',
  name: 'Digest',
  prompt: 'Read',
  agent_id: 'root',
  cadence: { frequency: 'daily', hour: 8, minute: 0 },
  timezone: 'UTC',
  target: 'new',
  enabled: false,
  runCount: 0,
  failureCount: 0,
  createdAt: '',
  updatedAt: '',
};

it.each([false, true])(
  'keeps MCP consent inspection after CREATE removal, feature disabled=%s',
  async (disabled) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const store = createStore();
    render(
      <QueryClientProvider client={client}>
        <JotaiProvider store={store}>
          <MemoryRouter>
            <SchedulePanelEditor
              schedule={{ ...schedule, hasMCPConsent: disabled }}
              consentEnabled={!disabled}
              onBack={jest.fn()}
              onDeleted={jest.fn()}
            />
          </MemoryRouter>
        </JotaiProvider>
      </QueryClientProvider>,
    );
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_schedule_consent_title' }));
    expect(screen.getByTestId('consent-inspection')).toHaveTextContent('false');
    expect(
      screen.queryByRole('button', { name: 'com_ui_schedule_run_now' }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole('switch', { name: 'com_ui_schedule_enabled' })).toBeDisabled();
  },
);
