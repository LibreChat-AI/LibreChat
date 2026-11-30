/* eslint-disable i18next/no-literal-string */
import { Provider, createStore } from 'jotai';
import { useMediaQuery } from '@librechat/client';
import userEvent from '@testing-library/user-event';
import { SettingsTabValues } from 'librechat-data-provider';
import { render, screen } from 'test/layout-test-utils';
import { settingsTargetAtom } from '../../Settings';
import SettingsDialog from '../Dialog';

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useMediaQuery: jest.fn(() => false),
}));

jest.mock('../Content', () =>
  jest.fn(({ query }: { activeTab: string; query: string; ctx: unknown }) =>
    query.trim() ? (
      <div aria-label="Search results" aria-live="polite" />
    ) : (
      <div>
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

  it('opens the detail pane on a small screen when a settings target is set', () => {
    jest.mocked(useMediaQuery).mockReturnValue(true);
    const store = createStore();
    store.set(settingsTargetAtom, { tab: SettingsTabValues.ACCOUNT, entry: 'discordApps' });
    render(
      <Provider store={store}>
        <SettingsDialog open onOpenChange={jest.fn()} />
      </Provider>,
    );
    expect(screen.getByText('Appearance')).toBeInTheDocument();
    expect(screen.getByRole('tabpanel')).toBeInTheDocument();
  });

  it('starts on the category list on a small screen without a target', () => {
    jest.mocked(useMediaQuery).mockReturnValue(true);
    render(<SettingsDialog open onOpenChange={jest.fn()} />);
    expect(screen.queryByText('Appearance')).not.toBeInTheDocument();
  });
});
