import { QueryKeys } from 'librechat-data-provider';
import userEvent from '@testing-library/user-event';
import { act, cleanup, render, screen, within, waitFor } from '@testing-library/react';
import type { TBalanceResponse } from 'librechat-data-provider';
import { balance, config, response, deferred, createBalanceTestHarness } from 'test/balance';
import { TokenCredits, AutoRefill } from '~/components/Nav/Settings/BillingControls';
import Credits from '../Credits';

const NOW = Date.parse('2026-07-05T00:00:00.000Z');
let harness: ReturnType<typeof createBalanceTestHarness>;
const renderCredits = (mobile = false) =>
  render(<Credits mobile={mobile} />, { wrapper: harness.Wrapper });
const openCard = async () => {
  const interaction = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
  await interaction.click(await screen.findByRole('button', { name: /^Usage/ }));
  return screen.findByRole('dialog', { name: 'Account usage' });
};
const closeCard = async () => {
  const interaction = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
  await interaction.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
};

describe('sidebar credits', () => {
  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(NOW);
    harness = createBalanceTestHarness();
  });
  afterEach(() => {
    cleanup();
    harness.client.clear();
    jest.useRealTimers();
  });

  it.each([false, true])(
    'shows the account balance independently of context usage, mobile=%s',
    async (mobile) => {
      renderCredits(mobile);
      const card = await openCard();
      expect(await within(card).findByTestId('balance-value')).toHaveTextContent(
        '1,900,000 credits used',
      );
      expect(within(card).getByTestId('balance-refill')).toHaveTextContent(
        '+5,000,000 available in 3 days',
      );
    },
  );

  it.each([
    [
      'an allowance',
      { refillAmount: 100_000_000_000 },
      20_000,
      '1.9B credits used',
      /1,862,566,708\.58 credits used/,
    ],
    [
      'no allowance',
      { autoRefillEnabled: false },
      0,
      '98.1B remaining',
      /98,137,433,291\.42 remaining/,
    ],
  ])(
    'reads billions short on the card and exact in its name, with %s',
    async (_, over, startBalance, shown, name) => {
      const current = { ...balance, tokenCredits: 98_137_433_291.42, ...over };
      harness.getBalance.mockResolvedValue(response(current));
      harness.getConfig.mockResolvedValue(
        response({ ...config(), balance: { ...config().balance, startBalance } }),
      );
      render(<Credits labels />, { wrapper: harness.Wrapper });
      const card = await screen.findByTestId('account-usage-button');
      await waitFor(() => expect(card).toHaveTextContent(shown));
      expect(card).toHaveAccessibleName(name);
    },
  );

  it('reads billions short in the details and exact in Settings', async () => {
    harness.getBalance.mockResolvedValue(
      response({ ...balance, tokenCredits: 98_137_433_291.42, autoRefillEnabled: false }),
    );
    harness.getConfig.mockResolvedValue(
      response({ ...config(), balance: { ...config().balance, startBalance: 0 } }),
    );
    renderCredits();
    const card = await openCard();
    expect(await within(card).findByTestId('balance-value')).toHaveTextContent('98.1B remaining');
    const settings = render(<TokenCredits />, { wrapper: harness.Wrapper });
    expect(await within(settings.container).findByTestId('balance-value')).toHaveTextContent(
      '98,137,433,291.42 remaining',
    );
  });

  it('previews the remaining balance when the row takes keyboard focus', async () => {
    renderCredits();
    const trigger = await screen.findByRole('button', { name: /^Usage/ });
    await waitFor(() => expect(harness.getBalance).toHaveBeenCalledTimes(1));
    act(() => trigger.focus());
    act(() => jest.advanceTimersByTime(200));
    expect(await screen.findByTestId('balance-value')).toHaveTextContent('1,900,000 credits used');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
  });

  it('marks the usage trigger expanded with the nav-selected surface only while clicked open', async () => {
    renderCredits();
    const trigger = await screen.findByRole('button', { name: /^Usage/ });
    expect(trigger).toHaveAttribute('aria-haspopup', 'dialog');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveClass('popup-open:bg-surface-nav-selected');

    await openCard();
    expect(trigger).toHaveAttribute('aria-expanded', 'true');

    await closeCard();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
  });

  it('reaches Manage usage from the keyboard through the popover', async () => {
    renderCredits();
    const trigger = await screen.findByRole('button', { name: /^Usage/ });
    const interaction = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
    act(() => trigger.focus());
    await interaction.keyboard('{Enter}');
    const card = await screen.findByRole('dialog', { name: 'Account usage' });
    await interaction.tab();
    expect(within(card).getByRole('button', { name: 'Manage usage' })).toHaveFocus();
  });

  it('supports keyboard opening, Escape and focus return', async () => {
    renderCredits();
    const trigger = await screen.findByRole('button', { name: /^Usage/ });
    const interaction = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
    act(() => trigger.focus());
    await interaction.keyboard('{Enter}');
    expect(await screen.findByRole('dialog', { name: 'Account usage' })).toBeVisible();
    await interaction.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await waitFor(() => expect(trigger).toHaveFocus());
    act(() => jest.advanceTimersByTime(300));
    expect(screen.queryByTestId('balance-value')).not.toBeInTheDocument();
  });

  it('refreshes stale balances on reopen while reusing a fresh balance', async () => {
    renderCredits();
    let card = await openCard();
    expect(await within(card).findByTestId('balance-value')).toHaveTextContent(
      '1,900,000 credits used',
    );
    await closeCard();
    harness.getBalance.mockResolvedValue(response({ ...balance, tokenCredits: 1_500_000 }));

    card = await openCard();
    expect(within(card).getByTestId('balance-value')).toHaveTextContent('1,900,000 credits used');
    expect(harness.getBalance).toHaveBeenCalledTimes(1);
    await closeCard();
    act(() => jest.advanceTimersByTime(30_001));

    card = await openCard();
    await waitFor(() =>
      expect(within(card).getByTestId('balance-value')).toHaveTextContent('3,500,000 credits used'),
    );
    expect(harness.getBalance).toHaveBeenCalledTimes(2);
  });

  it('retries a failed balance request when reopened', async () => {
    harness.getBalance.mockRejectedValue(new Error('Balance service unavailable'));
    renderCredits();
    let card = await openCard();
    expect(await within(card).findByRole('alert')).toHaveTextContent("Couldn't load your balance");
    const attempts = harness.getBalance.mock.calls.length;
    await closeCard();
    const pending = deferred<TBalanceResponse>();
    harness.getBalance.mockReturnValue(pending.promise);

    card = await openCard();
    expect(within(card).getByTestId('balance-summary')).toHaveAttribute('aria-busy', 'true');
    pending.resolve(balance);
    expect(await within(card).findByTestId('balance-value')).toHaveTextContent(
      '1,900,000 credits used',
    );
    expect(harness.getBalance).toHaveBeenCalledTimes(attempts + 1);
  });

  it.each(['disabled', 'signed out'])('does not request a balance when %s', async (reason) => {
    if (reason === 'disabled')
      harness.getConfig.mockResolvedValue(response(config({ balanceEnabled: false })));
    if (reason === 'signed out') harness.state.authenticated = false;
    renderCredits();
    await waitFor(() =>
      expect(
        harness.client.getQueryState([
          QueryKeys.startupConfig,
          harness.state.authenticated,
          'default',
        ])?.status,
      ).toBe('success'),
    );
    expect(screen.queryByRole('button', { name: /^Usage/ })).not.toBeInTheDocument();
    expect(harness.getBalance).not.toHaveBeenCalled();
  });

  it('does not request config or balance while queries are disabled', () => {
    harness.state.queriesEnabled = false;
    renderCredits();
    expect(screen.queryByRole('button', { name: /^Usage/ })).not.toBeInTheDocument();
    expect(harness.getConfig).not.toHaveBeenCalled();
    expect(harness.getBalance).not.toHaveBeenCalled();
  });

  it('waits for config before requesting the balance', async () => {
    const pending = deferred<ReturnType<typeof config>>();
    harness.getConfig.mockReturnValue(pending.promise);
    renderCredits();
    await waitFor(() => expect(harness.getConfig).toHaveBeenCalledTimes(1));
    expect(harness.getBalance).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /^Usage/ })).not.toBeInTheDocument();
    pending.resolve(config());
    const card = await openCard();
    expect(await within(card).findByTestId('balance-value')).toHaveTextContent(
      '1,900,000 credits used',
    );
  });

  it('hides the control after a successful response with no balance record', async () => {
    harness.getBalance.mockResolvedValue(response(null));
    renderCredits();
    await waitFor(() =>
      expect(harness.client.getQueryState([QueryKeys.balance])?.status).toBe('success'),
    );
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /^Usage/ })).not.toBeInTheDocument(),
    );
    expect(harness.getBalance).toHaveBeenCalledTimes(1);
  });

  it('shows no amounts in percent mode', async () => {
    harness.getConfig.mockResolvedValue(response(config({ display: 'percent' })));
    renderCredits();
    const card = await openCard();
    expect(await within(card).findByTestId('balance-value')).toHaveTextContent('38% used');
    expect(card).not.toHaveTextContent(/credits|3,100,000|5,000,000|\$/i);
  });

  it('keeps unknown allowance distinct from zero remaining', async () => {
    harness.getConfig.mockResolvedValue(
      response({
        ...config({ display: 'percent' }),
        balance: { enabled: true, startBalance: 0, display: 'percent' },
      }),
    );
    harness.getBalance.mockResolvedValue(response({ tokenCredits: 900, autoRefillEnabled: false }));
    renderCredits();
    const card = await openCard();
    expect(await within(card).findByTestId('balance-value')).toHaveTextContent('Usage unavailable');
    expect(card).not.toHaveTextContent('0% used');
  });

  it('shows what remains when there is no allowance to measure use against', async () => {
    harness.getConfig.mockResolvedValue(
      response({
        ...config({ display: 'credits' }),
        balance: { enabled: true, startBalance: 0, display: 'credits' },
      }),
    );
    harness.getBalance.mockResolvedValue(response({ tokenCredits: 900, autoRefillEnabled: false }));
    renderCredits();
    const card = await openCard();
    expect(await within(card).findByTestId('balance-value')).toHaveTextContent('900 remaining');
  });

  it('keeps exhausted credits visible after a real failed refetch', async () => {
    harness.getBalance
      .mockResolvedValueOnce(response({ ...balance, tokenCredits: 0 }))
      .mockRejectedValue(new Error('Balance service unavailable'));
    renderCredits();
    const card = await openCard();
    expect(await within(card).findByTestId('balance-value')).toHaveTextContent(
      '5,000,000 credits used',
    );
    await act(async () => {
      await harness.client.refetchQueries({ queryKey: [QueryKeys.balance], exact: true });
    });
    expect(harness.getBalance).toHaveBeenCalledTimes(2);
    expect(harness.client.getQueryState([QueryKeys.balance])?.status).toBe('error');
    expect(within(card).getByTestId('balance-value')).toHaveTextContent('5,000,000 credits used');
    expect(within(card).getByTestId('balance-refill')).toHaveTextContent('Out of credits');
    expect(within(card).queryByRole('alert')).not.toBeInTheDocument();
    await closeCard();
    harness.getBalance.mockResolvedValue(response(balance));
    const reopened = await openCard();
    await waitFor(() =>
      expect(within(reopened).getByTestId('balance-value')).toHaveTextContent(
        '1,900,000 credits used',
      ),
    );
    expect(harness.getBalance).toHaveBeenCalledTimes(3);
  });

  it('shows loading until the balance HTTP response arrives', async () => {
    const pending = deferred<TBalanceResponse>();
    harness.getBalance.mockReturnValue(pending.promise);
    renderCredits();
    const card = await openCard();
    expect(within(card).getByTestId('balance-summary')).toHaveAttribute('aria-busy', 'true');
    expect(harness.getBalance).toHaveBeenCalledTimes(1);
    pending.resolve(balance);
    expect(await within(card).findByTestId('balance-value')).toHaveTextContent(
      '1,900,000 credits used',
    );
  });

  it('shows an alert when the initial balance request fails', async () => {
    harness.getBalance.mockRejectedValue(new Error('Balance service unavailable'));
    renderCredits();
    await waitFor(() =>
      expect(harness.client.getQueryState([QueryKeys.balance])?.status).toBe('error'),
    );
    const card = await openCard();
    expect(await within(card).findByRole('alert')).toHaveTextContent("Couldn't load your balance");
    expect(harness.getBalance).toHaveBeenCalledTimes(2);
  });

  it.each(['credits', 'currency', 'dollars'])(
    'agrees with Settings in %s mode',
    async (display) => {
      harness.getConfig.mockResolvedValue(response(config({ display })));
      renderCredits();
      const card = await openCard();
      const amount = (await within(card).findByTestId('balance-value')).textContent;
      const refill = within(card).getByTestId('balance-refill').textContent;
      const settings = render(
        <>
          <TokenCredits />
          <AutoRefill />
        </>,
        { wrapper: harness.Wrapper },
      );
      expect(await within(settings.container).findByTestId('balance-value')).toHaveTextContent(
        amount!,
      );
      expect(within(settings.container).getByTestId('balance-refill')).toHaveTextContent(refill!);
      expect(harness.getBalance).toHaveBeenCalledTimes(1);
    },
  );

  const due = '2026-06-01T00:00:00.000Z';
  const next = 'With your next message';
  it.each([
    [
      'nothing left',
      { tokenCredits: 0 },
      'Out of credits · +5,000,000 with your next message',
      next,
    ],
    [
      'a debt',
      { tokenCredits: -1_000 },
      'Out of credits · +5,000,000 with your next message',
      next,
    ],
    [
      'a debt as large as the refill',
      { tokenCredits: -5_000_000 },
      'Out of credits · Your next refill only covers what you owe',
      next,
    ],
    ['little left', { tokenCredits: 10 }, '+5,000,000 when you run out', 'When you run out'],
    [
      'nothing left before the refill is due',
      { tokenCredits: 0, lastRefill: balance.lastRefill },
      'Out of credits · +5,000,000 available in 3 days',
      new Date('2026-07-08T00:00:00.000Z').toLocaleString('en'),
    ],
    [
      'nothing left in reset mode',
      { tokenCredits: 0, refillMode: 'reset' as const },
      'Out of credits · Resets to 5,000,000 on your next request',
      new Date('2026-06-08T00:00:00.000Z').toLocaleString('en'),
    ],
  ])('says when the refill comes, with %s', async (_, over, line, row) => {
    harness.getBalance.mockResolvedValue(response({ ...balance, lastRefill: due, ...over }));
    renderCredits();
    const card = await openCard();
    expect(await within(card).findByTestId('balance-refill')).toHaveTextContent(line);
    const settings = render(
      <>
        <TokenCredits />
        <AutoRefill />
      </>,
      { wrapper: harness.Wrapper },
    );
    expect(await within(settings.container).findByTestId('balance-refill')).toHaveTextContent(line);
    expect(within(settings.container).getByRole('note')).toHaveTextContent(row);
  });

  it('says the refill is ready without amounts in percent mode', async () => {
    harness.getConfig.mockResolvedValue(response(config({ display: 'percent' })));
    harness.getBalance.mockResolvedValue(
      response({ ...balance, tokenCredits: 0, lastRefill: due }),
    );
    renderCredits();
    const card = await openCard();
    expect(await within(card).findByTestId('balance-refill')).toHaveTextContent(
      'Out of credits · Refills with your next message',
    );
  });

  it('names the refill once it comes due while Settings is open', async () => {
    harness.getBalance.mockResolvedValue(response({ ...balance, tokenCredits: 0 }));
    jest.setSystemTime(Date.parse('2026-07-07T23:59:30.000Z'));
    render(<AutoRefill />, { wrapper: harness.Wrapper });
    expect(await screen.findByRole('note')).toHaveTextContent(
      new Date('2026-07-08T00:00:00.000Z').toLocaleString('en'),
    );
    act(() => jest.advanceTimersByTime(60_000));
    expect(screen.getByRole('note')).toHaveTextContent(next);
  });

  it('describes the labeled card with its refill line', async () => {
    harness.getBalance.mockResolvedValue(
      response({ ...balance, tokenCredits: 0, lastRefill: due }),
    );
    render(<Credits labels />, { wrapper: harness.Wrapper });
    const card = await screen.findByTestId('account-usage-button');
    await waitFor(() =>
      expect(card).toHaveAccessibleDescription('+5,000,000 with your next message'),
    );
  });

  it('agrees with Settings when the refill amount is not positive', async () => {
    harness.getBalance.mockResolvedValue(response({ ...balance, refillAmount: 0 }));
    renderCredits();
    const card = await openCard();
    expect(await within(card).findByTestId('balance-refill')).toHaveTextContent(
      "Doesn't refill automatically",
    );
    const settings = render(<AutoRefill alone />, { wrapper: harness.Wrapper });
    expect(await within(settings.container).findByText('Auto-refill is disabled')).toBeVisible();
    expect(settings.container).not.toHaveTextContent('Error loading auto-refill settings.');
  });

  it('shows the auto-refill row loading without the balance row', async () => {
    const pending = deferred<TBalanceResponse>();
    harness.getBalance.mockReturnValue(pending.promise);
    const settings = render(<AutoRefill />, { wrapper: harness.Wrapper });
    await waitFor(() => expect(harness.getBalance).toHaveBeenCalledTimes(1));
    expect(within(settings.container).getByTestId('auto-refill-loading')).toBeInTheDocument();
    pending.resolve(balance);
    await waitFor(() =>
      expect(
        within(settings.container).queryByTestId('auto-refill-loading'),
      ).not.toBeInTheDocument(),
    );
    expect(harness.getBalance).toHaveBeenCalledTimes(1);
  });

  it('shows the auto-refill error without the balance row', async () => {
    harness.getBalance.mockRejectedValue(new Error('Balance service unavailable'));
    const settings = render(<AutoRefill />, { wrapper: harness.Wrapper });
    expect(await within(settings.container).findByRole('alert')).toHaveTextContent(
      'Error loading auto-refill settings.',
    );
    expect(harness.getBalance).toHaveBeenCalledTimes(1);
  });
});
