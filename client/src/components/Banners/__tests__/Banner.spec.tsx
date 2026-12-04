import React from 'react';
import { Provider, createStore } from 'jotai';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom/extend-expect';
import { render, screen } from '@testing-library/react';
import type { TBannerResponse } from 'librechat-data-provider';
import * as miscDataProvider from '~/data-provider/Misc/queries';
import { Banner } from '../Banner';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

function renderBanner(banner: unknown, initialHidden?: string[]) {
  if (initialHidden !== undefined) {
    localStorage.setItem('hideBannerHint', JSON.stringify(initialHidden));
  }
  const store = createStore();
  const spy = jest.spyOn(miscDataProvider, 'useGetBannerQuery').mockReturnValue({
    data: banner as TBannerResponse,
    isLoading: false,
    isError: false,
  } as ReturnType<typeof miscDataProvider.useGetBannerQuery>);

  const utils = render(
    <Provider store={store}>
      <Banner />
    </Provider>,
  );

  return { ...utils, spy };
}

describe('Banner', () => {
  beforeEach(() => {
    localStorage.clear();
    jest.restoreAllMocks();
  });

  it.each([
    ['null', null],
    ['undefined', undefined],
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
  ])('renders nothing with zero blank space for %s', (_label, payload) => {
    const { container } = renderBanner(payload);
    expect(container).toBeEmptyDOMElement();
    expect(screen.queryByRole('region')).not.toBeInTheDocument();
  });

  it('renders announcement semantics, wrapping links, and a non-shrinking localized dismiss control', () => {
    renderBanner({
      bannerId: 'maint-1',
      message:
        'Scheduled maintenance tonight. <a href="https://status.example.test/incidents/1">Status page</a>',
      persistable: false,
    });

    const region = screen.getByRole('region', { name: 'com_ui_announcement_banner' });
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

    const dismiss = screen.getByRole('button', { name: 'com_ui_dismiss_banner' });
    expect(dismiss).toHaveClass('shrink-0');
    expect(dismiss).toHaveAttribute('type', 'button');
  });

  it('dismisses a non-persistable banner via click and respects pre-dismissed banner IDs', async () => {
    const user = userEvent.setup();
    renderBanner({
      bannerId: 'maint-2',
      message: '<p>Maintenance window</p>',
      persistable: false,
    });

    expect(screen.getByText('Maintenance window')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'com_ui_dismiss_banner' }));
    expect(screen.queryByRole('region')).not.toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem('hideBannerHint') ?? '[]')).toContain('maint-2');

    const { container } = renderBanner(
      { bannerId: 'maint-2', message: '<p>Maintenance window</p>', persistable: false },
      ['maint-2'],
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('dismisses a non-persistable banner even when bannerId is absent', async () => {
    const user = userEvent.setup();
    renderBanner({
      bannerId: '',
      message: 'Transient alert',
      persistable: false,
    });

    expect(screen.getByText('Transient alert')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'com_ui_dismiss_banner' }));
    expect(screen.queryByRole('region')).not.toBeInTheDocument();
  });

  it('keeps persistable banners visible without a dismiss button even if listed in hideBannerHint', () => {
    renderBanner(
      {
        bannerId: 'persist-1',
        message: 'Required legal notice',
        persistable: true,
      },
      ['persist-1'],
    );

    expect(screen.getByRole('region', { name: 'com_ui_announcement_banner' })).toBeInTheDocument();
    expect(screen.getByText('Required legal notice')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'com_ui_dismiss_banner' })).not.toBeInTheDocument();
  });

  it('recovers gracefully when stored hideBannerHint is malformed non-array JSON', async () => {
    const user = userEvent.setup();
    localStorage.setItem('hideBannerHint', '"unexpected"');
    renderBanner({
      bannerId: 'maint-corrupt',
      message: 'Maintenance notice',
      persistable: false,
    });

    expect(screen.getByText('Maintenance notice')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'com_ui_dismiss_banner' }));
    expect(screen.queryByRole('region')).not.toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem('hideBannerHint') ?? '[]')).toEqual(['maint-corrupt']);
  });
});
