import { logger, tenantStorage } from '@librechat/data-schemas';
import type { GrantOwner } from './renewal';
import { createSignInRenewal } from './renewal';

const getAppConfig = async () => ({});
const settle = () => new Promise((resolve) => setImmediate(resolve));

afterEach(() => jest.restoreAllMocks());

it('renews every kind for the person who signed in, within their tenant', async () => {
  const seen: Array<[GrantOwner, string | undefined]> = [];
  const renewal = async (owner: GrantOwner) => {
    seen.push([owner, tenantStorage.getStore()?.tenantId]);
  };
  const onSignIn = createSignInRenewal({
    getAppConfig,
    renewals: { schedules: () => renewal, subscriptions: () => renewal },
  });
  onSignIn({ _id: 'user-1', tenantId: 'tenant-1' });
  onSignIn({ _id: 'user-2' });
  await settle();
  const [first, second] = [
    [{ ownerId: 'user-1', tenantId: 'tenant-1' }, 'tenant-1'],
    [{ ownerId: 'user-2', tenantId: null }, undefined],
  ];
  expect(seen).toEqual([first, first, second, second]);
});

it('never fails the sign-in, and one kind failing leaves the other', async () => {
  const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
  const works = jest.fn(async () => undefined);
  const onSignIn = createSignInRenewal({
    getAppConfig,
    renewals: {
      unbuilt: () => {
        throw new Error('no such module');
      },
      failing: () => async () => {
        throw new Error('mongodb://secret');
      },
      works: () => works,
    },
  });
  expect(() => onSignIn({ _id: 'user-1' })).not.toThrow();
  await settle();
  expect(works).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(warn.mock.calls)).not.toContain('secret');
});

it('is not waited for, and is told to stop once it takes too long', async () => {
  let aborted = false;
  const onSignIn = createSignInRenewal({
    getAppConfig: async () => ({
      endpoints: { agents: { signInRenewal: { concurrency: 7, timeoutSeconds: 0.01 } } },
    }),
    renewals: {
      slow:
        () =>
        (_owner, { signal, concurrency }) =>
          new Promise((resolve) => {
            expect(concurrency).toBe(7);
            signal.addEventListener('abort', () => {
              aborted = true;
              resolve();
            });
          }),
    },
  });
  onSignIn({ _id: 'user-1' });
  expect(aborted).toBe(false);
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(aborted).toBe(true);
});

it('has nothing to do for a sign-in that names nobody', async () => {
  const build = jest.fn();
  createSignInRenewal({ getAppConfig, renewals: { schedules: build } })(undefined);
  await settle();
  expect(build).not.toHaveBeenCalled();
});
