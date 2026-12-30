import '@testing-library/jest-dom';
import { FormProvider, useForm } from 'react-hook-form';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { TAgentsEndpoint } from 'librechat-data-provider';
import type { UseFormReturn } from 'react-hook-form';
import type { AgentForm } from '~/common';
import { WorkspaceContext } from '~/components/Workspace/presentation';
import { hasUnsavedEdits } from '../../Page/unsaved';
import MaxAgentSteps from '../MaxAgentSteps';

let mockAgentsConfig: Partial<TAgentsEndpoint> | undefined;

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

jest.mock('~/Providers', () => ({
  useAgentPanelContext: () => ({ agentsConfig: mockAgentsConfig }),
}));

function setup({
  config,
  defaultValues = {},
  workspace = false,
  onSubmit,
}: {
  config?: Partial<TAgentsEndpoint>;
  defaultValues?: Partial<AgentForm>;
  workspace?: boolean;
  onSubmit?: (data: AgentForm) => void;
} = {}) {
  mockAgentsConfig = config;
  const form: { current?: UseFormReturn<AgentForm> } = {};

  function Harness() {
    const methods = useForm<AgentForm>({ defaultValues });
    form.current = methods;
    return (
      <WorkspaceContext.Provider value={workspace}>
        <FormProvider {...methods}>
          <form onSubmit={methods.handleSubmit((data) => onSubmit?.(data))}>
            <input aria-label="Name" {...methods.register('name')} />
            <MaxAgentSteps />
            <button type="submit">{'Save'}</button>
          </form>
        </FormProvider>
      </WorkspaceContext.Provider>
    );
  }

  render(<Harness />);
  return {
    form,
    field: screen.getByRole('spinbutton', { name: 'com_ui_agent_recursion_limit' }),
    increase: screen.getByRole('button', { name: 'Increase' }),
    decrease: screen.getByRole('button', { name: 'Decrease' }),
  };
}

describe('MaxAgentSteps', () => {
  afterEach(() => {
    cleanup();
    mockAgentsConfig = undefined;
  });

  it('caps stepping and typed input at maxRecursionLimit across page and panel, and ignores missing or invalid limits', () => {
    // Start value below max on the agent page
    const pageBelow = setup({
      workspace: true,
      config: { recursionLimit: 24, maxRecursionLimit: 25 },
    });
    fireEvent.click(pageBelow.increase);
    expect(pageBelow.field).toHaveValue('25');
    expect(pageBelow.increase).toBeDisabled();
    fireEvent.keyDown(pageBelow.field, { key: 'ArrowUp' });
    expect(pageBelow.field).toHaveValue('25');

    fireEvent.change(pageBelow.field, { target: { value: '99' } });
    fireEvent.blur(pageBelow.field);
    expect(pageBelow.field).toHaveValue('25');
    expect(pageBelow.form.current?.getValues('recursion_limit')).toBe(25);
    expect(pageBelow.increase).toBeDisabled();
    cleanup();

    // Start value at max in the side panel
    const panelAt = setup({
      workspace: false,
      config: { recursionLimit: 25, maxRecursionLimit: 25 },
    });
    fireEvent.click(panelAt.increase);
    expect(panelAt.field).toHaveValue('25');
    expect(panelAt.increase).toBeDisabled();
    cleanup();

    // Start value above max in the side panel: stepping up stops at max, stepping down starts from it
    const panelAboveUp = setup({
      workspace: false,
      config: { recursionLimit: 50, maxRecursionLimit: 25 },
    });
    fireEvent.click(panelAboveUp.increase);
    expect(panelAboveUp.field).toHaveValue('25');
    expect(panelAboveUp.increase).toBeDisabled();
    cleanup();

    const panelAboveDown = setup({
      workspace: false,
      config: { recursionLimit: 50, maxRecursionLimit: 25 },
    });
    fireEvent.click(panelAboveDown.decrease);
    expect(panelAboveDown.field).toHaveValue('24');
    fireEvent.click(panelAboveDown.increase);
    expect(panelAboveDown.field).toHaveValue('25');
    expect(panelAboveDown.increase).toBeDisabled();
    cleanup();

    // Missing, zero, negative, fractional, or non-numeric max leaves the upper bound unset
    for (const badMax of [undefined, 0, -5, 2.5, Number.NaN, '30' as unknown as number]) {
      const unbounded = setup({
        workspace: true,
        config: { maxRecursionLimit: badMax },
      });
      expect(unbounded.field).not.toHaveAttribute('aria-valuemax');
      fireEvent.click(unbounded.increase);
      expect(unbounded.field).toHaveValue('51');
      expect(unbounded.increase).toBeEnabled();
      cleanup();
    }
  });

  it('keeps a stored limit above a lowered maximum unchanged and clean on open and when saving another field', async () => {
    const onSubmit = jest.fn();
    const { form, field, increase } = setup({
      workspace: true,
      config: { maxRecursionLimit: 25 },
      defaultValues: { name: 'Helper', recursion_limit: 80 },
      onSubmit,
    });

    expect(field).toHaveValue('80');
    expect(increase).toBeDisabled();
    expect(form.current?.formState.isDirty).toBe(false);
    expect(
      hasUnsavedEdits(
        form.current?.formState.dirtyFields,
        form.current?.getValues() ?? {},
        form.current?.formState.defaultValues,
      ),
    ).toBe(false);

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Updated Helper' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await screen.findByDisplayValue('Updated Helper');
    expect(form.current?.formState.dirtyFields).not.toHaveProperty('recursion_limit');
    expect(form.current?.getValues('recursion_limit')).toBe(80);
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Updated Helper', recursion_limit: 80 }),
    );
  });
});
