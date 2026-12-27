import { useState } from 'react';
import { AuthTypeEnum } from 'librechat-data-provider';
import { useForm, FormProvider } from 'react-hook-form';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { Action } from 'librechat-data-provider';
import type { ActionAuthForm } from '~/common';
import ActionsInput from '../ActionsInput';

const mockUpdateAction = jest.fn();
let mockSaving = false;

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useCopyToClipboard: () => jest.fn(),
}));

jest.mock('~/data-provider', () => ({
  useUpdateAgentAction: () => ({ mutate: mockUpdateAction, isLoading: mockSaving }),
}));

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: jest.fn() }),
}));

const spec = (host: string, operationId: string) =>
  JSON.stringify({
    openapi: '3.0.0',
    info: { title: 'Spec', version: '1.0.0' },
    servers: [{ url: `https://${host}` }],
    paths: { '/items': { get: { operationId, summary: operationId, responses: {} } } },
  });

const saved: Action = {
  action_id: 'action-1',
  metadata: { raw_spec: spec('alpha.example.com', 'listAlpha') },
} as Action;

function Harness() {
  const [action, setAction] = useState<Action | undefined>(() => ({
    ...saved,
    metadata: { ...saved.metadata },
  }));
  const methods = useForm<ActionAuthForm>({ defaultValues: { type: AuthTypeEnum.None } });
  return (
    <FormProvider {...methods}>
      <ActionsInput action={action} setAction={setAction} agent_id="agent-1" />
    </FormProvider>
  );
}

const paste = (value: string) =>
  fireEvent.change(screen.getByLabelText('com_ui_schema'), { target: { value } });

const update = async () => {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_update' }));
  });
};

describe('ActionsInput', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    mockUpdateAction.mockClear();
    mockSaving = false;
  });

  afterEach(() => {
    act(() => {
      jest.runOnlyPendingTimers();
    });
    jest.useRealTimers();
  });

  it('sends the functions and domain of the text being saved, before validation has caught up', async () => {
    render(<Harness />);

    paste(spec('beta.example.com', 'listBeta'));
    await update();

    expect(mockUpdateAction).toHaveBeenCalledWith(
      expect.objectContaining({
        functions: [
          expect.objectContaining({ function: expect.objectContaining({ name: 'listBeta' }) }),
        ],
        metadata: expect.objectContaining({
          raw_spec: spec('beta.example.com', 'listBeta'),
          domain: 'https://beta.example.com',
        }),
      }),
    );
  });

  it('takes no second save while one is running', () => {
    mockSaving = true;
    render(<Harness />);

    expect(screen.getByRole('button', { name: '' })).toBeDisabled();
  });

  it('sends nothing for text that does not validate', async () => {
    render(<Harness />);

    paste('not a spec');
    await update();

    expect(mockUpdateAction).not.toHaveBeenCalled();
  });

  it('does not bring back the functions of text that was cleared before it was validated', async () => {
    render(<Harness />);

    paste(spec('beta.example.com', 'listBeta'));
    paste('');
    act(() => {
      jest.advanceTimersByTime(800);
    });

    expect(screen.getByRole('button', { name: 'com_ui_update' })).toBeDisabled();
    expect(screen.queryByText('listBeta')).not.toBeInTheDocument();
  });
});
