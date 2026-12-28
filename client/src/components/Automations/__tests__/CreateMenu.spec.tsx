import { fireEvent, render, screen } from '@testing-library/react';
import type { ComponentProps } from 'react';
import CreateMenu from '../CreateMenu';

jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));

const setup = (props: Partial<ComponentProps<typeof CreateMenu>> = {}) => {
  const onPick = jest.fn();
  render(
    <CreateMenu
      canSchedule
      atScheduleLimit={false}
      canEvents={false}
      canSetup={false}
      connections={[]}
      onPick={onPick}
      onConnect={jest.fn()}
      {...props}
    />,
  );
  fireEvent.click(screen.getByRole('button', { name: 'com_ui_automations_new' }));
  return onPick;
};

it('starts a schedule at once when nothing else can be created', () => {
  expect(setup()).toHaveBeenCalledWith('schedule');
  expect(screen.queryByRole('menu')).not.toBeInTheDocument();
});

it('opens the menu at the schedule limit, where the entry says why it is held back', async () => {
  expect(setup({ atScheduleLimit: true })).not.toHaveBeenCalled();
  expect(
    await screen.findByRole('menuitem', { name: 'com_ui_automations_schedule_limit' }),
  ).toHaveAttribute('aria-disabled', 'true');
});
