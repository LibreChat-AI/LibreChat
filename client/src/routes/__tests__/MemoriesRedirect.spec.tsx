import { Provider, createStore } from 'jotai';
import { render, screen } from '@testing-library/react';
import { SettingsTabValues } from 'librechat-data-provider';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { openSettingsAtom, settingsOpenAtom } from '~/components/Nav/Settings';
import SettingsRedirect from '../SettingsRedirect';

describe('SettingsRedirect', () => {
  it.each([
    ['/workspace/memories', { tab: SettingsTabValues.MEMORIES }],
    ['/settings/connections', { tab: SettingsTabValues.INTEGRATIONS, section: 'integrations' }],
  ] as const)('opens Settings at the requested destination from %s', (path, target) => {
    const store = createStore();
    const set = jest.spyOn(store, 'set');
    render(
      <Provider store={store}>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="/workspace/memories" element={<SettingsRedirect />} />
            <Route path="/settings/connections" element={<SettingsRedirect connections />} />
            <Route path="/c/new" element={<main aria-label="chat" />} />
          </Routes>
        </MemoryRouter>
      </Provider>,
    );
    expect(screen.getByLabelText('chat')).toBeInTheDocument();
    expect(set).toHaveBeenCalledWith(openSettingsAtom, target);
    expect(store.get(settingsOpenAtom)).toBe(true);
  });
});
