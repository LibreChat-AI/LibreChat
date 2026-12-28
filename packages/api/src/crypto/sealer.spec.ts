import { createSealer } from './sealer';

const encrypt = jest.fn(async (text: string) => `sealed(${text})`);
const decrypt = jest.fn(async (sealed: string) => sealed.slice(7, -1));

describe('a sealer', () => {
  it('is there only with the key', () => {
    expect(createSealer({ encrypt, decrypt })).toBeUndefined();
    expect(createSealer({ key: '', encrypt, decrypt })).toBeUndefined();
  });

  it('seals and opens with what it was given', async () => {
    const sealer = createSealer({ key: 'key', encrypt, decrypt })!;
    await expect(sealer.seal('text')).resolves.toBe('sealed(text)');
    await expect(sealer.open('sealed(text)')).resolves.toBe('text');
  });

  it('makes the marks that are stored already, one for each key, purpose and text', () => {
    const mark = (key: string, purpose: string, text: string) =>
      createSealer({ key, encrypt, decrypt })!.mark(purpose, text);
    const key = 'ab'.repeat(32);
    const purpose = 'librechat:mcp:sign-in-secret-mark:v1';
    const text = JSON.stringify(['notes', 'oauth.client_secret', 'client-secret']);
    const first = mark(key, purpose, text);
    expect(first).toBe('Qaf3xprH9xXcTmTnZS6SdPQU9y8IqvB13da7x8deRZg');
    const others = [mark('key', purpose, text), mark(key, 'other', text), mark(key, purpose, 'x')];
    expect(new Set([first, ...others]).size).toBe(4);
  });
});
