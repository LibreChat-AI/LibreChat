import { createDiscordComponents, discordPinShape } from './component';
import { createDiscordKeyring } from './keys';
import copy from './locales/en.json';

const first = 'a1'.repeat(32);
const second = 'b2'.repeat(32);
const now = 1_800_000_000_000;
const later = now + 60_000;
const scope = {
  applicationId: '123456789012345678',
  guildId: '123456789012345680',
  channelId: '123456789012345681',
  actorId: '123456789012345682',
};
const components = createDiscordComponents(createDiscordKeyring({ current: () => first }));
const notice = {
  type: 4,
  data: { content: copy.expired, flags: 64, allowed_mentions: { parse: [] } },
};

describe('Discord component signatures', () => {
  it('round-trips a signed id for the member and kind it was issued to', () => {
    const id = components.sign('pin', scope, later);
    expect(id).toMatch(/^lc1:pin:[0-9a-z]{1,9}:[A-Za-z0-9_-]{43}$/);
    expect(id.length).toBeLessThanOrEqual(100);
    expect(components.verify(id, scope, now)).toEqual({ kind: 'pin', expiresAtMs: later });
    const modal = components.sign('pinm', scope, later);
    expect(components.verify(modal, scope, now)).toEqual({ kind: 'pinm', expiresAtMs: later });
  });

  it.each([
    ['another member', { actorId: '123456789012345699' }],
    ['another channel', { channelId: '123456789012345699' }],
    ['another guild', { guildId: '123456789012345699' }],
    ['another application', { applicationId: '123456789012345699' }],
  ])('red team: refuses an id used by %s', (_name, change) => {
    const id = components.sign('pin', scope, later);
    expect(components.verify(id, { ...scope, ...change }, now)).toBeNull();
  });

  it('red team: refuses an id relabelled as the other kind', () => {
    const [, , expiry, mac] = components.sign('pin', scope, later).split(':');
    expect(components.verify(['lc1', 'pinm', expiry, mac].join(':'), scope, now)).toBeNull();
    const [, , modalExpiry, modalMac] = components.sign('pinm', scope, later).split(':');
    expect(
      components.verify(['lc1', 'pin', modalExpiry, modalMac].join(':'), scope, now),
    ).toBeNull();
  });

  it('red team: refuses an expired, extended, truncated, altered or foreign-prefixed id', () => {
    const id = components.sign('pin', scope, later);
    const [, , expiry, mac] = id.split(':');
    const flipped = (mac[0] === 'A' ? 'B' : 'A') + mac.slice(1);
    const extended = (parseInt(expiry, 36) + 3600).toString(36);
    for (const value of [
      id.slice(0, -1),
      ['lc1', 'pin', expiry, flipped].join(':'),
      ['lc1', 'pin', extended, mac].join(':'),
      ['lc2', 'pin', expiry, mac].join(':'),
      ['lc1', 'code', expiry, mac].join(':'),
      'x' + id,
      id + 'x',
      mac,
      '',
      undefined,
    ])
      expect(components.verify(value, scope, now)).toBeNull();
    expect(components.verify(id, scope, later)).toBeNull();
    expect(components.verify(id, scope, later + 1)).toBeNull();
  });

  it('verifies an id signed with the previous key after rotation, and not after it is dropped', () => {
    const id = components.sign('pinm', scope, later);
    let previous: string | undefined = first;
    const rotated = createDiscordComponents(
      createDiscordKeyring({ current: () => second, previous: () => previous }),
    );
    expect(rotated.verify(id, scope, now)?.kind).toBe('pinm');
    expect(components.verify(rotated.sign('pinm', scope, later), scope, now)).toBeNull();
    previous = undefined;
    expect(rotated.verify(id, scope, now)).toBeNull();
  });
});

describe('Discord linking PIN', () => {
  const hash = 'f'.repeat(64);
  const revision = '4c5f9871-563f-465a-9630-e9c9b5b4b1f1';
  const user = '507f1f77bcf86cd799439011';

  it('is six symbols from the 32-symbol alphabet and stable for the same ticket', () => {
    const pin = components.pin(hash, revision, user);
    expect(pin).toMatch(discordPinShape);
    expect(pin).toMatch(/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/);
    expect(components.pin(hash, revision, user)).toBe(pin);
  });

  it('differs for another ticket, revision, user or key', () => {
    const pin = components.pin(hash, revision, user);
    const other = createDiscordComponents(createDiscordKeyring({ current: () => second }));
    for (const value of [
      components.pin('e'.repeat(64), revision, user),
      components.pin(hash, '9c5f9871-563f-465a-9630-e9c9b5b4b1f1', user),
      components.pin(hash, revision, '507f1f77bcf86cd799439012'),
      other.pin(hash, revision, user),
    ])
      expect(value).not.toBe(pin);
  });

  it('accepts lower case and surrounding spaces, and refuses anything else', () => {
    const pin = components.pin(hash, revision, user);
    expect(components.matches([pin], pin)).toBe(true);
    expect(components.matches([pin], '  ' + pin.toLowerCase() + '\n')).toBe(true);
    const wrong = pin.slice(0, 5) + (pin[5] === 'A' ? 'B' : 'A');
    for (const value of [
      wrong,
      pin.slice(0, 5),
      pin + 'A',
      pin.slice(0, 3) + ' ' + pin.slice(3),
      pin.slice(0, 5) + '0',
      pin.slice(0, 5) + 'I',
      '',
      'é'.repeat(6),
    ])
      expect(components.matches([pin], value)).toBe(false);
    expect(components.matches([], pin)).toBe(false);
  });

  it('still accepts a code issued before the signing key rotated while that key is retained', () => {
    const issued = components.pin(hash, revision, user);
    const rotated = createDiscordComponents(
      createDiscordKeyring({ current: () => second, previous: () => first }),
    );
    expect(rotated.pin(hash, revision, user)).not.toBe(issued);
    expect(rotated.matches(rotated.pins(hash, revision, user), issued)).toBe(true);
    expect(
      rotated.matches(rotated.pins(hash, revision, user), rotated.pin(hash, revision, user)),
    ).toBe(true);
    const dropped = createDiscordComponents(createDiscordKeyring({ current: () => second }));
    expect(dropped.matches(dropped.pins(hash, revision, user), issued)).toBe(false);
  });
});

describe('Discord code button response', () => {
  it('opens the one-field modal, signed for the same member and expiry', () => {
    const reply = components.open(components.sign('pin', scope, later), scope, now);
    expect(reply).toEqual({
      type: 9,
      data: {
        custom_id: expect.stringMatching(/^lc1:pinm:/),
        title: copy.pinTitle,
        components: [
          {
            type: 1,
            components: [
              {
                type: 4,
                custom_id: 'pin',
                label: copy.pinLabel,
                style: 1,
                min_length: 6,
                max_length: 6,
                required: true,
              },
            ],
          },
        ],
      },
    });
    if (reply.type !== 9) throw new Error('expected a modal');
    expect(components.verify(reply.data.custom_id, scope, now)).toEqual({
      kind: 'pinm',
      expiresAtMs: later,
    });
    expect(reply.data.title.length).toBeLessThanOrEqual(45);
    expect(copy.pinLabel.length).toBeLessThanOrEqual(45);
  });

  it('red team: answers with the private expired notice for anyone or anything else', () => {
    const id = components.sign('pin', scope, later);
    expect(components.open(id, { ...scope, actorId: '123456789012345699' }, now)).toEqual(notice);
    expect(components.open(id, scope, later)).toEqual(notice);
    expect(components.open(components.sign('pinm', scope, later), scope, now)).toEqual(notice);
    expect(components.open('b'.repeat(43), scope, now)).toEqual(notice);
    expect(components.open(undefined, scope, now)).toEqual(notice);
  });
});
