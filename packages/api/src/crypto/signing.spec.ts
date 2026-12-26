import jwt from 'jsonwebtoken';
import { agentSigningKeys, readActionSignInState, signActionSignInState } from './signing';

const state = { nonce: 'n', user: 'user-1', action_id: 'action-1' };
const before = { JWT_SECRET: 'login-key' };
const after = { AGENT_SIGNING_KEY: 'signing-key', JWT_SECRET: 'login-key' };

describe('the keys for what a run signs', () => {
  it('are the login key alone until a key of their own is set', () => {
    const use = 'session-cursor';
    expect(agentSigningKeys(before, use)).toEqual(['login-key']);
    expect(agentSigningKeys({ ...before, AGENT_SIGNING_KEY: ' ' }, use)).toEqual(['login-key']);
    expect(agentSigningKeys(after, use)).toEqual([expect.any(String), 'login-key']);
  });

  it('are another one for each use, and never the configured key itself', () => {
    const uses = ['action-sign-in', 'mcp-app-binding', 'session-cursor'] as const;
    const keys = uses.map((use) => agentSigningKeys(after, use)[0]);
    expect(new Set([...keys, 'signing-key', 'login-key']).size).toBe(5);
    expect(uses.map((use) => agentSigningKeys(after, use)[0])).toEqual(keys);
  });

  it('sign a sign-in link as before while there is only the login key', () => {
    const claims = jwt.verify(signActionSignInState(state, before), 'login-key');
    expect(claims).toEqual({ ...state, iat: expect.any(Number), exp: expect.any(Number) });
  });

  it('accept nothing as a sign-in link that names another purpose, or none', () => {
    const [key] = agentSigningKeys(after, 'action-sign-in');
    for (const options of [{}, { audience: 'other' }]) {
      expect(() => readActionSignInState(jwt.sign(state, key, options), after)).toThrow();
    }
  });

  it('let a process without the login key sign what the web process accepts', () => {
    const signed = signActionSignInState(state, { AGENT_SIGNING_KEY: 'signing-key' });
    expect(readActionSignInState(signed, after)).toMatchObject(state);
    expect(() => readActionSignInState(signed, before)).toThrow('invalid signature');
  });

  it('still accept a sign-in that began before the key was set', () => {
    expect(readActionSignInState(signActionSignInState(state, before), after)).toMatchObject(state);
  });

  it('sign and accept nothing when there are none', () => {
    expect(() => signActionSignInState(state, {})).toThrow('AGENT_SIGNING_KEY or JWT_SECRET');
    expect(() => readActionSignInState('anything', {})).toThrow('No key');
  });
});
