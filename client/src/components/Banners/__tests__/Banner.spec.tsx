import React from 'react';
import axios from 'axios';
import { RecoilRoot } from 'recoil';
import { Provider, createStore } from 'jotai';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom/extend-expect';
import { QueryKeys } from 'librechat-data-provider';
import { act, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Banner } from '../Banner';

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
};

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function mockBannerHttp(payload: unknown | Promise<unknown>) {
  return jest.spyOn(axios, 'get').mockImplementation(async (url: string) => {
    const pathname = url.split('?')[0];
    if (pathname === '/api/banner') {
      return { data: await payload };
    }
    return { data: {} };
  });
}

function renderBanner(payload: unknown | Promise<unknown>, initialHidden?: string[]) {
  if (initialHidden !== undefined) {
    localStorage.setItem('hideBannerHint', JSON.stringify(initialHidden));
  }
  const httpSpy = mockBannerHttp(payload);
  const queryClient = new QueryClient({
    logger: {
      log: console.log,
      warn: console.warn,
      error: () => undefined,
    },
    defaultOptions: {
      queries: {
        retry: false,
        cacheTime: 0,
      },
    },
  });
  const store = createStore();

  const utils = render(
    <QueryClientProvider client={queryClient}>
      <RecoilRoot>
        <Provider store={store}>
          <Banner />
        </Provider>
      </RecoilRoot>
    </QueryClientProvider>,
  );

  return { ...utils, queryClient, store, httpSpy };
}

describe('Banner', () => {
  beforeEach(() => {
    localStorage.clear();
    jest.restoreAllMocks();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('renders nothing while loading, on HTTP failure, and settles cleanly once the banner request completes', async () => {
    const deferred = createDeferred<unknown>();
    const { container, queryClient, unmount } = renderBanner(deferred.promise);

    // Loading state reserves zero blank space.
    expect(container).toBeEmptyDOMElement();
    expect(screen.queryByRole('region')).not.toBeInTheDocument();

    act(() => {
      deferred.reject(new Error('503 Service Unavailable'));
    });

    await waitFor(() => {
      expect(queryClient.getQueryState([QueryKeys.banner])?.status).toBe('error');
    });
    expect(container).toBeEmptyDOMElement();
    unmount();
  });

  it.each([
    ['null', null],
    ['empty response body', ''],
    ['empty object', {}],
    ['empty message', { bannerId: 'empty', message: '', persistable: false }],
    ['whitespace message', { bannerId: 'ws', message: '   \n\t  ', persistable: false }],
    [
      'script-only message',
      { bannerId: 'xss', message: '<script>alert(1)</script>', persistable: false },
    ],
    [
      'empty tag message',
      { bannerId: 'tags', message: '<span>   </span><br>', persistable: false },
    ],
  ])('renders nothing with zero blank space for %s', async (_label, payload) => {
    const { container, queryClient } = renderBanner(payload);
    await waitFor(() => {
      expect(queryClient.getQueryState([QueryKeys.banner])?.status).toBe('success');
    });
    expect(container).toBeEmptyDOMElement();
    expect(screen.queryByRole('region')).not.toBeInTheDocument();
  });

  it('renders announcement semantics, wrapping links, and a non-shrinking localized dismiss control', async () => {
    renderBanner({
      bannerId: 'maint-1',
      message:
        'Scheduled maintenance tonight. <a href="https://status.example.test/incidents/1">Status page</a>',
      persistable: false,
    });

    const region = await screen.findByRole('region', { name: 'Announcement' });
    expect(region).toHaveClass('shrink-0');

    const link = screen.getByRole('link', { name: 'Status page' });
    expect(link).toHaveAttribute('href', 'https://status.example.test/incidents/1');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');

    const content = link.parentElement;
    expect(content).toHaveAttribute('dir', 'auto');
    expect(content).toHaveClass('whitespace-normal', 'wrap-anywhere');
    expect(content).not.toHaveClass('truncate');
    expect(content?.parentElement).toHaveClass('min-w-0', 'flex-1');

    const dismiss = screen.getByRole('button', { name: 'Dismiss banner' });
    expect(dismiss).toHaveClass('shrink-0');
    expect(dismiss).toHaveAttribute('type', 'button');
  });

  it('dismisses a non-persistable banner via click and respects pre-dismissed banner IDs', async () => {
    const user = userEvent.setup();
    const { unmount } = renderBanner({
      bannerId: 'maint-2',
      message: '<p>Maintenance window</p>',
      persistable: false,
    });

    expect(await screen.findByText('Maintenance window')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Dismiss banner' }));
    expect(screen.queryByRole('region')).not.toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem('hideBannerHint') ?? '[]')).toContain('maint-2');
    unmount();

    jest.restoreAllMocks();
    const { container, queryClient } = renderBanner(
      { bannerId: 'maint-2', message: '<p>Maintenance window</p>', persistable: false },
      ['maint-2'],
    );
    await waitFor(() => {
      expect(queryClient.getQueryState([QueryKeys.banner])?.status).toBe('success');
    });
    expect(container).toBeEmptyDOMElement();
  });

  it('dismisses a non-persistable banner even when bannerId is absent', async () => {
    const user = userEvent.setup();
    renderBanner({
      bannerId: '',
      message: 'Transient alert',
      persistable: false,
    });

    expect(await screen.findByText('Transient alert')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Dismiss banner' }));
    expect(screen.queryByRole('region')).not.toBeInTheDocument();
  });

  it('keeps persistable banners visible without a dismiss button even if listed in hideBannerHint', async () => {
    renderBanner(
      {
        bannerId: 'persist-1',
        message: 'Required legal notice',
        persistable: true,
      },
      ['persist-1'],
    );

    expect(await screen.findByRole('region', { name: 'Announcement' })).toBeInTheDocument();
    expect(screen.getByText('Required legal notice')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Dismiss banner' })).not.toBeInTheDocument();
  });

  it('recovers gracefully when stored hideBannerHint is malformed non-array JSON', async () => {
    const user = userEvent.setup();
    localStorage.setItem('hideBannerHint', '"unexpected"');
    renderBanner({
      bannerId: 'maint-corrupt',
      message: 'Maintenance notice',
      persistable: false,
    });

    expect(await screen.findByText('Maintenance notice')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Dismiss banner' }));
    expect(screen.queryByRole('region')).not.toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem('hideBannerHint') ?? '[]')).toEqual(['maint-corrupt']);
  });
});
