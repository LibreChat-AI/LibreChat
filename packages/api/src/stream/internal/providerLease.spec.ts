import { monitorProviderLease } from './providerLease';

afterEach(() => jest.useRealTimers());

it.each([
  ['slow drain', 0, true, false, true],
  ['drain started after expiry', 110, true, false, true],
  ['superseded drain', 0, false, false, false],
  ['aborted drain', 0, true, true, false],
] as const)('checks detached dispatch after %s', (_, delay, marked, abort, allowed) => {
  jest.useFakeTimers();
  const controller = new AbortController();
  const renew = () => new Promise<boolean>(() => undefined);
  const lease = monitorProviderLease({
    ttlMs: 100,
    startedAt: performance.now(),
    signal: controller.signal,
    renew,
    lost: jest.fn(),
  });
  expect(lease.canDispatch()).toBe(true);
  jest.advanceTimersByTime(delay);
  const confirm = lease.beginDrain();
  expect(lease.canDispatch()).toBe(false);
  jest.advanceTimersByTime(110);
  expect(lease.canDispatchDetached()).toBe(false);
  if (abort) controller.abort();
  confirm(marked);
  expect(lease.canDispatchDetached()).toBe(allowed);
  expect(lease.canDispatch()).toBe(false);
});
