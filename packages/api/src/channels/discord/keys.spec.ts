import { hkdfSync, createCipheriv, createDecipheriv } from 'node:crypto';
import {
  DiscordKeyError,
  discordInboxScope,
  createDiscordKeyring,
  discordCredentialScope,
  createDiscordDeploymentKeys,
} from './keys';

const first = 'a1'.repeat(32);
const second = 'b2'.repeat(32);
const scope = discordCredentialScope('tenant', '123456789012345678', 'generation');

function code(action: () => unknown): string | undefined {
  try {
    action();
  } catch (error) {
    return error instanceof DiscordKeyError ? error.code : 'other';
  }
  return undefined;
}
async function rejection(action: Promise<unknown>): Promise<string | undefined> {
  try {
    await action;
  } catch (error) {
    return error instanceof DiscordKeyError ? error.code : 'other';
  }
  return undefined;
}

describe('Discord keyring', () => {
  it('seals with a domain-separated HKDF subkey that an independent reader can open', () => {
    const keys = createDiscordKeyring({ current: () => first });
    const sealed = keys.seal('cred', 'bot-token', scope);
    const [version, kid, iv, tag, text] = sealed.split(':');
    const derive = (purpose: string) =>
      Buffer.from(
        hkdfSync(
          'sha256',
          Buffer.from(first, 'hex'),
          Buffer.alloc(32),
          'librechat:discord:' + purpose + ':v1',
          32,
        ),
      );
    expect(version).toBe('v4');
    expect(kid).toBe(derive('kid').subarray(0, 8).toString('base64url'));
    const decipher = createDecipheriv('aes-256-gcm', derive('cred'), Buffer.from(iv, 'base64url'));
    decipher.setAAD(Buffer.from('v4|cred|' + kid + '|' + scope));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(text, 'base64url')),
      decipher.final(),
    ]);
    expect(plain.toString()).toBe('bot-token');
    expect(sealed).not.toContain('bot-token');
  });

  it('uses a fresh nonce for every value and round-trips empty and multibyte text', async () => {
    const keys = createDiscordKeyring({ current: () => first });
    expect(keys.seal('inbox', 'same', 'a')).not.toBe(keys.seal('inbox', 'same', 'a'));
    for (const text of ['', 'réponse ✓', 'x'.repeat(70_000)])
      await expect(keys.open('inbox', keys.seal('inbox', text, 'a'), 'a')).resolves.toBe(text);
  });

  it('refuses a value moved to another record, purpose or event', async () => {
    const keys = createDiscordKeyring({ current: () => first });
    const sealed = keys.seal('cred', 'secret', scope);
    const moved = [
      keys.open(
        'cred',
        sealed,
        discordCredentialScope('tenant', '123456789012345679', 'generation'),
      ),
      keys.open(
        'cred',
        sealed,
        discordCredentialScope('other', '123456789012345678', 'generation'),
      ),
      keys.open('cred', sealed, discordCredentialScope('tenant', '123456789012345678', 'next')),
      keys.open('inbox', sealed, scope),
    ];
    for (const attempt of moved) expect(await rejection(attempt)).toBe('tampered');
    const reply = keys.seal('inbox', 'reply', discordInboxScope('t', '1', '2'));
    for (const other of [discordInboxScope('t', '1', '3'), discordInboxScope('u', '1', '2')])
      expect(await rejection(keys.open('inbox', reply, other))).toBe('tampered');
    expect(discordInboxScope(undefined, '1|2', '3')).not.toBe(
      discordInboxScope(undefined, '1', '2|3'),
    );
  });

  it('rejects modified ciphertext, tags, nonces and malformed envelopes', async () => {
    const keys = createDiscordKeyring({ current: () => first });
    const parts = keys.seal('cred', 'secret', scope).split(':');
    const flip = (value: string) => (value.startsWith('A') ? 'B' : 'A') + value.slice(1);
    for (const index of [2, 3, 4]) {
      const changed = [...parts];
      changed[index] = flip(changed[index]);
      expect(await rejection(keys.open('cred', changed.join(':'), scope))).toBe('tampered');
    }
    for (const bad of ['v4:short', parts.slice(0, 4).join(':'), parts.join(':') + ':extra'])
      expect(await rejection(keys.open('cred', bad, scope))).toBe('malformed');
  });

  it('reads values sealed with the previous key and writes with the current key', async () => {
    const before = createDiscordKeyring({ current: () => first });
    const sealed = before.seal('cred', 'secret', scope);
    const rotated = createDiscordKeyring({ current: () => second, previous: () => first });
    await expect(rotated.open('cred', sealed, scope)).resolves.toBe('secret');
    const next = rotated.seal('cred', 'secret', scope);
    expect(next.split(':')[1]).not.toBe(sealed.split(':')[1]);
    expect(rotated.fresh(sealed)).toBe(false);
    expect(rotated.fresh(next)).toBe(true);
    expect(rotated.fresh('v3:abc')).toBe(false);
    const dropped = createDiscordKeyring({ current: () => second });
    expect(await rejection(dropped.open('cred', sealed, scope))).toBe('unknown_key');
    await expect(dropped.open('cred', next, scope)).resolves.toBe('secret');
  });

  it('reads earlier formats only through the supplied legacy reader', async () => {
    const legacy = jest.fn(async (value: string) => ['\u0001garbage', 'legacy:' + value]);
    const keys = createDiscordKeyring({ current: () => first, legacy });
    await expect(keys.open('cred', 'v3:abc', scope)).resolves.toBe('legacy:v3:abc');
    expect(legacy).toHaveBeenCalledWith('v3:abc');
    expect(await rejection(keys.open('inbox', 'v3:abc', scope))).toBe('tampered');
    const strict = createDiscordKeyring({ current: () => first });
    expect(await rejection(strict.open('cred', 'v3:abc', scope))).toBe('malformed');
  });

  it('reads an earlier-format value with the previous key while one is configured', async () => {
    const iv = Buffer.alloc(16, 7);
    const cipher = createCipheriv('aes-256-ctr', Buffer.from(first, 'hex'), iv);
    const text = Buffer.concat([cipher.update('earlier-token', 'utf8'), cipher.final()]);
    const stored = 'v3:' + iv.toString('hex') + ':' + text.toString('hex');
    const rotated = createDiscordDeploymentKeys({ CREDS_KEY: second, CREDS_KEY_PREVIOUS: first });
    await expect(rotated.open('cred', stored, scope)).resolves.toBe('earlier-token');
    const current = createDiscordDeploymentKeys({ CREDS_KEY: first, CREDS_KEY_PREVIOUS: second });
    await expect(current.open('cred', stored, scope)).resolves.toBe('earlier-token');
    const wrong = createDiscordDeploymentKeys({ CREDS_KEY: second });
    expect(await rejection(wrong.open('cred', stored, scope))).toBe('tampered');
  });

  it('fails closed without a usable key', async () => {
    for (const value of [undefined, '', 'zz'.repeat(32), 'a1'.repeat(31)]) {
      const keys = createDiscordKeyring({ current: () => value });
      expect(code(() => keys.seal('cred', 'secret', scope))).toBe('key_unavailable');
      expect(code(() => keys.mac('component', 'data'))).toBe('key_unavailable');
    }
    const keys = createDiscordKeyring({ current: () => first, previous: () => 'not-a-key' });
    expect(await rejection(keys.open('cred', keys.seal('cred', 'secret', scope), scope))).toBe(
      'key_unavailable',
    );
  });

  it('separates MAC purposes and verifies with the current or previous key', () => {
    const before = createDiscordKeyring({ current: () => first });
    const mac = before.mac('component', 'data');
    expect(mac).toHaveLength(32);
    expect(before.mac('route', 'data').equals(mac)).toBe(false);
    expect(before.verify('component', 'data', mac)).toBe(true);
    expect(before.verify('component', 'other', mac)).toBe(false);
    expect(before.verify('route', 'data', mac)).toBe(false);
    expect(before.verify('component', 'data', mac.subarray(0, 31))).toBe(false);
    const rotated = createDiscordKeyring({ current: () => second, previous: () => first });
    expect(rotated.verify('component', 'data', mac)).toBe(true);
    expect(rotated.mac('component', 'data').equals(mac)).toBe(false);
    expect(rotated.macs('component', 'data').map((value) => value.equals(mac))).toEqual([
      false,
      true,
    ]);
    expect(before.macs('component', 'data')).toHaveLength(1);
    const dropped = createDiscordKeyring({ current: () => second });
    expect(dropped.verify('component', 'data', mac)).toBe(false);
    const [route] = before.routes();
    expect(rotated.routes().map((key) => key.equals(route))).toEqual([false, true]);
    const deployed = createDiscordDeploymentKeys({ CREDS_KEY: second, CREDS_KEY_PREVIOUS: first });
    const raw = deployed.routes().slice(-2);
    expect(raw.map((key) => key.toString('hex'))).toEqual([second, first]);
  });
});
