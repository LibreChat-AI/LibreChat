import { Keyv } from 'keyv';
import { RUN_TICKET_LIFETIME_MS } from './ticket';
import { createTicketLedger } from './ledger';

const HOUR_MS = 60 * 60 * 1000;

function setup() {
  const store = new Keyv();
  return { store, ledger: createTicketLedger(() => store) };
}

afterEach(() => jest.useRealTimers());

it('says when a run ended, or which generation says so', async () => {
  const { ledger } = setup();
  expect(await ledger.read('ticket')).toBeUndefined();
  await ledger.follow('ticket', { streamId: 'chat', createdAt: 7 });
  expect(await ledger.read('ticket')).toEqual({ streamId: 'chat', createdAt: 7 });
  await ledger.end('ticket');
  expect(await ledger.read('ticket')).toEqual(expect.any(Number));
});

it('keeps the first end through concurrent reports and a delayed first reply', async () => {
  const { ledger } = setup();
  const first = Date.now() - HOUR_MS;
  await Promise.all([
    ledger.end('ticket', first),
    ledger.end('ticket'),
    ledger.follow('ticket', { streamId: 'chat', createdAt: 7 }),
  ]);
  expect(await ledger.read('ticket')).toBe(first);
});

it('remembers an ended run for as long as its ticket is still signed', async () => {
  jest.useFakeTimers();
  const { ledger } = setup();
  await ledger.end('ticket');
  jest.advanceTimersByTime(RUN_TICKET_LIFETIME_MS - 1);
  expect(await ledger.read('ticket')).toEqual(expect.any(Number));
  expect(RUN_TICKET_LIFETIME_MS).toBe(24 * HOUR_MS);
});

it('lets the runs of a user renew early once a minute', async () => {
  jest.useFakeTimers();
  const { ledger } = setup();
  expect(await ledger.claimRenewal('user-1')).toBe(true);
  expect(await ledger.claimRenewal('user-1')).toBe(false);
  expect(await ledger.claimRenewal('user-2')).toBe(true);
  jest.advanceTimersByTime(60_001);
  expect(await ledger.claimRenewal('user-1')).toBe(true);
});

it('does not take a store that cannot be read for one that knows nothing', async () => {
  const { store, ledger } = setup();
  jest.spyOn(store, 'get').mockRejectedValue(new Error('store is down'));
  await expect(ledger.read('ticket')).rejects.toThrow('store is down');
});
