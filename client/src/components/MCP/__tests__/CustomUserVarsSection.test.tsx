import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom/extend-expect';
import CustomUserVarsSection from '../CustomUserVarsSection';

const mockAuthValueFlags: { current: Record<string, boolean> } = { current: {} };

jest.mock('~/data-provider/Tools/queries', () => ({
  useMCPAuthValuesQuery: () => ({ data: { authValueFlags: mockAuthValueFlags.current } }),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, string>) =>
    values?.[0] != null ? `${key}:${values[0]}` : key,
}));

beforeEach(() => {
  mockAuthValueFlags.current = {};
});

describe('CustomUserVarsSection', () => {
  const fields = {
    api_key: { title: 'My API Key', description: 'Your API key' },
  };

  it('renders autofill-prevention attributes on credential inputs', () => {
    render(
      <CustomUserVarsSection
        serverName="test-server"
        fields={fields}
        onSave={jest.fn()}
        onRevoke={jest.fn()}
      />,
    );

    const input = screen.getByLabelText(/My API Key/);
    expect(input).toHaveAttribute('autocomplete', 'new-password');
    expect(input).toHaveAttribute('type', 'password');
    expect(input).toHaveAttribute('data-lpignore', 'true');
    expect(input).toHaveAttribute('data-1p-ignore', 'true');
  });

  it('renders non-sensitive fields as unmasked text while keeping secrets masked', () => {
    render(
      <CustomUserVarsSection
        serverName="test-server"
        fields={{
          api_key: { title: 'My API Key', description: 'Your API key' },
          project_key: { title: 'Project Key', description: 'Your project key', sensitive: false },
        }}
        onSave={jest.fn()}
        onRevoke={jest.fn()}
      />,
    );

    expect(screen.getByLabelText(/My API Key/)).toHaveAttribute('type', 'password');
    expect(screen.getByLabelText(/Project Key/)).toHaveAttribute('type', 'text');
  });

  describe('saving', () => {
    const twoFields = {
      KEY_A: { title: 'Key A' },
      KEY_B: { title: 'Key B' },
    };

    const renderSection = () => {
      const onSave = jest.fn();
      render(
        <CustomUserVarsSection
          serverName="test-server"
          fields={twoFields}
          onSave={onSave}
          onRevoke={jest.fn()}
        />,
      );
      return onSave;
    };

    const type = (label: RegExp, value: string) =>
      fireEvent.change(screen.getByLabelText(label), { target: { value } });

    it('sends every typed value on a first-time set', async () => {
      const onSave = renderSection();

      expect(screen.queryByRole('button', { name: /com_ui_mcp_clear_var/ })).toBeNull();
      type(/^Key A/, 'synthetic-a');
      type(/^Key B/, 'synthetic-b');
      fireEvent.click(screen.getByRole('button', { name: 'com_ui_save' }));

      await waitFor(() =>
        expect(onSave).toHaveBeenCalledWith({ KEY_A: 'synthetic-a', KEY_B: 'synthetic-b' }),
      );
    });

    it('sends only the changed field so saved values stay untouched', async () => {
      mockAuthValueFlags.current = { KEY_A: true, KEY_B: true };
      const onSave = renderSection();

      expect(screen.getByLabelText(/^Key B/)).toHaveAttribute(
        'placeholder',
        'com_ui_mcp_var_saved',
      );
      type(/^Key A/, 'rotated-a');
      fireEvent.click(screen.getByRole('button', { name: 'com_ui_save' }));

      await waitFor(() => expect(onSave).toHaveBeenCalledWith({ KEY_A: 'rotated-a' }));
    });

    it('clears a saved field only through its explicit Clear action', async () => {
      mockAuthValueFlags.current = { KEY_A: true, KEY_B: true };
      const onSave = renderSection();

      fireEvent.click(screen.getByRole('button', { name: 'com_ui_mcp_clear_var:Key B' }));

      expect(screen.getByLabelText(/^Key B/)).toBeDisabled();
      expect(
        screen.getByRole('button', { name: 'com_ui_mcp_undo_clear_var:Key B' }),
      ).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'com_ui_save' }));

      await waitFor(() => expect(onSave).toHaveBeenCalledWith({ KEY_B: null }));
    });

    it('keeps the saved value when a pending clear is undone', async () => {
      mockAuthValueFlags.current = { KEY_A: true };
      const onSave = renderSection();

      fireEvent.click(screen.getByRole('button', { name: 'com_ui_mcp_clear_var:Key A' }));
      fireEvent.click(screen.getByRole('button', { name: 'com_ui_mcp_undo_clear_var:Key A' }));

      expect(screen.getByLabelText(/^Key A/)).toBeEnabled();
      fireEvent.click(screen.getByRole('button', { name: 'com_ui_save' }));

      await waitFor(() => expect(onSave).toHaveBeenCalledWith({}));
    });
  });
});
