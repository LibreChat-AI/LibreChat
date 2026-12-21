import React, { useState } from 'react';
import '@testing-library/jest-dom';
import userEvent from '@testing-library/user-event';
import { render, screen } from '@testing-library/react';
import { FormProvider, useForm } from 'react-hook-form';
import type { AgentForm } from '~/common';
import SupportContact, { getSupportContactErrors } from '../SupportContact';
import { WorkspaceContext } from '~/components/Workspace/presentation';

const mockLocalize = (key: string) => key;

jest.mock('~/hooks', () => ({
  useLocalize: () => mockLocalize,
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

  test('blocks saving after leaving Advanced with invalid values and surfaces errors upon return', async () => {
    const user = userEvent.setup();
    const onSaved = jest.fn();

    function MultiPanelHarness() {
      const [panel, setPanel] = useState<'builder' | 'advanced'>('advanced');
      const methods = useForm<AgentForm>({
        mode: 'onChange',
        defaultValues: { support_contact: { name: '', email: '' } },
      });
      const handleSave = methods.handleSubmit((data) => {
        const errs = getSupportContactErrors(data.support_contact, mockLocalize as never);
        if (errs.name != null || errs.email != null) {
          if (errs.name != null) {
            methods.setError('support_contact.name', { type: 'minLength', message: errs.name });
          }
          if (errs.email != null) {
            methods.setError('support_contact.email', { type: 'validate', message: errs.email });
          }
          setPanel('advanced');
          return;
        }
        onSaved(data.support_contact);
      });

      return (
        <WorkspaceContext.Provider value={false}>
          <FormProvider {...methods}>
            <form onSubmit={handleSave}>
              {panel === 'advanced' ? (
                <>
                  <SupportContact />
                  <button type="button" onClick={() => setPanel('builder')}>
                    {'Back to builder'}
                  </button>
                </>
              ) : (
                <button type="button" onClick={() => setPanel('advanced')}>
                  {'Advanced'}
                </button>
              )}
              <button type="submit">{'Save'}</button>
            </form>
          </FormProvider>
        </WorkspaceContext.Provider>
      );
    }

    render(<MultiPanelHarness />);
    await user.type(screen.getByLabelText('com_ui_support_contact_name'), 'ab');
    await user.type(screen.getByLabelText('com_ui_support_contact_email'), 'bad-email');
    await user.click(screen.getByRole('button', { name: 'Back to builder' }));

    expect(screen.queryByLabelText('com_ui_support_contact_name')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(onSaved).not.toHaveBeenCalled();
    expect(await screen.findByText('com_ui_support_contact_name_min_length')).toBeInTheDocument();
    expect(screen.getByText('com_ui_support_contact_email_invalid')).toBeInTheDocument();
    expect(screen.getByLabelText('com_ui_support_contact_name')).toHaveAttribute(
      'aria-invalid',
      'true',
    );
    expect(screen.getByLabelText('com_ui_support_contact_email')).toHaveAttribute(
      'aria-invalid',
      'true',
    );

    await user.clear(screen.getByLabelText('com_ui_support_contact_name'));
    await user.type(screen.getByLabelText('com_ui_support_contact_name'), 'Support Team');
    await user.clear(screen.getByLabelText('com_ui_support_contact_email'));
    await user.type(screen.getByLabelText('com_ui_support_contact_email'), 'support@example.com');
    await user.click(screen.getByRole('button', { name: 'Back to builder' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(onSaved).toHaveBeenCalledWith({
      name: 'Support Team',
      email: 'support@example.com',
    });
  });
});
