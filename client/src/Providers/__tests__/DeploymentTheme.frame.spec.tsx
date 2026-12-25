import { useState, useEffect } from 'react';
import { RecoilRoot } from 'recoil';
import { flushSync } from 'react-dom';
import { dataService } from 'librechat-data-provider';
import { act, render, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TStartupConfig } from 'librechat-data-provider';
import { useGetStartupConfig, startupConfigKey } from '~/data-provider';
import DeploymentTheme from '../DeploymentTheme';

/**
 * A browser runs React's scheduled renders from another queue than timers. jsdom offers React
 * only timers, which would hide the order this spec is about, so React gets Node's
 * `setImmediate`: it runs once every timer that is due has run.
 */
jest.mock('scheduler', () => {
  const { setImmediate } = jest.requireActual<typeof import('timers')>('timers');
  Object.assign(globalThis, { setImmediate });
  return jest.requireActual('scheduler');
});

jest.mock('librechat-data-provider', () => {
  const actual =
    jest.requireActual<typeof import('librechat-data-provider')>('librechat-data-provider');
  return { ...actual, dataService: { ...actual.dataService } };
});

const environment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
const config = { interface: { theme: 'clickhouse' } } as TStartupConfig;

/** The theme on the page at each commit in which the page shows the startup config. */
const shown: (string | undefined)[] = [];
let mountPage: () => void = () => undefined;

function Page() {
  const { data } = useGetStartupConfig();
  useEffect(() => {
    if (data) {
      shown.push(document.documentElement.dataset.theme);
    }
  }, [data]);
  return null;
}

function Route() {
  const [mounted, setMounted] = useState(false);
  mountPage = () => setMounted(true);
  return mounted ? <Page /> : null;
}

const turns = async (count: number) => {
  for (let turn = 0; turn < count; turn++) {
    await Promise.resolve();
  }
};

beforeEach(() => {
  shown.length = 0;
  document.documentElement.removeAttribute('data-theme');
});

/** Renders the app up to the silent refresh, which drops the first config request. */
async function renderSignedOut() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const getStartupConfig = jest
    .spyOn(dataService, 'getStartupConfig')
    .mockReturnValueOnce(new Promise(() => undefined))
    .mockResolvedValue(config);
  render(
    <RecoilRoot>
      <QueryClientProvider client={queryClient}>
        <DeploymentTheme>
          <Route />
        </DeploymentTheme>
      </QueryClientProvider>
    </RecoilRoot>,
  );
  await waitFor(() => expect(getStartupConfig).toHaveBeenCalledTimes(1));
  /** What the silent refresh does when it starts. */
  act(() => queryClient.removeQueries());
  return { queryClient, getStartupConfig };
}

it('applies the theme in the commit that shows a config fetched again after sign-in checks', async () => {
  const { getStartupConfig } = await renderSignedOut();

  environment.IS_REACT_ACT_ENVIRONMENT = false;
  try {
    flushSync(() => mountPage());
    await turns(20);
    /** The page is still loading, so the answer is in before the main thread is free again. */
    const free = performance.now() + 10;
    while (performance.now() < free);
    await waitFor(() => expect(shown).not.toHaveLength(0));
  } finally {
    environment.IS_REACT_ACT_ENVIRONMENT = true;
  }

  expect(getStartupConfig).toHaveBeenCalledTimes(2);
  expect(shown).toEqual(['clickhouse']);
});

it('applies the theme before a page that mounts right after the answer can show it', async () => {
  const { queryClient } = await renderSignedOut();

  environment.IS_REACT_ACT_ENVIRONMENT = false;
  try {
    /** Another part of the app asks again, and the page itself arrives only later. */
    const answered = queryClient.fetchQuery(startupConfigKey(false), () =>
      dataService.getStartupConfig(),
    );
    await answered;
    /** The query tells its readers from a timer, and that timer has not run yet. */
    await turns(20);
    flushSync(() => mountPage());
    await waitFor(() => expect(shown).not.toHaveLength(0));
  } finally {
    environment.IS_REACT_ACT_ENVIRONMENT = true;
  }

  expect(shown).toEqual(['clickhouse']);
});
