import { useAtomValue } from 'jotai';
import userEvent from '@testing-library/user-event';
import { act, render, screen } from '@testing-library/react';
import { leaveGuardAtom } from '../guard';
import Back from '../Back';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

jest.mock('~/components/Workspace/presentation', () => ({
  WorkspaceSearch: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

let guard: ((go: () => void) => void) | null = null;
function ReadGuard() {
  guard = useAtomValue(leaveGuardAtom);
  return null;
}

function mount(unsaved: boolean) {
  const onLeave = jest.fn();
  const onSaveAndLeave = jest.fn();
  render(
    <>
      <Back
        parent="Schedules"
        backLabel="Back to schedules"
        name="Digest"
        unsaved={unsaved}
        onLeave={onLeave}
        onSaveAndLeave={onSaveAndLeave}
      />
      <ReadGuard />
    </>,
  );
  return { onLeave, onSaveAndLeave };
}

describe('Back leave guard', () => {
  beforeEach(() => {
    guard = null;
  });

  it('registers nothing while there is nothing to lose', () => {
    mount(false);
    expect(guard).toBeNull();
  });

  it('asks before a move from outside the editor, and makes that move on discard', async () => {
    const { onLeave } = mount(true);
    const go = jest.fn();
    act(() => guard?.(go));
    await userEvent.click(
      await screen.findByRole('button', { name: 'com_agents_editor_leave_discard' }),
    );
    expect(go).toHaveBeenCalledTimes(1);
    expect(onLeave).not.toHaveBeenCalled();
  });

  it('saves first and hands the outside move to the save', async () => {
    const { onSaveAndLeave } = mount(true);
    const go = jest.fn();
    act(() => guard?.(go));
    await userEvent.click(
      await screen.findByRole('button', { name: 'com_agents_editor_leave_save' }),
    );
    expect(onSaveAndLeave).toHaveBeenCalledWith(go);
  });

  it('leaves for the list from its own button', async () => {
    const { onLeave } = mount(true);
    await userEvent.click(screen.getByRole('button', { name: 'Back to schedules' }));
    await userEvent.click(
      await screen.findByRole('button', { name: 'com_agents_editor_leave_discard' }),
    );
    expect(onLeave).toHaveBeenCalledTimes(1);
  });
});
