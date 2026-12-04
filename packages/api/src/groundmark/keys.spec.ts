import { generateKeyPairSync } from 'node:crypto';
import { loadGroundmarkKey } from './keys';

const ed25519Pem = () =>
  generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();

describe('loadGroundmarkKey', () => {
  it('loads an Ed25519 key from the named environment variable', async () => {
    const result = await loadGroundmarkKey(
      { id: 'purchasing', keyEnv: 'GM_KEY' },
      { env: { GM_KEY: ed25519Pem() } },
    );
    expect(result.ok && result.value.asymmetricKeyType).toBe('ed25519');
  });

  it('accepts PEM with escaped newlines, as .env files often hold it', async () => {
    const pem = ed25519Pem().replace(/\n/g, '\\n');
    const result = await loadGroundmarkKey(
      { id: 'purchasing', keyEnv: 'GM_KEY' },
      { env: { GM_KEY: pem } },
    );
    expect(result.ok).toBe(true);
  });

  it('loads a key file', async () => {
    const pem = ed25519Pem();
    const read = jest.fn(async () => pem);
    const result = await loadGroundmarkKey(
      { id: 'purchasing', keyFile: '/run/secrets/gm.pem' },
      { readKeyFile: read },
    );
    expect(read).toHaveBeenCalledWith('/run/secrets/gm.pem');
    expect(result.ok).toBe(true);
  });

  it('reports an unset variable without echoing anything secret', async () => {
    const result = await loadGroundmarkKey({ id: 'purchasing', keyEnv: 'GM_KEY' }, { env: {} });
    expect(result).toEqual({
      ok: false,
      error: {
        code: 'key_unavailable',
        message: 'purchasing: environment variable GM_KEY is empty or unset',
      },
    });
  });

  it('reports an unreadable key file by its error code', async () => {
    const error = Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' });
    const result = await loadGroundmarkKey(
      { id: 'purchasing', keyFile: '/missing.pem' },
      { readKeyFile: async () => Promise.reject(error) },
    );
    expect(!result.ok && result.error).toEqual({
      code: 'key_unavailable',
      message: 'purchasing: cannot read key file /missing.pem (ENOENT)',
    });
  });

  it('refuses text that is not a private key, without quoting it', async () => {
    const result = await loadGroundmarkKey(
      { id: 'purchasing', keyEnv: 'GM_KEY' },
      { env: { GM_KEY: 'not-a-key-but-maybe-a-secret' } },
    );
    expect(!result.ok && result.error.code).toBe('key_invalid');
    expect(JSON.stringify(result)).not.toContain('not-a-key-but-maybe-a-secret');
  });

  it('refuses keys that are not Ed25519', async () => {
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 })
      .privateKey.export({ format: 'pem', type: 'pkcs8' })
      .toString();
    const result = await loadGroundmarkKey(
      { id: 'purchasing', keyEnv: 'GM_KEY' },
      { env: { GM_KEY: rsa } },
    );
    expect(!result.ok && result.error).toEqual({
      code: 'key_invalid',
      message: 'purchasing: environment variable GM_KEY holds a rsa key, not Ed25519',
    });
  });
});
