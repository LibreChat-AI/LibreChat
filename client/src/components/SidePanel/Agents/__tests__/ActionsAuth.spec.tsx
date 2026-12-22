import userEvent from '@testing-library/user-event';
import { useForm, FormProvider } from 'react-hook-form';
import { render, screen, waitFor } from '@testing-library/react';
import {
  AuthTypeEnum,
  AuthorizationTypeEnum,
  TokenExchangeMethodEnum,
} from 'librechat-data-provider';
import type { ActionAuthForm } from '~/common';
import ActionsAuth from '../ActionsAuth';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

function renderActionsAuth({
  disableOAuth,
  defaults,
  onFormSnapshot,
}: {
  disableOAuth?: boolean;
  defaults?: Partial<ActionAuthForm>;
  onFormSnapshot?: (getValues: () => ActionAuthForm) => void;
} = {}) {
  function Wrapper() {
    const methods = useForm<ActionAuthForm>({
      defaultValues: {
        type: AuthTypeEnum.None,
        saved_auth_fields: false,
        api_key: '',
        authorization_type: AuthorizationTypeEnum.Basic,
        custom_auth_header: '',
        oauth_client_id: '',
        oauth_client_secret: '',
        authorization_url: '',
        client_url: '',
        scope: '',
        token_exchange_method: TokenExchangeMethodEnum.DefaultPost,
        ...defaults,
      },
    });
    onFormSnapshot?.(methods.getValues);
    return (
      <FormProvider {...methods}>
        <ActionsAuth disableOAuth={disableOAuth} />
      </FormProvider>
    );
  }

  return render(<Wrapper />);
}

describe('ActionsAuth', () => {
  it('switches auth methods cleanly without height-measuring wrappers or overflow clipping', async () => {
    const user = userEvent.setup();
    renderActionsAuth();

    await user.click(screen.getByRole('button', { name: /com_ui_none/ }));
    const dialog = screen.getByRole('dialog', { name: 'com_ui_authentication' });

    expect(dialog.querySelector('#auth-api-key')).toBeNull();
    expect(dialog.querySelector('#auth-authorization-url')).toBeNull();

    await user.click(screen.getByRole('radio', { name: 'com_ui_api_key' }));
    const apiKeyInput = screen.getByLabelText('com_ui_api_key');
    expect(apiKeyInput).toBeInTheDocument();
    expect(dialog.querySelector('#auth-custom-header')).toBeNull();
    expect(dialog.querySelector('#auth-authorization-url')).toBeNull();

    const fieldsWrapper = apiKeyInput.closest('.space-y-4');
    expect(fieldsWrapper).not.toBeNull();
    expect(fieldsWrapper?.parentElement?.className ?? '').not.toContain('overflow-hidden');
    expect((fieldsWrapper?.parentElement as HTMLElement | null)?.style.height ?? '').toBe('');

    await user.click(screen.getByRole('radio', { name: 'com_ui_custom' }));
    expect(screen.getByLabelText('com_ui_custom_header_name')).toBeInTheDocument();

    await user.click(screen.getByRole('radio', { name: 'com_ui_bearer' }));
    expect(dialog.querySelector('#auth-custom-header')).toBeNull();

    await user.click(screen.getByRole('radio', { name: 'com_ui_oauth' }));
    expect(dialog.querySelector('#auth-api-key')).toBeNull();
    expect(screen.getByLabelText('com_ui_client_id')).toBeInTheDocument();
    expect(screen.getByLabelText('com_ui_client_secret')).toBeInTheDocument();
    expect(screen.getByLabelText('com_ui_auth_url')).toBeInTheDocument();
    expect(screen.getByLabelText('com_ui_token_url')).toBeInTheDocument();
    expect(screen.getByLabelText('com_ui_scope')).toBeInTheDocument();

    await user.click(screen.getByRole('radio', { name: 'com_ui_none' }));
    expect(dialog.querySelector('#auth-authorization-url')).toBeNull();
    expect(dialog.querySelector('.space-y-4')).toBeNull();
  });

  it('preserves validation, focus on invalid field, and saved_auth_fields submission state', async () => {
    const user = userEvent.setup();
    let readValues: () => ActionAuthForm = () => ({}) as ActionAuthForm;
    renderActionsAuth({
      onFormSnapshot: (getValues) => {
        readValues = getValues;
      },
    });

    await user.click(screen.getByRole('button', { name: /com_ui_none/ }));
    await user.click(screen.getByRole('radio', { name: 'com_ui_api_key' }));

    await user.click(screen.getByRole('button', { name: 'com_ui_done' }));
    expect(screen.getByRole('dialog', { name: 'com_ui_authentication' })).toBeInTheDocument();
    expect(screen.getByLabelText('com_ui_api_key')).toHaveFocus();
    expect(readValues().saved_auth_fields).toBe(false);

    await user.type(screen.getByLabelText('com_ui_api_key'), 'secret-token-123');
    await user.click(screen.getByRole('radio', { name: 'com_ui_custom' }));
    await user.click(screen.getByRole('button', { name: 'com_ui_done' }));
    expect(screen.getByRole('dialog', { name: 'com_ui_authentication' })).toBeInTheDocument();
    expect(screen.getByLabelText('com_ui_custom_header_name')).toHaveFocus();

    await user.type(screen.getByLabelText('com_ui_custom_header_name'), 'X-Custom-Key');
    await user.click(screen.getByRole('button', { name: 'com_ui_done' }));
    await waitFor(() => {
      expect(
        screen.queryByRole('dialog', { name: 'com_ui_authentication' }),
      ).not.toBeInTheDocument();
    });

    const values = readValues();
    expect(values.type).toBe(AuthTypeEnum.ServiceHttp);
    expect(values.api_key).toBe('secret-token-123');
    expect(values.authorization_type).toBe(AuthorizationTypeEnum.Custom);
    expect(values.custom_auth_header).toBe('X-Custom-Key');
    expect(values.saved_auth_fields).toBe(true);
    expect(screen.getByRole('button', { name: /com_ui_api_key/ })).toBeInTheDocument();
  });

  it('omits OAuth when disableOAuth is true and supports keyboard arrow selection', async () => {
    const user = userEvent.setup();
    renderActionsAuth({ disableOAuth: true });

    await user.click(screen.getByRole('button', { name: /com_ui_none/ }));
    expect(screen.queryByRole('radio', { name: 'com_ui_oauth' })).not.toBeInTheDocument();

    const noneRadio = screen.getByRole('radio', { name: 'com_ui_none' });
    noneRadio.focus();
    await user.keyboard('{ArrowRight}');

    expect(screen.getByRole('radio', { name: 'com_ui_api_key' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    expect(screen.getByLabelText('com_ui_api_key')).toBeInTheDocument();
  });

  it('renders Authentication as a semantic heading and avoids unassociated group labels', async () => {
    const user = userEvent.setup();
    renderActionsAuth();

    expect(screen.getByRole('heading', { name: 'com_ui_authentication' })).toBeInTheDocument();
    const trigger = screen.getByRole('button', { name: /com_ui_none/ });
    expect(trigger).toHaveAccessibleDescription('com_ui_authentication');

    await user.click(trigger);
    await user.click(screen.getByRole('radio', { name: 'com_ui_api_key' }));

    const authTypeGroup = screen.getByRole('radiogroup', { name: 'com_ui_auth_type' });
    expect(authTypeGroup).toBeInTheDocument();
    expect(document.querySelector('label#auth-type-label')).toBeNull();
  });
});
