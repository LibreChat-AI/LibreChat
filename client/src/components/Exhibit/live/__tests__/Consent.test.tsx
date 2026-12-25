import { useSyncExternalStore } from 'react';
import { RecoilRoot } from 'recoil';
import { QueryKeys } from 'librechat-data-provider';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import type { TLiveOffer, TLiveQuestion } from 'librechat-data-provider';
import type { LiveSession, LiveState } from '../session';
import Consent from '../Consent';

const offer = (name: string, change: Partial<TLiveOffer> = {}): TLiveOffer => ({
  name,
  tool: name,
  params: {},
  arguments: {},
  kind: 'reads',
  isShared: false,
  isAllowed: false,
  owner: 'deployment',
  server: 'warehouse',
  ...change,
});
const question = (offers: TLiveOffer[], change: Partial<TLiveQuestion> = {}): TLiveQuestion => ({
  offers,
  user: 'ana',
  missing: [],
  stamp: 'one',
  isAnswered: false,
  maker: { id: 'alex', name: 'Alex Kim' },
  publisher: { id: 'sam', name: 'Sam \u202Eeel' },
  publishedAt: '2026-12-12T09:00:00.000Z',
  ...change,
});

function setup(first: Partial<LiveState>, change: Partial<LiveSession> = {}) {
  let state: LiveState = { browser: 'able', problems: new Map(), ...first };
  const listeners = new Set<() => void>();
  const set = (next: Partial<LiveState>) => {
    state = { ...state, ...next };
    listeners.forEach((listener) => listener());
  };
  const session: LiveSession = {
    read: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    answer: jest.fn(),
    refresh: jest.fn(),
    restart: jest.fn(),
    checkAgain: jest.fn(),
    review: jest.fn(),
    dismiss: jest.fn(),
    ask: jest.fn(async () => 'asked' as const),
    allow: jest.fn(async () => 'saved' as const),
    withdraw: jest.fn(async () => true),
    ...change,
  };
  const client = new QueryClient();
  client.setQueryData([QueryKeys.user], { id: 'ana' });
  const Host = () => {
    const now = useSyncExternalStore(session.subscribe, session.read);
    return <Consent session={session} state={now} title="Sales" onClosed={() => {}} />;
  };
  render(
    <RecoilRoot>
      <QueryClientProvider client={client}>
        <Host />
      </QueryClientProvider>
    </RecoilRoot>,
  );
  return { session, set };
}

const button = (name: string) => screen.getByRole('button', { name });
const tick = (name: RegExp) => screen.getByRole('checkbox', { name });
const armed = () => waitFor(() => expect(button('Allow')).toBeEnabled(), { timeout: 2_000 });

it.each([
  ['an own page', {}, 'You made this page with an agent.'],
  ['a copy', { isCopy: true as const }, 'This is your copy of another page.'],
])('says of %s where it comes from', (_name, change, text) => {
  const me = { id: 'ana', name: 'Ana' };
  setup({
    dialog: 'page',
    question: question([offer('report')], { maker: me, publisher: me, ...change }),
  });
  expect(screen.getByRole('dialog')).toHaveTextContent(text);
});

it('says whose page it is and shows everything a call will send', () => {
  const params: TLiveOffer['params'] = {
    region: { type: 'enum', values: ['EU', 'US\u200B', 7] },
    from: { type: 'date', min: '2026-01-01', max: '2026-12-31' },
    top: { type: 'integer', min: 1, max: 50 },
    open: { type: 'boolean' },
  };
  const long = `SELECT 1\n${'x'.repeat(3_000)}`;
  setup({
    dialog: 'page',
    question: question([
      offer('report', {
        getsSignIn: true,
        params,
        arguments: { query: long, filter: { a: [1, null] } },
      }),
      offer('tickets', { owner: 'other', ownerName: 'Lee', isShared: true, kind: 'silent' }),
    ]),
  });
  const dialog = screen.getByRole('dialog', { name: 'Let this page read data for you?' });
  expect(dialog).toHaveTextContent('Another person made this page. It is not from LibreChat.');
  const names = [...dialog.querySelectorAll('bdi')].map(({ textContent }) => textContent);
  expect(names.slice(0, 3)).toEqual(['Sales', 'Alex Kim', 'Sam U+202Eeel']);
  const [report, tickets] = within(dialog)
    .getAllByRole('checkbox')
    .map((box) => box.closest('li'));
  expect(report?.textContent).toContain(long);
  expect(report?.textContent).toContain(JSON.stringify({ a: [1, null] }, null, 2));
  for (const text of ['EU', 'USU+200B', '7', 'a day from 2026-01-01 to 2026-12-31']) {
    expect(report).toHaveTextContent(text);
  }
  expect(report).toHaveTextContent('a number from 1 to 50');
  expect(report).toHaveTextContent('yes or no');
  expect(tickets).toHaveTextContent('Another person has shared this server and can change it.');
  expect(tickets).toHaveTextContent('one account for everybody');
  expect(tickets).toHaveTextContent('Shared by: Lee');
  const signIn = 'This server gets your company sign-in and can act as you with it.';
  expect(report).toHaveTextContent(signIn);
  expect(tickets).not.toHaveTextContent(signIn);
  expect(tickets).toHaveTextContent('LibreChat cannot tell whether this only reads');
});

it('ticks what only reads, waits a moment, and sends what is chosen', async () => {
  const { session } = setup({
    dialog: 'page',
    question: question([offer('report'), offer('tickets', { kind: 'silent' })]),
  });
  expect(screen.getByText('Let this page read data for you?')).toHaveFocus();
  expect(button('Allow')).toBeDisabled();
  expect(tick(/report/)).toBeChecked();
  expect(tick(/tickets/)).not.toBeChecked();
  await armed();
  await userEvent.click(tick(/report/));
  expect(button('Allow')).toBeDisabled();
  await userEvent.click(tick(/tickets/));
  await userEvent.click(button('Allow'));
  expect(session.allow).toHaveBeenCalledWith(['tickets']);
});

it('cannot be allowed by the second click on a question that was in front of it', async () => {
  setup({ dialog: 'page', question: question([offer('report')]) });
  await armed();
  const link = document.body.appendChild(document.createElement('button'));
  act(() => {
    link.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
  });
  expect(button('Allow')).toBeDisabled();
  link.remove();
  act(() => {
    tick(/report/).dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
  });
  expect(button('Allow')).toBeDisabled();
  await armed();
});

it('has to be looked at again when something has changed', async () => {
  const allow = jest.fn(async () => {
    set({ question: question([offer('report', { kind: 'silent' })], { stamp: 'two' }) });
    return 'changed' as const;
  });
  const { set } = setup({ dialog: 'page', question: question([offer('report')]) }, { allow });
  await armed();
  await userEvent.click(button('Allow'));
  expect(await screen.findByRole('alert')).toHaveTextContent('Something has changed');
  expect(button('Allow')).toBeDisabled();
  expect(tick(/report/)).not.toBeChecked();
});

it('marks what is new beside what was allowed before', () => {
  setup({
    dialog: 'page',
    question: question([offer('report', { isAllowed: true }), offer('orders')]),
  });
  const marks = screen.getAllByText('New or changed');
  expect(marks).toHaveLength(1);
  expect(marks[0].closest('li')).toHaveTextContent('orders');
});

it('says no with a button and with Escape', async () => {
  const { session } = setup({ dialog: 'page', question: question([offer('report')]) });
  await userEvent.click(button('Not now'));
  await userEvent.keyboard('{Escape}');
  expect(session.dismiss).toHaveBeenCalledTimes(2);
  expect(session.allow).not.toHaveBeenCalled();
});

it('shows a person what they have allowed, and takes it back', async () => {
  const ask = jest.fn(async () => {
    await Promise.resolve();
    set({ question: question([offer('report', { isAllowed: true }), offer('orders')]) });
    return 'asked' as const;
  });
  const { session, set } = setup({ dialog: 'person' }, { ask });
  expect(await screen.findByRole('checkbox', { name: /report/ })).toBeChecked();
  expect(tick(/orders/)).not.toBeChecked();
  expect(screen.queryByText('New or changed')).toBeNull();
  await userEvent.click(button('Take everything back'));
  expect(session.withdraw).toHaveBeenCalledTimes(1);
});

it('lets a person take it back also when it cannot be shown', async () => {
  const { session } = setup(
    { dialog: 'person' },
    { ask: async () => 'off', withdraw: jest.fn(async () => false) },
  );
  expect(await screen.findByRole('alert')).toHaveTextContent('Live data is switched off');
  await userEvent.click(button('Take everything back'));
  expect(session.withdraw).toHaveBeenCalledTimes(1);
  expect(await screen.findByText('That could not be taken back. Try again.')).toBeInTheDocument();
});
