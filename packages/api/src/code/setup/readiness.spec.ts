import { codeBrowserSetupSchema } from 'librechat-data-provider';
import type { SetupOffer, SetupPlane } from './policy';
import { createSetupReadiness } from './readiness';

const FAST = 'https://fast.example.com';
const SLOW = 'https://slow.example.com';

function plane(baseURL: string): SetupPlane {
  return {
    id: baseURL,
    name: baseURL,
    type: 'attached',
    owner: 'deployment',
    baseURL,
    pairing: { tokenEnv: 'ADMIN', allowPrincipalWorkers: true },
  };
}

function offer(baseURLs: string[], settings: { readyWaitMs?: number; readyCacheMs?: number } = {}) {
  const config = {
    ...codeBrowserSetupSchema.parse(settings),
    instance: 'https://chat.example.com',
  };
  return { config, planes: baseURLs.map(plane) } satisfies SetupOffer;
}

function setup(answer: (baseURL: string) => Promise<string>) {
  const capabilities = jest.fn(answer);
  const ready = createSetupReadiness({ bridge: { capabilities }, readSecret: () => 'secret' });
  return { capabilities, ready };
}

const hang = () => new Promise<string>(() => undefined);
const refuse = () => Promise.reject(new Error('404'));

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

test('says yes as soon as one control plane is ready', async () => {
  const { ready } = setup((url) => (url === FAST ? Promise.resolve(url) : hang()));
  await expect(ready(offer([SLOW, FAST]))).resolves.toBe(true);
});

test('says no only after every control plane has answered', async () => {
  const late = () => new Promise<string>((resolve) => setTimeout(resolve, 500, SLOW));
  const { ready } = setup((url) => (url === FAST ? refuse() : late()));
  const answer = ready(offer([FAST, SLOW]));
  await jest.advanceTimersByTimeAsync(500);
  await expect(answer).resolves.toBe(true);
  await expect(setup(refuse).ready(offer([FAST, SLOW]))).resolves.toBe(false);
});

test('waits for a first answer no longer than configured', async () => {
  const { ready } = setup(hang);
  const settled = jest.fn();
  void ready(offer([SLOW], { readyWaitMs: 200 })).then(settled);
  await jest.advanceTimersByTimeAsync(199);
  expect(settled).not.toHaveBeenCalled();
  await jest.advanceTimersByTimeAsync(1);
  expect(settled).toHaveBeenCalledWith(false);
});

test.each([
  ['a yes for the configured time', (url: string) => Promise.resolve(url), 60_000, 60_000],
  ['a no for 30 seconds', refuse, 60_000, 30_000],
  ['a no no longer than a yes', refuse, 5_000, 5_000],
])('keeps %s', async (_name, answer, readyCacheMs, kept) => {
  const { ready, capabilities } = setup(answer);
  const asked = offer([FAST], { readyCacheMs });
  await ready(asked);
  await jest.advanceTimersByTimeAsync(kept - 1);
  await ready(asked);
  expect(capabilities).toHaveBeenCalledTimes(1);
  await jest.advanceTimersByTimeAsync(1);
  await ready(asked);
  expect(capabilities).toHaveBeenCalledTimes(2);
});

test('uses the old answer while a slow Code API is asked again, once', async () => {
  let slow = false;
  let fail: (error: Error) => void = () => undefined;
  const { ready, capabilities } = setup((url) =>
    slow ? new Promise((_resolve, reject) => (fail = reject)) : Promise.resolve(url),
  );
  const asked = offer([FAST]);
  await ready(asked);
  slow = true;
  await jest.advanceTimersByTimeAsync(300_000);
  await expect(ready(asked)).resolves.toBe(true);
  await expect(ready(asked)).resolves.toBe(true);
  expect(capabilities).toHaveBeenCalledTimes(2);
  fail(new Error('timeout'));
  await jest.advanceTimersByTimeAsync(0);
  await expect(ready(asked)).resolves.toBe(false);
  expect(capabilities).toHaveBeenCalledTimes(2);
});
