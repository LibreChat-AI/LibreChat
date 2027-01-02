import React from 'react';
import { RecoilRoot } from 'recoil';
import axios, { AxiosError } from 'axios';
import { MemoryRouter } from 'react-router-dom';
import { ToastProvider } from '@librechat/client';
import { createStore, Provider as JotaiProvider } from 'jotai';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { AxiosAdapter, AxiosResponse, InternalAxiosRequestConfig } from 'axios';
import { ActivePanelProvider } from '~/Providers/ActivePanelContext';
import { AuthContextProvider } from '~/hooks/AuthContext';
import Notifications from '~/components/Notifications';
import AgentPanelSwitch from '../AgentPanelSwitch';

const user = {
  id: 'user-1',
  role: 'USER',
  name: 'Ada',
  username: 'ada',
  email: 'ada@example.test',
};
const stored = (id: string, name: string) => ({
  id,
  _id: id,
  name,
  provider: 'openAI',
  model: 'test-model',
  tools: [],
  version: 1,
  author: user.id,
});

interface HeldSave {
  land: () => void;
  fail: () => void;
}

/** The server as the builder sees it over HTTP. A save stays pending until the test ends it,
 *  and a request the builder does not need here is never answered. */
function serve() {
  const agents: Record<string, ReturnType<typeof stored>> = {
    agent_a: stored('agent_a', 'Alpha'),
    agent_b: stored('agent_b', 'Beta'),
  };
  const saves: HeldSave[] = [];
  const restores: unknown[] = [];
  const deletions: Array<() => void> = [];

  const answer = (config: InternalAxiosRequestConfig, data: unknown, status = 200) =>
    ({ config, data, status, statusText: '', headers: {} }) as AxiosResponse;

  const adapter: AxiosAdapter = (config) => {
    const { pathname } = new URL(config.url ?? '', window.location.origin);
    const [, , resource, id, part] = pathname.split('/');
    const reply = (data: unknown) => Promise.resolve(answer(config, data));

    if (resource === 'auth') return reply({ token: 'token', user });
    if (resource === 'user' && id == null) return reply(user);
    if (resource === 'roles') {
      return reply({ name: 'USER', permissions: { AGENTS: { USE: true, CREATE: true } } });
    }
    if (resource === 'endpoints') return reply({ agents: {}, openAI: {} });
    if (resource === 'models') return reply({ openAI: ['test-model'] });
    if (resource === 'config') return reply({});
    if (resource === 'permissions') return reply({ permissionBits: 15 });
    const modelled = [undefined, 'expanded', 'versions', 'revert'].includes(part);
    if (resource !== 'agents' || (id != null && !(id in agents)) || !modelled) {
      return new Promise(() => undefined);
    }
    if (id == null) return reply({ data: Object.values(agents), has_more: false });
    if (part === 'versions') return reply([{ ...agents[id], name: 'Older' }]);
    if (part === 'revert') {
      restores.push(JSON.parse(config.data));
      return reply(agents[id]);
    }
    if (config.method === 'delete') {
      return new Promise((resolve) => {
        deletions.push(() => {
          delete agents[id];
          resolve(answer(config, {}));
        });
      });
    }
    if (config.method !== 'patch') return reply(agents[id]);

    return new Promise((resolve, reject) => {
      saves.push({
        land: () => {
          agents[id] = { ...agents[id], ...JSON.parse(config.data), version: 2 };
          resolve(answer(config, agents[id]));
        },
        fail: () => {
          const response = answer(config, {}, 500);
          reject(new AxiosError('Server error', undefined, config, undefined, response));
        },
      });
    });
  };

  axios.defaults.adapter = adapter;
  return { saves, restores, deletions };
}

const name = () => screen.getByRole('textbox', { name: 'Agent name' });
const type = (value: string) => fireEvent.change(name(), { target: { value } });
const press = (button: string) => fireEvent.click(screen.getByRole('button', { name: button }));
const leaving = () => screen.queryByRole('dialog', { name: 'Leave without saving?' });
const shows = (value: string) => screen.findByDisplayValue(value);

const reloadAsks = () => {
  const event = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
};

async function pick(agent: string) {
  fireEvent.click(screen.getByRole('combobox', { name: 'Agent' }));
  fireEvent.click(await screen.findByRole('option', { name: agent }));
}

async function keepEditing() {
  press('Keep editing');
  await waitFor(() => expect(leaving()).not.toBeInTheDocument());
}

async function openAlpha() {
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <RecoilRoot>
        <JotaiProvider store={createStore()}>
          <ToastProvider>
            <MemoryRouter>
              <AuthContextProvider authConfig={{ loginRedirect: '/login' }}>
                <ActivePanelProvider>
                  <AgentPanelSwitch />
                </ActivePanelProvider>
              </AuthContextProvider>
              <Notifications />
            </MemoryRouter>
          </ToastProvider>
        </JotaiProvider>
      </RecoilRoot>
    </QueryClientProvider>,
  );
  await pick('Alpha');
  await shows('Alpha');
}

describe('agent builder replacing unsaved edits', () => {
  const { adapter } = axios.defaults;
  let server: ReturnType<typeof serve>;

  beforeEach(() => {
    localStorage.clear();
    server = serve();
  });

  afterAll(() => {
    axios.defaults.adapter = adapter;
  });

  it('asks before switching agents or reloading only while something is changed', async () => {
    await openAlpha();
    expect(reloadAsks()).toBe(false);
    await pick('Beta');
    await shows('Beta');
    expect(leaving()).not.toBeInTheDocument();

    type('Renamed');
    expect(reloadAsks()).toBe(true);
    await pick('Alpha');
    await keepEditing();
    expect(name()).toHaveValue('Renamed');

    await pick('Alpha');
    press('Discard changes');
    await shows('Alpha');
  });

  it('asks about what was typed after a save was sent, also once that save has landed', async () => {
    await openAlpha();
    type('Sent');
    press('Save');
    await waitFor(() => expect(server.saves).toHaveLength(1));

    type('Sent!');
    await pick('Beta');
    await keepEditing();

    act(() => server.saves[0].land());
    await screen.findAllByText(/Successfully updated/);
    expect(name()).toHaveValue('Sent!');

    await pick('Beta');
    expect(leaving()).toBeInTheDocument();
  });

  it('switches freely while a save holds every edit, and reports its failure', async () => {
    await openAlpha();
    type('Sent');
    press('Save');
    await waitFor(() => expect(server.saves).toHaveLength(1));

    await pick('Beta');
    await shows('Beta');
    expect(leaving()).not.toBeInTheDocument();

    act(() => server.saves[0].fail());
    await screen.findAllByText(/There was an error updating your agent/);
    expect(name()).toHaveValue('Beta');
    expect(reloadAsks()).toBe(false);
  });

  it('keeps the edits of an agent opened while another one was being deleted', async () => {
    await openAlpha();
    press('Delete agent');
    press('Delete');
    await waitFor(() => expect(server.deletions).toHaveLength(1));
    await pick('Beta');
    await shows('Beta');
    type('Renamed');

    act(() => server.deletions[0]());
    await screen.findAllByText(/Successfully deleted agent/);
    expect(name()).toHaveValue('Renamed');
    expect(leaving()).not.toBeInTheDocument();
  });

  it('asks before a restored version replaces the edits', async () => {
    await openAlpha();
    type('Renamed');
    press('Version');

    fireEvent.click(await screen.findByRole('button', { name: 'Restore' }));
    press('Restore');
    expect(
      await screen.findByRole('dialog', { name: 'Restore without saving?' }),
    ).toBeInTheDocument();
    expect(server.restores).toEqual([]);

    press('Discard changes');
    await waitFor(() => expect(server.restores).toEqual([{ version_index: 0 }]));
  });
});
