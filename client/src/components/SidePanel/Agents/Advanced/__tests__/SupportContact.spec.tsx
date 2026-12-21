import React from 'react';
import '@testing-library/jest-dom';
import userEvent from '@testing-library/user-event';
import { render, screen } from '@testing-library/react';
import { FormProvider, useForm } from 'react-hook-form';
import type { AgentForm } from '~/common';
import { WorkspaceContext } from '~/components/Workspace/presentation';
import SupportContact from '../SupportContact';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

function renderSupportContact({ workspace = false }: { workspace?: boolean } = {}) {
  function Wrapper() {
    const methods = useForm<AgentForm>({
      mode: 'onChange',
      defaultValues: {
        support_contact: { name: '', email: '' },
      },
    });
    return (
      <WorkspaceContext.Provider value={workspace}>
        <FormProvider {...methods}>
          <SupportContact />
        </FormProvider>
      </WorkspaceContext.Provider>
    );
  }
  return render(<Wrapper />);
}

describe('SupportContact', () => {
  test('renders grouped inputs and validates short names and invalid emails in side panel mode', async () => {
    const user = userEvent.setup();
    renderSupportContact();

    const group = screen.getByRole('group', { name: 'com_ui_support_contact' });
    expect(group).toBeInTheDocument();

    const nameInput = screen.getByLabelText('com_ui_support_contact_name');
    const emailInput = screen.getByLabelText('com_ui_support_contact_email');

    await user.type(nameInput, 'ab');
    await user.type(emailInput, 'not-an-email');

    expect(await screen.findByText('com_ui_support_contact_name_min_length')).toBeInTheDocument();
    expect(await screen.findByText('com_ui_support_contact_email_invalid')).toBeInTheDocument();
    expect(nameInput).toHaveAttribute('aria-invalid', 'true');
    expect(emailInput).toHaveAttribute('aria-invalid', 'true');
  });

  test('renders grouped inputs with heading errors in workspace mode', async () => {
    const user = userEvent.setup();
    renderSupportContact({ workspace: true });

    expect(screen.getByRole('group', { name: 'com_ui_support_contact' })).toBeInTheDocument();
    await user.type(screen.getByLabelText('com_ui_support_contact_email'), 'bad');

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'com_ui_support_contact_email_invalid',
    );
  });
});
