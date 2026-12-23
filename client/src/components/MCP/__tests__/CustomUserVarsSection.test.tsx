import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom/extend-expect';
import CustomUserVarsSection from '../CustomUserVarsSection';

const mockAuthValueFlags: { current: Record<string, boolean> } = { current: {} };

jest.mock('~/data-provider/Tools/queries', () => ({
  useMCPAuthValuesQuery: () => ({ data: { authValueFlags: mockAuthValueFlags.current } }),
}));

jest.mock('~/hooks/MCP/useMCPIconMap', () => ({
  useMCPTitleMap: () => new Map(),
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

  it('marks optional variables in the label and leaves required ones unmarked', () => {
    render(
      <CustomUserVarsSection
        serverName="test-server"
        fields={{
          api_key: { title: 'My API Key', description: 'Your API key' },
          own_token: {
            title: 'Own Token',
            description: 'Overrides the shared account',
            optional: true,
          },
        }}
        onSave={jest.fn()}
        onRevoke={jest.fn()}
      />,
    );

    expect(screen.getByText('Own Token').textContent).toContain('com_ui_optional');
    expect(screen.getByText('My API Key').textContent).not.toContain('com_ui_optional');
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

    it('keeps a pending clear when the save fails, so the retry still clears', async () => {
      mockAuthValueFlags.current = { KEY_A: true, KEY_B: true };
      const onSave = renderSection();

      fireEvent.click(screen.getByRole('button', { name: 'com_ui_mcp_clear_var:Key B' }));
      fireEvent.click(screen.getByRole('button', { name: 'com_ui_save' }));
      await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));

      expect(screen.getByLabelText(/^Key B/)).toBeDisabled();
      fireEvent.click(screen.getByRole('button', { name: 'com_ui_save' }));
      await waitFor(() => expect(onSave).toHaveBeenCalledTimes(2));
      expect(onSave).toHaveBeenNthCalledWith(2, { KEY_B: null });
    });

    it('drops the pending clear once the saved value is gone', async () => {
      mockAuthValueFlags.current = { KEY_A: true, KEY_B: true };
      const onSave = jest.fn();
      /** A fresh element each time, so the section renders again and reads the new flags. */
      const section = () => (
        <CustomUserVarsSection
          serverName="test-server"
          fields={twoFields}
          onSave={onSave}
          onRevoke={jest.fn()}
        />
      );
      const { rerender } = render(section());

      fireEvent.click(screen.getByRole('button', { name: 'com_ui_mcp_clear_var:Key B' }));
      fireEvent.click(screen.getByRole('button', { name: 'com_ui_save' }));
      await waitFor(() => expect(onSave).toHaveBeenCalledWith({ KEY_B: null }));

      mockAuthValueFlags.current = { KEY_A: true, KEY_B: false };
      rerender(section());
      expect(screen.queryByRole('button', { name: /Key B/ })).toBeNull();

      mockAuthValueFlags.current = { KEY_A: true, KEY_B: true };
      rerender(section());
      expect(screen.getByLabelText(/^Key B/)).toBeEnabled();
      expect(
        screen.getByRole('button', { name: 'com_ui_mcp_clear_var:Key B' }),
      ).toBeInTheDocument();
    });
  });
});
