import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ToastProvider } from '@librechat/client';
import OfflineObo from '../OfflineObo';

const mockAuthorizeMutate = jest.fn();
const mockRevokeMutate = jest.fn();
let mockTargets = [
  {
    server: 'Graph',
    url: 'https://mcp.example.test/graph',
    scopes: 'api://graph/.default',
    binding: 'a'.repeat(64),
    enrolled: false,
  },
];

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

jest.mock('~/data-provider/Schedules/obo', () => ({
  useScheduledObo: () => ({ data: { targets: mockTargets } }),
  useScheduledOboMutations: () => ({
    authorize: { mutate: mockAuthorizeMutate, isLoading: false },
    revoke: { mutate: mockRevokeMutate, isLoading: false },
  }),
}));

describe('OfflineObo', () => {
  beforeEach(() => {
    mockAuthorizeMutate.mockClear();
    mockRevokeMutate.mockClear();
    mockTargets = [
      {
        server: 'Graph',
        url: 'https://mcp.example.test/graph',
        scopes: 'api://graph/.default',
        binding: 'a'.repeat(64),
        enrolled: false,
      },
    ];
  });

  it('renders nothing when the schedule has no authorizable OBO servers', () => {
    mockTargets = [];
    const { container } = render(
      <ToastProvider>
        <OfflineObo scheduleId="sched-1" canWrite />
      </ToastProvider>,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('shows the preview and authorizes the exact previewed target', async () => {
    render(
      <ToastProvider>
        <OfflineObo scheduleId="sched-1" canWrite />
      </ToastProvider>,
    );
    expect(screen.getByText('Graph')).toBeInTheDocument();
    expect(screen.getByText('https://mcp.example.test/graph')).toBeInTheDocument();
    expect(screen.getByText('api://graph/.default')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'com_ui_schedule_obo_revoke' })).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: 'com_ui_schedule_obo_authorize' }));
    expect(mockAuthorizeMutate).toHaveBeenCalledWith(mockTargets[0], expect.any(Object));
  });

  it('offers revocation for an already enrolled server and hides controls for viewers', async () => {
    mockTargets = [{ ...mockTargets[0], enrolled: true }];
    const { rerender } = render(
      <ToastProvider>
        <OfflineObo scheduleId="sched-1" canWrite />
      </ToastProvider>,
    );
    expect(screen.getByText('com_ui_schedule_obo_enrolled')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_schedule_obo_revoke' }));
    expect(mockRevokeMutate).toHaveBeenCalledWith('Graph', expect.any(Object));

    rerender(
      <ToastProvider>
        <OfflineObo scheduleId="sched-1" canWrite={false} />
      </ToastProvider>,
    );
    expect(screen.queryByRole('button')).toBeNull();
  });
});
