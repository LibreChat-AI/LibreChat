import React from 'react';
import { getDefaultStore } from 'jotai';
import { act, cleanup, render, screen, within } from '@testing-library/react';
import AutoRefillSettings, { parseRefillTimestamp } from '../AutoRefillSettings';
import { balance, response, createBalanceTestHarness } from 'test/balance';
import { AutoRefill } from '~/components/Nav/Settings/BillingControls';
import { clockFormatAtom } from '~/store/clockFormat';
import i18n from '~/locales/i18n';

describe('parseRefillTimestamp', () => {
  it('treats absent, empty, and invalid values as unset without flagging sentinel', () => {
    expect(parseRefillTimestamp(undefined)).toEqual({ date: null, isSentinel: false });
    expect(parseRefillTimestamp(null)).toEqual({ date: null, isSentinel: false });
    expect(parseRefillTimestamp('')).toEqual({ date: null, isSentinel: false });
    expect(parseRefillTimestamp('   ')).toEqual({ date: null, isSentinel: false });
    expect(parseRefillTimestamp('not-a-date')).toEqual({ date: null, isSentinel: false });
    expect(parseRefillTimestamp(Number.NaN)).toEqual({ date: null, isSentinel: false });
  });

  it('flags zero, negative, and Unix epoch timestamps as sentinels', () => {
    expect(parseRefillTimestamp(0)).toEqual({ date: null, isSentinel: true });
    expect(parseRefillTimestamp(-1000)).toEqual({ date: null, isSentinel: true });
    expect(parseRefillTimestamp('0')).toEqual({ date: null, isSentinel: true });
    expect(parseRefillTimestamp(new Date(0))).toEqual({ date: null, isSentinel: true });
    expect(parseRefillTimestamp('1970-01-01T00:00:00.000Z')).toEqual({
      date: null,
      isSentinel: true,
    });
  });

  it('preserves true positive historical and current dates', () => {
    const historical = parseRefillTimestamp('2020-01-01T00:00:00.000Z');
    expect(historical.isSentinel).toBe(false);
    expect(historical.date?.toISOString()).toBe('2020-01-01T00:00:00.000Z');

    const current = parseRefillTimestamp('2026-07-01T00:00:00.000Z');
    expect(current.isSentinel).toBe(false);
    expect(current.date?.toISOString()).toBe('2026-07-01T00:00:00.000Z');
  });
});

describe('AutoRefillSettings presentation', () => {
  beforeEach(() => {
    act(() => {
      getDefaultStore().set(clockFormatAtom, '12h');
    });
  });

  afterEach(() => {
    cleanup();
    act(() => {
      getDefaultStore().set(clockFormatAtom, 'system');
    });
    jest.restoreAllMocks();
  });

  it('formats interval counts with locale grouping and uses logical gap-2 on the next-refill row', () => {
    const originalLanguage = i18n.language;
    const originalResolved = i18n.resolvedLanguage;
    const last = '2026-07-01T00:00:00.000Z';
    const next = new Date('2026-07-08T00:00:00.000Z');
    try {
      const { rerender, container } = render(
        <AutoRefillSettings
          lastRefill={last}
          nextRefill={next}
          refillAmount="1,000,000"
          refillIntervalUnit="hours"
          refillIntervalValue={1284}
        />,
      );

      expect(screen.getByText(/1,284/)).toBeInTheDocument();
      expect(container.querySelector('.space-x-2')).toBeNull();
      expect(screen.getByRole('note')).toHaveTextContent(
        next.toLocaleString('en', { hour12: true }),
      );

      Object.defineProperty(i18n, 'language', { value: 'de', configurable: true, writable: true });
      Object.defineProperty(i18n, 'resolvedLanguage', {
        value: 'de',
        configurable: true,
        writable: true,
      });
      rerender(
        <AutoRefillSettings
          lastRefill={last}
          nextRefill={next}
          refillAmount="1,000,000"
          refillIntervalUnit="hours"
          refillIntervalValue={1284}
        />,
      );
      expect(screen.getByText(/1\.284/)).toBeInTheDocument();
    } finally {
      Object.defineProperty(i18n, 'language', {
        value: originalLanguage,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(i18n, 'resolvedLanguage', {
        value: originalResolved,
        configurable: true,
        writable: true,
      });
    }
  });

  it('suppresses both Last Refill and sentinel-derived Next Refill for epoch-sentinel payloads', () => {
    render(
      <AutoRefillSettings
        lastRefill="1970-01-01T00:00:00.000Z"
        nextRefill={new Date('1970-02-23T12:00:00.000Z')}
        refillAmount="1,000,000"
        refillIntervalUnit="hours"
        refillIntervalValue={1284}
      />,
    );

    expect(screen.queryByText(/1970/)).not.toBeInTheDocument();
    expect(screen.getAllByText('-')).toHaveLength(2);
    expect(screen.getByRole('note')).toHaveTextContent('-');
  });

  it('renders absent lastRefill responses through BillingControls without showing an error banner', async () => {
    const harness = createBalanceTestHarness();
    const { lastRefill: _omitted, ...withoutLastRefill } = balance;
    harness.getBalance.mockResolvedValue(
      response({
        ...withoutLastRefill,
        refillIntervalValue: 1284,
        refillIntervalUnit: 'hours',
      }),
    );

    try {
      const { container } = render(<AutoRefill />, { wrapper: harness.Wrapper });
      expect(await within(container).findByText(/1,284/)).toBeInTheDocument();
      expect(container).not.toHaveTextContent('Error loading auto-refill settings.');
      expect(within(container).getAllByText('-')).toHaveLength(2);
    } finally {
      harness.client.clear();
    }
  });

  it('still surfaces the error state when refill interval schedule fields are absent', async () => {
    const harness = createBalanceTestHarness();
    harness.getBalance.mockResolvedValue(
      response({
        ...balance,
        refillIntervalValue: undefined,
        refillIntervalUnit: undefined,
      }),
    );

    try {
      const { container } = render(<AutoRefill />, { wrapper: harness.Wrapper });
      expect(
        await within(container).findByText('Error loading auto-refill settings.'),
      ).toBeInTheDocument();
    } finally {
      harness.client.clear();
    }
  });
});
