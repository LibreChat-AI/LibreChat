import { Keyv } from 'keyv';
import type { ActionToken, ActionTokenRequest } from './tokens';
import {
  ActionSignInUnattendedError,
  assertActionSignInAttended,
  completeActionSignIn,
  createActionSignIn,
} from './signin';
import { FlowStateManager } from '~/flow/manager';

describe('waiting for a sign-in to the service of an action', () => {
  const id = 'user-1:action-1';
  const tokens = { access_token: 'access-secret', refresh_token: 'refresh-secret' };
  const limits = { timeoutMs: 5 };
  let store: Map<string, string>;
  let flows: FlowStateManager;
  let read: jest.Mock<Promise<ActionToken | undefined>, [ActionTokenRequest]>;
  const wait = (signal?: AbortSignal) => {
    const signIn = createActionSignIn({ read, getFlows: () => flows })({
      userId: 'user-1',
      action: { action_id: 'action-1', agent_id: 'agent-1' },
      metadata: { oauth_client_id: 'client', oauth_client_secret: 'opened' },
      encrypted: { oauth_client_secret: 'encrypted' },
      limits,
    });
    const waiting = signIn.wait({ state: 'state-1' }, signal);
    /** A case looks at the failure only once it has caused it. */
    waiting.catch(() => undefined);
    return waiting;
  };
  /** What the callback route does once it has stored the tokens. */
  const complete = async () => {
    const flow = await flows.getFlowState(id, 'oauth');
    await completeActionSignIn(flows, { identifier: id, metadata: flow!.metadata, tokens });
  };
  const begun = async () => {
    while (!(await flows.getFlowState(id, 'oauth'))) await new Promise(setImmediate);
  };

  beforeEach(() => {
    store = new Map();
    flows = new FlowStateManager(new Keyv({ store }), { ttl: 60_000, ci: true });
    read = jest.fn().mockResolvedValue({ access_token: 'stored' });
  });

  it('reads the token where it is stored, for everyone who waits, and leaves none in the flow', async () => {
    const waiting = Promise.all([wait(), wait()]);
    await begun();
    expect(read).not.toHaveBeenCalled();
    await complete();
    await expect(waiting).resolves.toEqual([
      { access_token: 'stored' },
      { access_token: 'stored' },
    ]);
    expect(read).toHaveBeenCalledWith({
      userId: 'user-1',
      actionId: 'action-1',
      agentId: 'agent-1',
      metadata: { oauth_client_id: 'client', oauth_client_secret: 'encrypted' },
      limits,
      signal: undefined,
    });
    expect([...store.values()].join()).not.toContain('secret');
  });

  it('finishes a sign-in that was begun by a version which expects the token in the flow', async () => {
    const before = flows.createFlow(id, 'oauth', { state: 'state-1' });
    await begun();
    const joined = wait();
    await complete();
    await expect(before).resolves.toEqual(tokens);
    await expect(joined).resolves.toEqual({ access_token: 'stored' });
  });

  it('fails when the sign-in is refused', async () => {
    const waiting = wait();
    await begun();
    await flows.failFlow(id, 'oauth', 'access_denied');
    await expect(waiting).rejects.toThrow('access_denied');
    expect(read).not.toHaveBeenCalled();
  });

  it('fails when nobody signs in in time', async () => {
    flows = new FlowStateManager(new Keyv({ store }), {
      ttl: 60_000,
      monitorTimeout: 1,
      ci: true,
    });
    await expect(wait()).rejects.toThrow('timed out');
    expect(read).not.toHaveBeenCalled();
  });

  it('leaves the sign-in to the others when one run is stopped', async () => {
    const stop = new AbortController();
    const stopped = wait(stop.signal);
    const other = wait();
    await begun();
    stop.abort();
    await expect(stopped).rejects.toThrow();
    expect(read).not.toHaveBeenCalled();
    await complete();
    await expect(other).resolves.toEqual({ access_token: 'stored' });
  });

  it('fails when no token is stored after all, or it cannot be read', async () => {
    read.mockResolvedValueOnce(undefined);
    const missing = wait();
    await begun();
    await complete();
    await expect(missing).rejects.toThrow('No token is stored');
  });
});

describe('assertActionSignInAttended', () => {
  it('refuses with a typed error on a run nobody can sign in for', () => {
    expect(() => assertActionSignInAttended(true)).toThrow(ActionSignInUnattendedError);
    try {
      assertActionSignInAttended(true);
    } catch (error) {
      expect(error).toMatchObject({
        name: 'ActionSignInUnattendedError',
        code: 'action_reauth_required',
      });
    }
  });

  it.each([false, undefined])('lets a prompt through when unattended is %s', (unattended) => {
    expect(() => assertActionSignInAttended(unattended)).not.toThrow();
  });
});
