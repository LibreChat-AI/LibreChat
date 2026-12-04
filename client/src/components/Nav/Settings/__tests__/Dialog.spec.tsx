/* eslint-disable i18next/no-literal-string */
import userEvent from '@testing-library/user-event';
import { SettingsTabValues } from 'librechat-data-provider';
import { render, screen, waitFor } from 'test/layout-test-utils';
import SettingsDialog from '../Dialog';

jest.mock('../Content', () =>
  jest.fn(({ activeTab, query }: { activeTab: string; query: string; ctx: unknown }) =>
    query.trim() ? (
      <div aria-label="Search results" aria-live="polite" />
    ) : (
      <div>
        <h3 data-testid="active-tab-heading">{activeTab}</h3>
        <h3>Appearance</h3>
      </div>
    ),
  ),
);

describe('SettingsDialog', () => {
  it('renders the General tab by default with its sections', () => {
    render(<SettingsDialog open onOpenChange={jest.fn()} />);
    expect(screen.getByRole('heading', { name: /settings/i, level: 2 })).toBeInTheDocument();
    expect(screen.getByText('Appearance')).toBeInTheDocument();
  });

  it('renders the active panel as a tabpanel wired to its trigger', () => {
    render(<SettingsDialog open onOpenChange={jest.fn()} />);
    const panel = screen.getByRole('tabpanel');
    const trigger = screen.getByRole('tab', { selected: true });
    expect(trigger).toHaveAttribute('aria-controls', panel.id);
    expect(panel).toHaveAttribute('aria-labelledby', trigger.id);
  });

  it('switches to search results when typing a query', async () => {
    render(<SettingsDialog open onOpenChange={jest.fn()} />);
    await userEvent.type(screen.getByRole('textbox'), 'language');
    expect(await screen.findByLabelText('Search results')).toBeInTheDocument();
  });

  it('uses explicit, reduced-motion-safe enter/exit transitions on scrim and panel', () => {
    render(<SettingsDialog open onOpenChange={jest.fn()} />);
    const dialog = screen.getByRole('dialog');
    const scrim = dialog.querySelector('[aria-hidden="true"]');
    const panel = dialog.querySelector('[id^="headlessui-dialog-panel-"]');
    const wrapper = panel?.parentElement;

    expect(scrim).not.toBeNull();
    expect(wrapper).not.toBeNull();
    expect(scrim?.className).toContain('data-[leave]:pointer-events-none');
    expect(wrapper?.className).toContain('data-[leave]:pointer-events-none');
    expect(scrim?.className).not.toContain('ease-in');
    expect(wrapper?.className).not.toContain('ease-in');
  });

  it('keeps current tab while closing and resets tab/search when reopened mid-exit', async () => {
    const user = userEvent.setup();
    const { rerender } = render(<SettingsDialog open onOpenChange={jest.fn()} />);

    await user.click(screen.getByRole('tab', { name: /chat/i }));
    await user.type(screen.getByRole('textbox'), 'font');
    expect(await screen.findByLabelText('Search results')).toBeInTheDocument();

    // Begin closing: keep search/tab visible while fading out rather than snapping back to General.
    rerender(<SettingsDialog open={false} onOpenChange={jest.fn()} />);
    expect(screen.getByRole('textbox')).toHaveValue('font');

    // Reopen mid-exit with default target: resets tab to General and clears search.
    rerender(<SettingsDialog open onOpenChange={jest.fn()} />);
    expect(screen.getByRole('textbox')).toHaveValue('');
    expect(screen.getByTestId('active-tab-heading')).toHaveTextContent(SettingsTabValues.GENERAL);

    // Reopen mid-exit with an explicit Account target.
    rerender(<SettingsDialog open={false} onOpenChange={jest.fn()} />);
    rerender(
      <SettingsDialog
        open
        initialTab={SettingsTabValues.ACCOUNT}
        initialSection="billing"
        onOpenChange={jest.fn()}
      />,
    );
    expect(screen.getByTestId('active-tab-heading')).toHaveTextContent(SettingsTabValues.ACCOUNT);
  });

  it('notifies onAfterLeave immediately when mounted already closed', async () => {
    const onAfterLeave = jest.fn();
    render(<SettingsDialog open={false} onOpenChange={jest.fn()} onAfterLeave={onAfterLeave} />);
    await waitFor(() => expect(onAfterLeave).toHaveBeenCalledTimes(1));
  });
});
