import jwt from 'jsonwebtoken';
import {
  AGENT_TRIGGER_SCOPE,
  FIXED_SCHEDULE_DISPATCH_PATH,
  generateFixedScheduleToken,
  verifyFixedScheduleToken,
  selectTriggerJwtKey,
  generateAgentTriggerToken,
  generateShortLivedToken,
  isAgentTriggerRequest,
} from './jwt';

function request(token: string, marker = true) {
  return {
    headers: {
      ...(marker && { 'x-lc-agent-trigger': '1' }),
      authorization: `Bearer ${token}`,
    },
  };
}

describe('agent trigger identity', () => {
  const original = process.env.JWT_SECRET;

  beforeAll(() => {
    process.env.JWT_SECRET = 'test-secret';
  });

  afterAll(() => {
    if (original == null) {
      delete process.env.JWT_SECRET;
    } else {
      process.env.JWT_SECRET = original;
    }
  });

  it('recognizes only a signed trigger scope with its transport marker', () => {
    const trigger = generateAgentTriggerToken('user-1');
    const ordinary = generateShortLivedToken('user-1');

    expect(isAgentTriggerRequest(request(trigger))).toBe(true);
    expect(isAgentTriggerRequest(request(trigger, false))).toBe(false);
    expect(isAgentTriggerRequest(request(ordinary))).toBe(false);
    expect(isAgentTriggerRequest(request('invalid'))).toBe(false);
  });

  it('uses the dedicated trigger scope without changing ordinary tokens', () => {
    const trigger = generateAgentTriggerToken('user-1');
    const payload = JSON.parse(Buffer.from(trigger.split('.')[1], 'base64url').toString()) as {
      id: string;
      scope: string;
    };

    expect(payload).toMatchObject({ id: 'user-1', scope: AGENT_TRIGGER_SCOPE });
    expect(generateShortLivedToken('user-1')).not.toBe(trigger);
  });
  it('cannot downgrade a fixed bearer to the signing key used by legacy chat or auth', () => {
    const principal = { userId: 'user-1', tenantId: 'tenant-1' };
    const bearer = generateFixedScheduleToken(principal, 'body');
    const fixed = {
      ...request(bearer),
      method: 'POST',
      originalUrl: `/base${FIXED_SCHEDULE_DISPATCH_PATH}`,
    };
    const key = selectTriggerJwtKey(fixed, 'test-secret');
    expect(jwt.verify(bearer, key!)).toMatchObject({ id: 'user-1' });
    expect(() => jwt.verify(bearer, 'test-secret')).toThrow('invalid signature');
    expect(
      selectTriggerJwtKey({ ...fixed, originalUrl: '/api/agents/chat/agents' }, 'test-secret'),
    ).toBe('test-secret');
    expect(
      verifyFixedScheduleToken(
        fixed,
        { id: principal.userId, tenantId: principal.tenantId },
        'changed',
      ),
    ).toBe(false);
    expect(
      verifyFixedScheduleToken(fixed, { id: principal.userId, tenantId: 'other' }, 'body'),
    ).toBe(false);
  });
});
