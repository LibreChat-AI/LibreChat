import { FormProvider, useForm } from 'react-hook-form';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { UseFormReturn } from 'react-hook-form';
import type { AgentForm } from '~/common';
import { useAskBeforeLeaving } from '~/components/Workspace/Page/guard';
import { WorkspaceContext } from '~/components/Workspace/presentation';
import Back from '../Back';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

let form: UseFormReturn<AgentForm>;

function Where() {
  return <output data-testid="search">{useLocation().search}</output>;
}

function Harness({ onSaveAndLeave }: { onSaveAndLeave: (leave: () => void) => void }) {
  form = useForm<AgentForm>({ defaultValues: { name: 'Research' } as AgentForm });
  return (
    <FormProvider {...form}>
      <Back name="Research" onSaveAndLeave={onSaveAndLeave} />
      <Where />
    </FormProvider>
  );
}

function mount(unsaved: boolean, onSaveAndLeave = jest.fn()) {
  render(
    <MemoryRouter initialEntries={['/workspace/agents?agent=agent_1']}>
      <WorkspaceContext.Provider value={true}>
        <Harness onSaveAndLeave={onSaveAndLeave} />
      </WorkspaceContext.Provider>
    </MemoryRouter>,
  );
  if (unsaved) {
    act(() => form.setValue('name', 'Renamed', { shouldDirty: true }));
  }
  return onSaveAndLeave;
}

describe('Back', () => {
  it('names the agent and returns to the list when nothing is pending', () => {
    mount(false);
    expect(screen.getByText('Research')).toHaveAttribute('aria-current', 'page');
    fireEvent.click(screen.getByRole('button', { name: 'com_agents_editor_back' }));
    expect(screen.getByTestId('search')).toHaveTextContent('');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('asks before unsaved edits are dropped, and stays when told to', () => {
    mount(true);
    fireEvent.click(screen.getByRole('button', { name: 'com_agents_editor_back' }));
    expect(screen.getByRole('dialog')).toHaveTextContent('com_agents_editor_leave_title');
    expect(screen.getByTestId('search')).toHaveTextContent('?agent=agent_1');

    fireEvent.click(screen.getByRole('button', { name: 'com_agents_editor_leave_keep' }));
    expect(screen.getByTestId('search')).toHaveTextContent('?agent=agent_1');
  });

  it('asks before a starter still on the free line is dropped', () => {
    mount(false);
    act(() => form.setValue('conversation_starter_draft', 'Where is my order?'));
    fireEvent.click(screen.getByRole('button', { name: 'com_agents_editor_back' }));
    expect(screen.getByRole('dialog')).toHaveTextContent('com_agents_editor_leave_title');
  });

  it('leaves at once when the edits are discarded', () => {
    mount(true);
    fireEvent.click(screen.getByRole('button', { name: 'com_agents_editor_back' }));
    fireEvent.click(screen.getByRole('button', { name: 'com_agents_editor_leave_discard' }));
    expect(screen.getByTestId('search')).toHaveTextContent('');
  });

  it('saves first and leaves only once the save has landed', () => {
    const onSaveAndLeave = mount(true);
    fireEvent.click(screen.getByRole('button', { name: 'com_agents_editor_back' }));
    fireEvent.click(screen.getByRole('button', { name: 'com_agents_editor_leave_save' }));
    expect(onSaveAndLeave).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('search')).toHaveTextContent('?agent=agent_1');

    const leave = onSaveAndLeave.mock.calls[0][0] as () => void;
    act(() => leave());
    expect(screen.getByTestId('search')).toHaveTextContent('');
  });

  it('restores only after the edited draft has been saved as a version', () => {
    const history = ['Original'];
    let finish: (() => void) | undefined;
    function Restore() {
      const ask = useAskBeforeLeaving('restore');
      return <button onClick={() => ask(() => history.push(history[0]))}>{'Restore'}</button>;
    }
    render(
      <MemoryRouter>
        <WorkspaceContext.Provider value={true}>
          <Harness
            onSaveAndLeave={(restore) => {
              finish = () => {
                history.push(form.getValues('name') ?? '');
                restore();
              };
            }}
          />
          <Restore />
        </WorkspaceContext.Provider>
      </MemoryRouter>,
    );
    act(() => form.setValue('name', 'Draft', { shouldDirty: true }));
    fireEvent.click(screen.getByText('Restore'));
    expect(screen.getByRole('dialog')).toHaveTextContent('com_agents_editor_restore_title');
    fireEvent.click(screen.getByText('com_agents_editor_restore_save'));
    expect(history).toEqual(['Original']);
    act(() => finish?.());
    expect(history).toEqual(['Original', 'Draft', 'Original']);
  });

  it('lets the browser ask before a reload drops unsaved edits', () => {
    mount(true);
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  });
});
