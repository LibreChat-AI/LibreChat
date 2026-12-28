import type { TextPolicy } from './redact';
import { createMemoryTextKeys } from './keys.helper';
import { createTextMarker } from './stored';

const EMAIL = 'ada.lovelace@example.org';
const redact = (maxCharacters?: number): TextPolicy => ({
  filters: {
    messages: {
      pii: {
        action: 'redact',
        fields: ['text'],
        starterPatterns: ['email_address'],
        ...(maxCharacters && { maxCharacters }),
      },
    },
  },
});

function create() {
  const store = createMemoryTextKeys();
  const mark = createTextMarker({ store, getKey: () => 'ab'.repeat(32) });
  return { store, mark };
}

it('writes the same markers for the same person each time', async () => {
  const { mark } = create();
  const first = await mark('ada', `Write to ${EMAIL}`, redact());
  expect(first).toMatchObject({ ok: true, text: expect.stringMatching(/^Write to \[EMAIL_1_/) });
  expect(await mark('ada', `Write to ${EMAIL}`, redact())).toMatchObject({
    text: first?.ok && first.text,
  });
});

it('lets a text over the limit pass that holds nothing to replace', async () => {
  const { mark, store } = create();
  const read = jest.spyOn(store, 'getUserTextKey');
  expect(await mark('ada', 'Nothing to see in here', redact(5))).toBeUndefined();
  expect(await mark('ada', `Write to ${EMAIL}`, redact(5))).toEqual({ ok: false });
  expect(read).not.toHaveBeenCalled();
});

it('gives up on a text whose writer has a stored key that does not open', async () => {
  const { mark, store } = create();
  jest.spyOn(store, 'getUserTextKey').mockResolvedValue('v1:damaged');
  expect(await mark('ada', EMAIL, redact())).toEqual({ ok: false });
});

it.each(['getUserTextKey', 'addUserTextKey'] as const)(
  'passes on a failure of the database in %s, which another try may get past',
  async (method) => {
    const { mark, store } = create();
    jest.spyOn(store, method).mockRejectedValueOnce(new Error('no primary'));
    await expect(mark('ada', EMAIL, redact())).rejects.toThrow('no primary');
    expect(await mark('ada', EMAIL, redact())).toMatchObject({ ok: true });
  },
);
