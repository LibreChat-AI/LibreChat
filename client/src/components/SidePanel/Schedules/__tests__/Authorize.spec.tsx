import { dataService } from 'librechat-data-provider';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import Authorize from '../Authorize';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      getScheduleMCPOffer: jest.fn(),
      getScheduleMCPConsent: jest.fn(),
    },
  };
});

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

function mount(props: { creating?: boolean; scheduleId?: string }) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });
  return render(
    <QueryClientProvider client={client}>
      <Authorize agentId="agent-1" onChange={jest.fn()} {...props} />
    </QueryClientProvider>,
  );
}

describe('Authorize', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
  });

  it('shows the create-first quiet hint below the error card only when creating a new schedule', async () => {
    jest.spyOn(dataService, 'getScheduleMCPOffer').mockRejectedValue(new Error('unavailable'));
    jest.spyOn(dataService, 'getScheduleMCPConsent').mockRejectedValue(new Error('unavailable'));

    const created = mount({ creating: true });
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'com_ui_schedule_authorize_unavailable',
    );
    expect(screen.getByText('com_ui_schedule_authorize_unavailable_hint')).toBeInTheDocument();
    created.unmount();

    const editedSameAgent = mount({ creating: false, scheduleId: 'sched-1' });
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'com_ui_schedule_authorize_unavailable',
    );
    expect(screen.queryByText('com_ui_schedule_authorize_unavailable_hint')).toBeNull();
    editedSameAgent.unmount();

    /* Editing an existing schedule and picking another agent omits scheduleId but is still not creating. */
    const editedOtherAgent = mount({ creating: false });
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'com_ui_schedule_authorize_unavailable',
    );
    expect(screen.queryByText('com_ui_schedule_authorize_unavailable_hint')).toBeNull();
    editedOtherAgent.unmount();
  });
});
