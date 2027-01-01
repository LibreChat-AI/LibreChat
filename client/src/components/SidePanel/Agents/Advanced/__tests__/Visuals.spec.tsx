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

let customVisuals: object | undefined;
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: { customVisuals } }),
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
    customVisuals = undefined;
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

  it('has a switch of its own for the visuals that the agent draws itself', async () => {
    customVisuals = {};
    const form = setup();
    const own = screen.getByRole('switch', { name: 'com_ui_agent_custom_visuals' });
    expect(own).toBeChecked();
    await userEvent.click(own);
    expect(form.current?.getValues('custom_visuals')).toBe(false);
    expect(form.current?.getValues('visuals')).toBeUndefined();
  });

  it('does not show that one where the server has no address to draw on', () => {
    capabilities = [AgentCapabilities.visuals, AgentCapabilities.custom_visuals];
    setup();
    expect(screen.getAllByRole('switch')).toHaveLength(1);
  });
});
