import { createStore, Provider } from 'jotai';
import { render } from '@testing-library/react';
import { SettingsTabValues } from 'librechat-data-provider';
import { settingsTargetAtom } from '../../Settings';
import DiscordEntry from '../Discord';

const mockDiscordSettings = jest.fn();
jest.mock('~/components/Channels/Discord', () => ({
  DiscordSettings: (props: { autoOpen: boolean; onAutoOpened: () => void }) => {
    mockDiscordSettings(props);
    return null;
  },
}));

beforeEach(() => mockDiscordSettings.mockClear());

test('asks Discord to open server management only for the Discord target, then clears it', () => {
  const store = createStore();
  store.set(settingsTargetAtom, { tab: SettingsTabValues.ACCOUNT, entry: 'discordApps' });
  render(
    <Provider store={store}>
      <DiscordEntry />
    </Provider>,
  );
  const props = mockDiscordSettings.mock.calls[0][0];
  expect(props.autoOpen).toBe(true);
  props.onAutoOpened();
  expect(store.get(settingsTargetAtom)).toBeNull();
});

test('leaves server management closed without a target', () => {
  render(
    <Provider store={createStore()}>
      <DiscordEntry />
    </Provider>,
  );
  expect(mockDiscordSettings.mock.calls[0][0].autoOpen).toBe(false);
});
