import { createHash } from 'node:crypto';
import type { Inbound, Verified } from '../provider';
import type { Payload } from './fixtures.helper';
import type { Clock } from './provider';
import {
  accessChanged,
  commentCreated,
  issueCreated,
  issueUpdated,
  sessionCreated,
  sessionPrompted,
  appRevoked,
  WORKSPACE,
  SENT_AT,
  SECRET,
  signed,
} from './fixtures.helper';
import { lifecycle, linear as registered, TOLERANCE_MS, verify } from './provider';

/**
 * The provider as ingress asks it: `verify` judged against a clock, with the deployment's
 * tolerance where `toleranceMs` sets one and Linear's minute otherwise.
 */
function createLinear(options: { now?: () => number; toleranceMs?: number } = {}) {
  const clock = (): Clock => ({
    now: (options.now ?? Date.now)(),
    ...(options.toleranceMs != null && { toleranceMs: options.toleranceMs }),
  });
  return {
    ...registered,
    verify: (inbound: Inbound, secret: string) => verify(inbound, secret, clock()),
    lifecycle,
  };
}

const at = (offset = 0) => ({ now: () => SENT_AT + offset });

function pass(payload: Payload, options = at()): Verified {
  const verdict = createLinear(options).verify(signed(payload), SECRET);
  if (!verdict.ok) {
    throw new Error(`expected a verified delivery, got ${verdict.error.reason}`);
  }
  return verdict.value;
}

function reason(verdict: ReturnType<ReturnType<typeof createLinear>['verify']>): string {
  return verdict.ok ? 'ok' : verdict.error.reason;
}

describe('verifying a Linear delivery', () => {
  it('passes a body signed with the secret and names what it verified', () => {
    const inbound = signed(issueCreated());
    const verdict = createLinear(at()).verify(inbound, SECRET);
    expect(verdict).toEqual({
      ok: true,
      value: {
        provider: 'linear',
        digest: createHash('sha256').update(inbound.body).digest('hex'),
        key: expect.stringMatching(/^[0-9a-f]{64}$/),
        delivery: '234d1a4e-b617-4388-90fe-adc3633d6b72',
        event: 'Issue',
      },
    });
  });

  it('accepts the signature in upper case, as hex compares', () => {
    const inbound = signed(issueCreated());
    const upper = String(inbound.headers['linear-signature']).toUpperCase();
    const verdict = createLinear(at()).verify(
      { ...inbound, headers: { ...inbound.headers, 'linear-signature': upper } },
      SECRET,
    );
    expect(verdict.ok).toBe(true);
  });

  it('rejects a delivery with no signature, a repeated one, or one that is not 64 hex digits', () => {
    const linear = createLinear(at());
    const inbound = signed(issueCreated());
    const without = { ...inbound.headers, 'linear-signature': undefined };
    expect(reason(linear.verify({ ...inbound, headers: without }, SECRET))).toBe('missing');
    const signature = String(inbound.headers['linear-signature']);
    const twice = { ...inbound.headers, 'linear-signature': [signature, signature] };
    expect(reason(linear.verify({ ...inbound, headers: twice }, SECRET))).toBe('malformed');
    for (const bad of ['', 'sha256=' + signature, signature.slice(1), signature + '0', 'zz']) {
      const headers = { ...inbound.headers, 'linear-signature': bad };
      expect(reason(linear.verify({ ...inbound, headers }, SECRET))).toBe('malformed');
    }
  });

  it('rejects a body signed with another secret', () => {
    const inbound = signed(issueCreated(), { secret: 'someone-elses-secret' });
    expect(reason(createLinear(at()).verify(inbound, SECRET))).toBe('mismatch');
  });

  it('checks the bytes as they arrived, so a re-serialized copy does not verify', () => {
    const inbound = signed(issueCreated());
    const reprinted = new TextEncoder().encode(
      JSON.stringify(JSON.parse(new TextDecoder().decode(inbound.body)), null, 1),
    );
    expect(reason(createLinear(at()).verify({ ...inbound, body: reprinted }, SECRET))).toBe(
      'mismatch',
    );
  });

  it('throws for an empty secret instead of verifying against nothing', () => {
    expect(() => createLinear(at()).verify(signed(issueCreated()), '')).toThrow(
      'A webhook secret is required',
    );
  });

  it('carries neither the secret nor the body in a rejection', () => {
    const verdict = createLinear(at()).verify(signed(issueCreated(), { secret: 'other' }), SECRET);
    expect(JSON.stringify(verdict)).toBe(
      '{"ok":false,"error":{"code":"signature","reason":"mismatch"}}',
    );
  });

  it('leaves out a delivery id or an entity name that is not a short plain token', () => {
    const inbound = signed(issueCreated(), {
      headers: { 'linear-delivery': 'id with spaces\n', 'linear-event': 'Issue; drop' },
    });
    const verdict = createLinear(at()).verify(inbound, SECRET);
    expect(verdict.ok && 'delivery' in verdict.value).toBe(false);
    expect(verdict.ok && 'event' in verdict.value).toBe(false);
  });
});

describe("a delivery's signed time", () => {
  it('passes up to the tolerance either side of the clock, and no further', () => {
    const inbound = signed(issueCreated());
    expect(TOLERANCE_MS).toBe(60_000);
    expect(reason(createLinear(at(60_000)).verify(inbound, SECRET))).toBe('ok');
    expect(reason(createLinear(at(60_001)).verify(inbound, SECRET))).toBe('stale');
    expect(reason(createLinear(at(-60_000)).verify(inbound, SECRET))).toBe('ok');
    expect(reason(createLinear(at(-60_001)).verify(inbound, SECRET))).toBe('stale');
  });

  it('uses the tolerance it is given', () => {
    const inbound = signed(issueCreated());
    const hour = { toleranceMs: 3_600_000 };
    expect(reason(createLinear({ ...at(3_600_000), ...hour }).verify(inbound, SECRET))).toBe('ok');
    expect(reason(createLinear({ ...at(3_600_001), ...hour }).verify(inbound, SECRET))).toBe(
      'stale',
    );
    expect(reason(createLinear({ ...at(1), toleranceMs: 0 }).verify(inbound, SECRET))).toBe(
      'stale',
    );
  });

  it('reads the time from the signed body and never from the unsigned header', () => {
    const late = SENT_AT + 3_600_000;
    const inbound = signed(issueCreated(), { headers: { 'linear-timestamp': String(late) } });
    expect(reason(createLinear({ now: () => late }).verify(inbound, SECRET))).toBe('stale');
  });

  it('rejects a signed body that does not say when it was sent', () => {
    const linear = createLinear(at());
    for (const stamp of [undefined, null, '1796040000000', 1.5, 0, -5, Number.MAX_VALUE]) {
      const payload = { ...issueCreated(), webhookTimestamp: stamp } as Payload;
      expect(reason(linear.verify(signed(payload), SECRET))).toBe('undated');
    }
    for (const text of ['not json', '[]', '"text"', '42', 'null']) {
      expect(reason(linear.verify(signed(text), SECRET))).toBe('undated');
    }
  });

  it('checks the signature before the time, so a stranger learns nothing about the clock', () => {
    const inbound = signed(issueCreated(), { secret: 'other' });
    expect(reason(createLinear(at(86_400_000)).verify(inbound, SECRET))).toBe('mismatch');
  });
});

describe('reading a verified Linear delivery', () => {
  it('reads what was verified even after the caller reuses the buffer', () => {
    const linear = createLinear(at());
    const inbound = signed(issueCreated());
    const verdict = linear.verify(inbound, SECRET);
    inbound.body.fill(0x20);
    const outcome = verdict.ok ? linear.parse(verdict.value) : undefined;
    expect(outcome?.ok && outcome.value[0].title).toBe('Fix accessibility on checkout page');
  });

  it('refuses to read anything verify did not return', () => {
    const linear = createLinear(at());
    const copy = { ...pass(issueCreated()) };
    expect(() => linear.parse(copy)).toThrow('Only a delivery that verify passed can be read');
    expect(() => linear.lifecycle(copy)).toThrow('Only a delivery that verify passed can be read');
  });

  it('names the status Linear counts as taken', () => {
    expect(createLinear().accepted).toBe(200);
    expect(createLinear().name).toBe('linear');
  });
});

describe("an event's identity across Linear's retries", () => {
  function keyOf(payload: Payload, now = SENT_AT): { key: string; digest: string } {
    const linear = createLinear({ now: () => now });
    const verdict = linear.verify(signed(payload), SECRET);
    if (!verdict.ok) {
      throw new Error(verdict.error.reason);
    }
    const { key, digest } = verdict.value;
    if (key == null) {
      throw new Error('a listed event is identified by its own key');
    }
    return { key, digest };
  }

  it('is the same for one event sent twice under two timestamps, though the bytes differ', () => {
    const first = keyOf(issueUpdated());
    const hourLater = SENT_AT + 3_600_000;
    const retry = keyOf({ ...issueUpdated(), webhookTimestamp: hourLater }, hourLater);
    expect(retry.digest).not.toBe(first.digest);
    expect(retry.key).toBe(first.key);
    expect(first.key).toMatch(/^[0-9a-f]{64}$/);
  });

  it('does not move with the unsigned delivery header', () => {
    const linear = createLinear(at());
    const a = linear.verify(signed(commentCreated()), SECRET);
    const b = linear.verify(
      signed(commentCreated(), { headers: { 'linear-delivery': 'another-delivery-id' } }),
      SECRET,
    );
    const keys = [a, b].map((v) => (v.ok ? (v.value.key ?? 'none') : 'none'));
    expect(keys[0]).toBe(keys[1]);
    expect(keys[0]).not.toBe('none');
  });

  it('tells two updates of one issue apart by the time the issue changed', () => {
    const first = keyOf(issueUpdated({ updatedAt: '2026-11-30T11:30:00.000Z' }));
    const second = keyOf(issueUpdated({ updatedAt: '2026-11-30T11:30:00.001Z' }));
    expect(second.key).not.toBe(first.key);
  });

  it('tells a creation from an update, and one workspace from another', () => {
    const created = keyOf(issueCreated());
    const updated = keyOf(issueUpdated({ updatedAt: '2026-11-30T10:00:00.000Z' }));
    expect(updated.key).not.toBe(created.key);
    const elsewhere = keyOf(
      issueCreated({}, { organizationId: '11111111-2222-4333-8444-555555555555' }),
    );
    expect(elsewhere.key).not.toBe(created.key);
  });
});

describe('what a delivery is read as', () => {
  it('reads an issue as the shared event routing takes, with its workspace as the install', () => {
    const linear = createLinear(at());
    const verdict = linear.verify(signed(issueCreated()), SECRET);
    const outcome = verdict.ok ? linear.parse(verdict.value) : undefined;
    expect(outcome?.ok && outcome.value[0]).toMatchObject({
      type: 'linear.issue.create',
      item: { provider: 'linear', kind: 'issue' },
      installation: WORKSPACE,
      title: 'Fix accessibility on checkout page',
    });
  });

  it('reads an agent session as an event about the session, which its run answers in Linear', () => {
    const linear = createLinear(at());
    const verdict = linear.verify(signed(sessionCreated()), SECRET);
    const read = verdict.ok ? linear.parse(verdict.value) : null;
    expect(read).toMatchObject({
      ok: true,
      value: [
        {
          type: 'linear.agent_session.created',
          item: { provider: 'linear', kind: 'session' },
          installation: WORKSPACE,
          label: 'ENG-123',
        },
      ],
    });
  });

  it('reads a person asking a session to stop as a stop, which starts no run', () => {
    const linear = createLinear(at());
    const prompted = sessionPrompted({ signal: 'stop' });
    const verdict = linear.verify(signed(prompted), SECRET);
    expect(verdict.ok && linear.parse(verdict.value)).toMatchObject({
      ok: true,
      value: [{ type: 'linear.agent_session.prompted', stop: true }],
    });
  });

  it('lists only the events an agent can be subscribed to, and answers 200', () => {
    expect(Object.keys(registered.entries).sort()).toEqual([
      'linear.agent_session.created',
      'linear.agent_session.prompted',
      'linear.comment.create',
      'linear.issue.create',
      'linear.issue.update',
    ]);
    expect(registered.accepted).toBe(200);
    expect(registered.title).toBe('Linear');
  });
});

describe('a delivery about the install itself', () => {
  const linear = createLinear(at());
  const read = (payload: Payload) => {
    const verdict = linear.verify(signed(payload), SECRET);
    return verdict.ok ? linear.lifecycle(verdict.value) : undefined;
  };

  it('names the workspace when the application is revoked', () => {
    expect(read(appRevoked())).toEqual({ installation: WORKSPACE });
  });

  it("names the workspace when the app user's team access changes", () => {
    expect(read(accessChanged())).toEqual({ installation: WORKSPACE });
  });

  it('writes the workspace id in lower case, as connections store it', () => {
    expect(read(appRevoked({ organizationId: WORKSPACE.toUpperCase() }))).toEqual({
      installation: WORKSPACE,
    });
  });

  it('is null for every catalog event and for a revocation that names no workspace or client', () => {
    expect(read(issueCreated())).toBeNull();
    expect(read(commentCreated())).toBeNull();
    expect(read(appRevoked({ organizationId: 'not-an-id' }))).toBeNull();
    expect(read(appRevoked({ oauthClientId: null }))).toBeNull();
    expect(read({ ...appRevoked(), action: 'created' })).toBeNull();
    expect(read({ ...accessChanged(), action: 'other' })).toBeNull();
    expect(read({ ...appRevoked(), type: 'Issue' })).toBeNull();
    expect(read({ ...accessChanged(), type: 'Issue' })).toBeNull();
  });

  it('is acknowledged and dropped by parse, since it is no catalog event', () => {
    const verdict = linear.verify(signed(appRevoked()), SECRET);
    expect(verdict.ok && linear.parse(verdict.value)).toEqual({
      ok: false,
      error: { code: 'ignored', reason: 'event' },
    });
  });
});
