import '@testing-library/jest-dom';
import userEvent from '@testing-library/user-event';
import { render, screen } from '@testing-library/react';
import Create from '../Create';

let mockScheduleProps: Record<string, unknown> | undefined;
let mockEventProps: Record<string, unknown> | undefined;

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useHasAccess: () => true,
}));
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: { interface: { schedules: true } } }),
  useSchedulesQuery: () => ({ data: { schedules: [], limits: { maxPerUser: 10 } } }),
}));
jest.mock('~/data-provider/Events', () => ({
  useEventConnections: () => ({
    data: [{ id: 'conn_1', provider: 'github', account: 'acme', status: 'active' }],
  }),
  useAllEventSubscriptions: () => ({ data: { actors: ['write'], placeholders: true } }),
}));
jest.mock('~/components/SidePanel/Schedules/ScheduleDialog', () => ({
  __esModule: true,
  default: (props: Record<string, unknown>) => {
    mockScheduleProps = props;
    return <div data-testid="schedule-dialog" />;
  },
}));
jest.mock('~/components/SidePanel/Agents/Events/EventDialog', () => ({
  __esModule: true,
  default: (props: Record<string, unknown>) => {
    mockEventProps = props;
    return <div data-testid="event-dialog" />;
  },
}));

beforeEach(() => {
  mockScheduleProps = undefined;
  mockEventProps = undefined;
});

describe('New automation from one agent', () => {
  it('opens a subscription on that agent without asking for one', async () => {
    render(<Create agents={[]} agent="agent-1" compact={true} />);
    await userEvent.click(screen.getByTestId('automations-new'));
    await userEvent.click(
      await screen.findByRole('menuitem', { name: 'com_ui_events_provider_github' }),
    );
    expect(screen.getByTestId('event-dialog')).toBeInTheDocument();
    expect(screen.queryByText('com_ui_automations_pick_agent')).not.toBeInTheDocument();
    expect(mockEventProps).toMatchObject({ agentId: 'agent-1' });
  });

  it('opens a schedule that starts on that agent', async () => {
    render(<Create agents={[]} agent="agent-1" compact={true} />);
    await userEvent.click(screen.getByTestId('automations-new'));
    await userEvent.click(
      await screen.findByRole('menuitem', { name: 'com_ui_automations_trigger_schedule' }),
    );
    expect(mockScheduleProps).toMatchObject({ agentId: 'agent-1' });
  });

  it('makes the next automation on the agent switched to while it stayed mounted', async () => {
    const { rerender } = render(<Create agents={[]} agent="agent-1" compact={true} />);
    rerender(<Create agents={[]} agent="agent-2" compact={true} />);
    await userEvent.click(screen.getByTestId('automations-new'));
    await userEvent.click(
      await screen.findByRole('menuitem', { name: 'com_ui_events_provider_github' }),
    );
    expect(mockEventProps).toMatchObject({ agentId: 'agent-2' });

    await userEvent.keyboard('{Escape}');
    rerender(<Create agents={[]} agent="agent-3" compact={true} />);
    await userEvent.click(screen.getByTestId('automations-new'));
    await userEvent.click(
      await screen.findByRole('menuitem', { name: 'com_ui_automations_trigger_schedule' }),
    );
    expect(mockScheduleProps).toMatchObject({ agentId: 'agent-3' });
  });

  it('asks for an agent where none was given', async () => {
    render(<Create agents={[{ id: 'agent-2', name: 'Review agent' }]} />);
    await userEvent.click(screen.getByTestId('automations-new'));
    await userEvent.click(
      await screen.findByRole('menuitem', { name: 'com_ui_events_provider_github' }),
    );
    expect(screen.queryByTestId('event-dialog')).not.toBeInTheDocument();
    expect(mockEventProps).toBeUndefined();
  });
});
