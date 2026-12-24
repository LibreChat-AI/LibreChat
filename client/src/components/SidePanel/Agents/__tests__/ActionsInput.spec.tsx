import userEvent from '@testing-library/user-event';
import { AuthTypeEnum } from 'librechat-data-provider';
import { useForm, FormProvider } from 'react-hook-form';
import { render, screen, waitFor } from '@testing-library/react';
import type { Action } from 'librechat-data-provider';
import type { ActionAuthForm } from '~/common';
import ActionsInput from '../ActionsInput';

const mockMutate = jest.fn();

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

jest.mock('~/data-provider', () => ({
  useUpdateAgentAction: () => ({
    mutate: mockMutate,
    isLoading: false,
  }),
}));

jest.mock('~/components/SidePanel/Agents/ActionCallback', () => () => null);

jest.mock('../ActionsTable', () => ({
  ActionsTable: () => null,
  ActionsTableSkeleton: () => null,
  columns: [],
}));

jest.mock('@librechat/client', () => ({
  Label: ({ children }: { children?: React.ReactNode }) => <label>{children}</label>,
  Button: ({
    children,
    onClick,
    disabled,
  }: {
    children?: React.ReactNode;
    onClick?: () => void;
    disabled?: boolean;
  }) => (
    <button type="button" onClick={onClick} disabled={disabled}>
      {children}
    </button>
  ),
  Spinner: () => null,
  Textarea: ({
    value,
    onChange,
    id,
  }: {
    value?: string;
    onChange?: React.ChangeEventHandler<HTMLTextAreaElement>;
    id?: string;
  }) => <textarea id={id} value={value} onChange={onChange} />,
  OGDialog: () => null,
  OGDialogContent: () => null,
  OGDialogHeader: () => null,
  OGDialogTitle: () => null,
  OGDialogDescription: () => null,
  TooltipAnchor: () => null,
  labelVariants: () => '',
  useToastContext: () => ({ showToast: jest.fn() }),
}));

const buildSpec = (serverUrl: string) => `openapi: 3.1.0
info:
  title: Local search
  version: "1.0"
servers:
  - url: ${serverUrl}
paths:
  /retrieve:
    post:
      operationId: search_local
      description: Search local documents
      responses:
        "200":
          description: Search results
`;

function renderActionsInput(serverUrl: string) {
  const action = {
    action_id: undefined,
    metadata: {
      domain: serverUrl,
      raw_spec: buildSpec(serverUrl),
    },
  } as unknown as Action;

  function Wrapper() {
    const methods = useForm<ActionAuthForm>({
      defaultValues: {
        type: AuthTypeEnum.None,
        saved_auth_fields: false,
      },
    });
    return (
      <FormProvider {...methods}>
        <ActionsInput action={action} agent_id="agent-1" setAction={jest.fn()} />
      </FormProvider>
    );
  }

  return render(<Wrapper />);
}

describe('ActionsInput', () => {
  beforeEach(() => {
    mockMutate.mockClear();
  });

  it('keeps a non-default port from the server URL in metadata.domain', async () => {
    const user = userEvent.setup();
    renderActionsInput('http://192.168.10.20:8041');

    const createButton = await screen.findByRole('button', { name: 'com_ui_create' });
    await waitFor(() => expect(createButton).toBeEnabled());
    await user.click(createButton);

    expect(mockMutate).toHaveBeenCalledTimes(1);
    expect(mockMutate.mock.calls[0][0].metadata.domain).toBe('http://192.168.10.20:8041');
  });

  it('keeps the origin unchanged for a default port', async () => {
    const user = userEvent.setup();
    renderActionsInput('https://api.example.com:443');

    const createButton = await screen.findByRole('button', { name: 'com_ui_create' });
    await waitFor(() => expect(createButton).toBeEnabled());
    await user.click(createButton);

    expect(mockMutate).toHaveBeenCalledTimes(1);
    expect(mockMutate.mock.calls[0][0].metadata.domain).toBe('https://api.example.com');
  });
});
