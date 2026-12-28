import userEvent from '@testing-library/user-event';
import { fireEvent, render, screen } from '@testing-library/react';
import type { TSchedule } from 'librechat-data-provider';
import type { MissingStep } from '~/components/SidePanel/Schedules/useMissingServers';
import Fix from '../Fix';

const mockConnect = jest.fn();
const mockConfigure = jest.fn();
const mockRunNow = jest.fn();
const mockToggle = jest.fn();
let mockBusy = false;

jest.mock('~/hooks/MCP/useMCPRefresh', () => ({ useMCPRefresh: jest.fn() }));
jest.mock('~/components/MCP/MCPConfigDialog', () => ({ __esModule: true, default: () => null }));
jest.mock('~/components/SidePanel/Schedules/actions', () => ({
  __esModule: true,
  default: () => ({ runNow: mockRunNow, toggle: mockToggle, running: false, toggling: false }),
}));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useMCPServerManager: () => ({
    initializeServer: mockConnect,
    isInitializing: () => mockBusy,
    getServerStatusIconProps: (server: string) => ({
      onConfigClick: () => mockConfigure(server),
    }),
    getConfigDialogProps: () => null,
  }),
}));

function show(step: MissingStep) {
  const onActed = jest.fn();
  render(
    <Fix
      schedule={{ id: 's1', name: 'Daily check' } as TSchedule}
      missing={{ server: 'clickstack', name: 'ClickStack', step }}
      step={step}
      onActed={onActed}
    />,
  );
  return onActed;
}

beforeEach(() => {
  jest.resetAllMocks();
  mockBusy = false;
});

it('signs in to the server from the list', async () => {
  const onActed = show({ kind: 'connect', label: 'com_ui_mcp_sign_in' });
  await userEvent.click(screen.getByRole('button', { name: 'ClickStack: com_ui_mcp_sign_in' }));
  expect(mockConnect).toHaveBeenCalledWith('clickstack');
  expect(onActed).toHaveBeenCalledWith('clickstack');
});

it('opens the server settings', async () => {
  const onActed = show({ kind: 'configure', label: 'com_ui_schedule_mcp_set_up' });
  await userEvent.click(screen.getByRole('button'));
  expect(mockConfigure).toHaveBeenCalledWith('clickstack');
  expect(onActed).toHaveBeenCalledWith('clickstack');
});

it('makes up for the run, or turns the schedule back on, without touching the server', async () => {
  const onActed = show({ kind: 'run', label: 'com_ui_schedule_mcp_run_again' });
  await userEvent.click(
    screen.getByRole('button', { name: 'Daily check: com_ui_schedule_mcp_run_again' }),
  );
  expect(mockRunNow).toHaveBeenCalled();
  show({ kind: 'enable', label: 'com_ui_automations_turn_on' });
  await userEvent.click(
    screen.getByRole('button', { name: 'Daily check: com_ui_automations_turn_on' }),
  );
  expect(mockToggle).toHaveBeenCalledWith(true);
  expect(mockConnect).not.toHaveBeenCalled();
  expect(onActed).not.toHaveBeenCalled();
});

it('cannot be pressed twice while it connects', () => {
  mockBusy = true;
  show({ kind: 'connect', label: 'com_ui_mcp_sign_in' });
  expect(screen.getByRole('button')).toBeDisabled();
  expect(screen.getByRole('button')).toHaveAttribute('aria-busy', 'true');
});

it('does not offer a run again once it started, until the last run changes', () => {
  mockRunNow.mockImplementation((onStarted: () => void) => onStarted());
  const step: MissingStep = { kind: 'run', label: 'com_ui_schedule_mcp_run_again' };
  const at = (firedAt: string) => (
    <Fix
      schedule={
        { id: 's1', name: 'Daily check', lastRun: { status: 'success', firedAt } } as TSchedule
      }
      missing={{ server: 'clickstack', name: 'ClickStack', step }}
      step={step}
      onActed={jest.fn()}
    />
  );
  const { rerender } = render(at('2026-12-26T09:00:00Z'));
  fireEvent.click(screen.getByRole('button'));
  expect(mockRunNow).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole('button')).not.toBeInTheDocument();
  rerender(at('2026-12-26T10:00:00Z'));
  expect(screen.getByRole('button')).toBeInTheDocument();
});
