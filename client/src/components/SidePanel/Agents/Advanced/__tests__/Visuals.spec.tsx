import '@testing-library/jest-dom';
import userEvent from '@testing-library/user-event';
import { render, screen } from '@testing-library/react';
import { FormProvider, useForm } from 'react-hook-form';
import { AgentCapabilities } from 'librechat-data-provider';
import type { UseFormReturn } from 'react-hook-form';
import type { AgentForm } from '~/common';
import Visuals from '../Visuals';

let capabilities: AgentCapabilities[] = [];
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useGetAgentsConfig: () => ({ agentsConfig: { capabilities } }),
}));

function setup(defaultValues: Partial<AgentForm> = {}) {
  const form: { current?: UseFormReturn<AgentForm> } = {};
  function Wrapper() {
    const methods = useForm<AgentForm>({ defaultValues });
    form.current = methods;
    return (
      <FormProvider {...methods}>
        <Visuals />
      </FormProvider>
    );
  }
  render(<Wrapper />);
  return form;
}

describe('Visuals', () => {
  beforeEach(() => {
    capabilities = [AgentCapabilities.visuals];
  });

  it('is on for an agent without the setting, and changes nothing by that', () => {
    const form = setup();
    expect(screen.getByRole('switch')).toBeChecked();
    expect(form.current?.formState.isDirty).toBe(false);
  });

  it('is turned off by the owner, and on again', async () => {
    const form = setup();
    await userEvent.click(screen.getByRole('switch'));
    expect(form.current?.getValues('visuals')).toBe(false);
    await userEvent.click(screen.getByRole('switch'));
    expect(form.current?.getValues('visuals')).toBe(true);
  });

  it('is not shown where the deployment has turned visuals off', () => {
    capabilities = [];
    setup({ visuals: false });
    expect(screen.queryByRole('switch')).toBeNull();
  });
});
