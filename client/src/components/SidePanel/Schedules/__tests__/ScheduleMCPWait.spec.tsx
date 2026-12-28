import userEvent from '@testing-library/user-event';
import { render, screen } from '@testing-library/react';
import type { TScheduleMCPWait } from 'librechat-data-provider';
import ScheduleMCPWait from '../ScheduleMCPWait';

jest.mock('~/hooks', () => ({
  useClockFormat: () => true,
  useLocalize: () => (key: string, values?: Record<string, string>) =>
    values == null ? key : `${key} ${Object.values(values).join(' ')}`,
}));
jest.mock('~/data-provider', () => ({
  useMCPServersQuery: () => ({ data: { clickstack: { title: 'ClickStack' } } }),
}));

const wait: TScheduleMCPWait = { servers: ['clickstack'], until: '2026-12-25T14:05:00Z' };

function show(over: Partial<TScheduleMCPWait> = {}, strict = false, canDecide = true) {
  const onDecide = jest.fn();
  render(
    <ScheduleMCPWait
      wait={{ ...wait, ...over }}
      strict={strict}
      busy={false}
      onDecide={canDecide ? onDecide : undefined}
    />,
  );
  return onDecide;
}

it('says until when it tries, and lets the owner end the wait either way', async () => {
  const onDecide = show();
  expect(screen.getByRole('status')).toHaveTextContent(/com_ui_schedule_wait_run ClickStack .*05/);
  await userEvent.click(screen.getByRole('button', { name: 'com_ui_schedule_wait_run_now' }));
  await userEvent.click(screen.getByRole('button', { name: 'com_ui_schedule_wait_skip_now' }));
  expect(onDecide.mock.calls).toEqual([['run'], ['skip']]);
});

it('says a schedule set to skip will be skipped', () => {
  show({}, true);
  expect(screen.getByRole('status')).toHaveTextContent('com_ui_schedule_wait_skip ClickStack');
});

it('names the choice until it is carried out, and asks no viewer', () => {
  show({ decision: 'skip' });
  expect(screen.getByRole('status')).toHaveTextContent('com_ui_schedule_wait_skipping');
  expect(screen.queryByRole('button')).toBeNull();
  show({}, false, false);
  expect(screen.queryByRole('button')).toBeNull();
});
