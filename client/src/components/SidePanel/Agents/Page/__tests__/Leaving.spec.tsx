import { Button } from '@librechat/client';
import { FormProvider, useForm } from 'react-hook-form';
import { createStore, Provider as JotaiProvider } from 'jotai';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { UseFormReturn } from 'react-hook-form';
import type { AgentForm } from '~/common';
import { useAskBeforeLeaving } from '~/components/Workspace/Page/guard';
import { activePanelAtom } from '~/Providers/ActivePanelContext';
import Leaving from '../Leaving';

jest.mock('~/Providers/AgentPanelContext', () => ({
  useAgentPanelContext: () => ({ activePanel: 'builder', setActivePanel: () => undefined }),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

let form: UseFormReturn<AgentForm>;

function Outside({ go }: { go: () => void }) {
  const ask = useAskBeforeLeaving();
  return <Button type="button" aria-label="Add event" onClick={() => ask(go)} />;
}

function Harness({
  go,
  onSaveAndLeave,
}: {
  go: () => void;
  onSaveAndLeave: (leave: () => void) => void;
}) {
  form = useForm<AgentForm>({ defaultValues: { name: 'Research' } as AgentForm });
  return (
    <FormProvider {...form}>
      <Leaving onSaveAndLeave={onSaveAndLeave} />
      <Outside go={go} />
    </FormProvider>
  );
}

function mount(unsaved: boolean) {
  const go = jest.fn();
  const onSaveAndLeave = jest.fn();
  const panels = createStore();
  render(
    <JotaiProvider store={panels}>
      <Harness go={go} onSaveAndLeave={onSaveAndLeave} />
    </JotaiProvider>,
  );
  if (unsaved) {
    act(() => form.setValue('name', 'Renamed', { shouldDirty: true }));
  }
  return { go, onSaveAndLeave, panels };
}

describe('Leaving', () => {
  it('lets a move from outside the builder run at once when nothing is pending', () => {
    const { go } = mount(false);
    fireEvent.click(screen.getByRole('button', { name: 'Add event' }));
    expect(go).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('asks before unsaved agent edits are dropped, and returns to them when told to stay', () => {
    const { go, panels } = mount(true);
    fireEvent.click(screen.getByRole('button', { name: 'Add event' }));
    expect(screen.getByRole('dialog')).toHaveTextContent('com_agents_editor_leave_title');
    expect(go).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'com_agents_editor_leave_keep' }));
    expect(go).not.toHaveBeenCalled();
    expect(panels.get(activePanelAtom)).toBe('agents');
  });

  it('drops the edits and moves on when told to discard them', () => {
    const { go } = mount(true);
    fireEvent.click(screen.getByRole('button', { name: 'Add event' }));
    fireEvent.click(screen.getByRole('button', { name: 'com_agents_editor_leave_discard' }));
    expect(go).toHaveBeenCalledTimes(1);
    expect(form.getValues('name')).toBe('Research');
  });

  it('saves first and moves on only once the save has landed', () => {
    const { go, onSaveAndLeave } = mount(true);
    fireEvent.click(screen.getByRole('button', { name: 'Add event' }));
    fireEvent.click(screen.getByRole('button', { name: 'com_agents_editor_leave_save' }));
    expect(onSaveAndLeave).toHaveBeenCalledTimes(1);
    expect(go).not.toHaveBeenCalled();
    onSaveAndLeave.mock.calls[0][0]();
    expect(go).toHaveBeenCalledTimes(1);
  });
});
