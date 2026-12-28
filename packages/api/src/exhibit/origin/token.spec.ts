import type { ChatGrant, ViewTokens, PersonGrant, LinkGrant, SlotGrant } from './token';
import { createViewTokens } from './token';

const HOUR = 3_600_000;
const START = Date.UTC(2030, 0, 1, 10, 20);
const key = 'a1'.repeat(32);
const otherKey = 'b2'.repeat(32);
const grant: PersonGrant = {
  userId: 'viewer_1',
  credentials: 1_700_000_000_000,
  artifactId: 'artifact_1',
  version: 3,
  tenantId: 'acme',
};
const linkGrant: LinkGrant = {
  linkId: 'link_'.repeat(6),
  revision: 2,
  newest: false,
  artifactId: 'artifact_1',
  version: 3,
  tenantId: 'acme',
};

const chatGrant: ChatGrant = {
  shareId: 'share_'.repeat(3),
  artifactId: 'artifact_1',
  version: 3,
  tenantId: 'acme',
  reader: { userId: 'viewer_1', credentials: 5, tenantId: 'other' },
};

const create = (current?: string, previous?: string): ViewTokens => {
  const tokens = createViewTokens({ current, previous });
  if (!tokens) {
    throw new Error('expected a usable key');
  }
  return tokens;
};

describe('createViewTokens', () => {
  it('gives back what was signed for a shared chat, with and without an account', () => {
    const tokens = create(key);
    const { reader: _reader, tenantId: _tenant, ...visitor } = chatGrant;
    const noTenant = { ...visitor, reader: { userId: 'viewer_1', credentials: 0 } };
    for (const one of [chatGrant, visitor, noTenant]) {
      const { token } = tokens.sign(one);
      expect(tokens.verify(token)).toEqual(one);
      expect(token.length).toBeLessThan(1024);
    }
  });

  it('takes no form of address for another, whatever the ids in it are', () => {
    const tokens = create(key);
    const asPerson = { userId: 'viewer_1', credentials: 5, artifactId: 'chat', version: 1 };
    const asLink = { ...linkGrant, linkId: 'chat', artifactId: 'chat' };
    const asChat = { ...chatGrant, shareId: 'link', artifactId: 'link' };
    for (const one of [asPerson, asLink, asChat]) {
      expect(tokens.verify(tokens.sign(one).token)).toEqual(one);
    }
  });

  it('marks a live version in every form of address', () => {
    const tokens = create(key);
    for (const one of [grant, linkGrant, chatGrant]) {
      const { token } = tokens.sign({ ...one, live: true });
      expect(tokens.verify(token)).toEqual({ ...one, live: true });
      expect(token).not.toBe(tokens.sign(one).token);
      expect(token.length).toBeLessThan(1024);
    }
    const named = { userId: 'viewer_1', credentials: 5, artifactId: 'live', version: 1 };
    expect(tokens.verify(tokens.sign(named).token)).toEqual(named);
  });

  it('gives back what was signed, with and without a tenant', () => {
    const tokens = create(key);
    expect(tokens.verify(tokens.sign(grant).token)).toEqual(grant);
    const plain = { userId: 'viewer_1', credentials: 0, artifactId: 'artifact_1', version: 1 };
    expect(tokens.verify(tokens.sign(plain).token)).toEqual(plain);
  });

  it('expires on a full hour, one to two hours later', () => {
    const tokens = create(key);
    const { token, expiresAt } = tokens.sign(grant, START);
    expect(expiresAt).toEqual(new Date(Date.UTC(2030, 0, 1, 12)));
    expect(tokens.verify(token, expiresAt.getTime() - 1)).toEqual(grant);
    expect(tokens.verify(token, expiresAt.getTime())).toBeUndefined();
  });

  it('repeats the same address within the hour, on every replica', () => {
    const first = create(key).sign(grant, START).token;
    expect(create(key).sign(grant, START + 30 * 60_000).token).toBe(first);
    expect(create(key).sign(grant, START + HOUR).token).not.toBe(first);
  });

  it('differs for each person and tells the page nothing about them', () => {
    const tokens = create(key);
    const of = (userId: string): string => tokens.sign({ ...grant, userId }, START).token;
    expect(of('viewer_1')).not.toBe(of('viewer_2'));
    for (const part of of('viewer_1').split('.')) {
      const text = Buffer.from(part, 'base64url').toString('latin1');
      expect(text).not.toMatch(/viewer|artifact|acme/);
    }
    /** Two addresses side by side do not give away what their contents have in common. */
    const [first, second] = ['viewer_1', 'viewer_2'].map((id) => of(id).slice(0, 8));
    expect(first).not.toBe(second);
  });

  it('gives back a public link as one, and never one form for the other', () => {
    const tokens = create(key);
    const { tenantId: _tenantId, ...plain } = linkGrant;
    for (const signed of [linkGrant, plain, { ...linkGrant, newest: true }]) {
      expect(tokens.verify(tokens.sign(signed).token)).toEqual(signed);
    }
    /** Names that people do not choose, but that must not matter either. */
    const named = { ...grant, artifactId: 'link' };
    expect(tokens.verify(tokens.sign(named).token)).toEqual(named);
  });

  it('tells the page nothing about the link it was opened with', () => {
    for (const part of create(key).sign(linkGrant).token.split('.')) {
      expect(Buffer.from(part, 'base64url').toString('latin1')).not.toMatch(/link|artifact|acme/);
    }
  });

  it('gives back what was signed for a place in a page, and takes no ticket for an address', () => {
    const tokens = create(key);
    const live: PersonGrant = { ...grant, live: true };
    const untenanted: LinkGrant = { ...linkGrant };
    delete untenanted.tenantId;
    for (const outer of [grant, linkGrant, chatGrant, live, untenanted]) {
      const page = tokens.sign(outer, START);
      const ticket = { outer, slot: 'sales', expires: page.expiresAt.getTime() };
      const { tenantId } = outer;
      const shown: SlotGrant = {
        ...ticket,
        artifactId: 'artifact_2',
        version: 7,
        ...(tenantId !== undefined && { tenantId }),
      };
      /** Late, when a new address for the page would last an hour longer. */
      const late = ticket.expires - 1;
      const { token, expiresAt } = tokens.sign(shown, late);
      const proof = tokens.signTicket(page.token, 'sales', late) ?? '';
      expect(expiresAt).toEqual(page.expiresAt);
      expect(tokens.verify(token, START)).toEqual(shown);
      expect(tokens.verifyTicket(proof, START)).toEqual(ticket);
      expect(tokens.verifyTicket(token, START)).toBeUndefined();
      expect(tokens.verify(proof, START)).toBeUndefined();
      expect(tokens.verifyTicket(page.token, START)).toBeUndefined();
      for (const none of [token, proof, 'x']) {
        expect(tokens.signTicket(none, 'sales', START)).toBeUndefined();
      }
      expect(tokens.verify(token, ticket.expires)).toBeUndefined();
      expect(tokens.verifyTicket(proof, ticket.expires)).toBeUndefined();
      expect(tokens.signTicket(page.token, 'sales', ticket.expires)).toBeUndefined();
    }
  });

  it('refuses a changed payload, a changed signature and another key', () => {
    const tokens = create(key);
    const { token } = tokens.sign(grant);
    const [payload, signature] = token.split('.');
    const plain = Buffer.from(
      JSON.stringify(['artifact_2', 3, Date.now() + HOUR, 'acme', 'viewer_1', 0]),
    ).toString('base64url');
    expect(tokens.verify(`${plain}.${signature}`)).toBeUndefined();
    /** Encrypted text can be changed in place, here one bit of it at a time. */
    const bytes = Buffer.from(payload, 'base64url');
    for (let at = 0; at < bytes.length; at++) {
      const changed = Buffer.from(bytes);
      changed[at] ^= 1;
      expect(tokens.verify(`${changed.toString('base64url')}.${signature}`)).toBeUndefined();
    }
    const other = tokens.sign({ ...grant, userId: 'viewer_2' }).token.split('.');
    expect(tokens.verify(`${payload}.${other[1]}`)).toBeUndefined();
    expect(tokens.verify(`${payload}.${'A'.repeat(43)}`)).toBeUndefined();
    expect(create(otherKey).verify(token)).toBeUndefined();
  });

  it.each(['', '.', 'a.b', 'a'.repeat(5000), `${'a'.repeat(2000)}.${'b'.repeat(43)}`])(
    'refuses text that is not a token',
    (token) => {
      expect(create(key).verify(token)).toBeUndefined();
    },
  );

  it('accepts the previous key after a rotation and signs with the new one', () => {
    const before = create(key).sign(grant).token;
    const rotated = create(otherKey, key);
    expect(rotated.verify(before)).toEqual(grant);
    expect(create(otherKey).verify(rotated.sign(grant).token)).toEqual(grant);
  });

  it.each([undefined, '', 'short', 'z'.repeat(64)])('is unavailable with the key %j', (current) => {
    expect(createViewTokens({ current, previous: key })).toBeUndefined();
  });
});
