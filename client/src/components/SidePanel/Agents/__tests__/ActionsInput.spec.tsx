import userEvent from '@testing-library/user-event';
import { AuthTypeEnum } from 'librechat-data-provider';
import { render, screen } from '@testing-library/react';
import { useForm, FormProvider } from 'react-hook-form';
import type { Action } from 'librechat-data-provider';
import type { ActionAuthForm } from '~/common';
import ActionsInput from '../ActionsInput';

const mockMutate = jest.fn();

jest.mock('~/data-provider', () => ({
  useUpdateAgentAction: () => ({ mutate: mockMutate, isLoading: false }),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

jest.mock('~/components/SidePanel/Agents/ActionCallback', () => ({
  __esModule: true,
  default: () => null,
}));

jest.mock('../ActionsTable', () => ({
  columns: [],
  ActionsTable: () => null,
  ActionsTableSkeleton: () => null,
}));

const createSpec = (url: string) =>
  JSON.stringify({
    openapi: '3.0.0',
    info: { title: 'Status', version: '1.0.0' },
    servers: [{ url }],
    paths: {
      '/status': {
        get: { operationId: 'getStatus', responses: { '200': { description: 'OK' } } },
      },
    },
  });

function Form({ url }: { url: string }) {
  const methods = useForm<ActionAuthForm>({
    defaultValues: { type: AuthTypeEnum.None, saved_auth_fields: false },
  });
  const action = {
    action_id: 'action-1',
    metadata: { raw_spec: createSpec(url) },
  } as Action;

  return (
    <FormProvider {...methods}>
      <ActionsInput action={action} agent_id="agent-1" setAction={jest.fn()} />
    </FormProvider>
  );
}

describe('ActionsInput', () => {
  beforeEach(() => {
    mockMutate.mockClear();
  });

  it.each([
    ['http://192.168.1.10:8080/v1', 'http://192.168.1.10:8080'],
    ['https://api.example.com:8443', 'https://api.example.com:8443'],
    ['https://api.example.com:443', 'https://api.example.com'],
    ['https://api.example.com/v1', 'https://api.example.com'],
  ])('saves the origin of %s as the action domain', async (url, domain) => {
    render(<Form url={url} />);

    await userEvent.click(screen.getByRole('button', { name: 'com_ui_update' }));

    expect(mockMutate).toHaveBeenCalledTimes(1);
    expect(mockMutate.mock.calls[0][0].metadata.domain).toBe(domain);
  });
});
