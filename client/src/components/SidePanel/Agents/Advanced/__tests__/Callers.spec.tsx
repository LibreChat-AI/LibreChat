import '@testing-library/jest-dom';
import userEvent from '@testing-library/user-event';
import { render, screen } from '@testing-library/react';
import { FormProvider, useForm } from 'react-hook-form';
import type { UseFormReturn } from 'react-hook-form';
import type { AgentForm } from '~/common';
import Callers from '../Callers';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

function setup(defaultValues: Partial<AgentForm> = {}) {
  const form: { current?: UseFormReturn<AgentForm> } = {};
  function Wrapper() {
    const methods = useForm<AgentForm>({ defaultValues });
    form.current = methods;
    return (
      <FormProvider {...methods}>
        <Callers />
      </FormProvider>
    );
  }
  render(<Wrapper />);
  const [parameters, instructions] = screen.getAllByRole('switch');
  return { form, parameters, instructions };
}

describe('Callers', () => {
  it('shows both as allowed for an agent without the settings, and changes nothing by that', () => {
    const { form, parameters, instructions } = setup();
    expect(screen.getByRole('group', { name: 'com_ui_agent_callers' })).toBeInTheDocument();
    expect(parameters).toBeChecked();
    expect(instructions).toBeChecked();
    expect(form.current?.getValues()).not.toHaveProperty('allow_parameter_overrides', true);
    expect(form.current?.formState.isDirty).toBe(false);
  });

  it('switches each one on its own', async () => {
    const { form, parameters, instructions } = setup({ allow_caller_instructions: false });
    expect(instructions).not.toBeChecked();
    await userEvent.click(parameters);
    expect(form.current?.getValues('allow_parameter_overrides')).toBe(false);
    expect(form.current?.getValues('allow_caller_instructions')).toBe(false);
    await userEvent.click(instructions);
    expect(form.current?.getValues('allow_caller_instructions')).toBe(true);
  });
});
