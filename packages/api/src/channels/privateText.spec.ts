import type { ChannelRunEnrollment, ChannelRunStorage } from '@librechat/data-schemas';
import type { FiltersConfig } from 'librechat-data-provider';
import { createMemoryTextKeys } from '~/protection/private/keys.helper';
import { createChannelText, lacksText } from './privateText';

const EMAIL = 'ada.lovelace@example.org';
const MARKER = /\[EMAIL_1_[a-p]{16}\]/g;
const redacting = (): FiltersConfig => ({
  messages: { pii: { action: 'redact', fields: ['text'], starterPatterns: ['email_address'] } },
});

const message = (input: string, userId = 'ada'): ChannelRunEnrollment => ({
  tenantId: '_',
  channelId: 'channel',
  agentId: 'agent',
  principal: { userId, channelRevision: 'one' },
  admission: {
    eventId: 'Ev1',
    externalChannelId: 'C1',
    externalThreadKey: 'C1:1.1',
    externalMessageKey: 'C1:1.1',
    actor: { teamId: 'T1', appId: 'A1', externalUserId: 'U1' },
    input,
  },
});

function create() {
  const store = createMemoryTextKeys();
  const read = jest.spyOn(store, 'getUserTextKey');
  const readPolicy = jest.fn(async () => ({ filters: redacting() }));
  const text = createChannelText({ store, getKey: () => 'ab'.repeat(32), readPolicy });
  const admit = jest.fn(async (input: ChannelRunEnrollment) => ({ run: input, duplicate: false }));
  const other = jest.fn();
  const storage = text.protect({ admit, read: other } as unknown as ChannelRunStorage);
  return { text, storage, admit, other, read, readPolicy, store };
}

const admitted = (admit: jest.Mock): ChannelRunEnrollment['admission'] =>
  admit.mock.calls[admit.mock.calls.length - 1][0].admission;

it('stores a message with the same markers each time, and those of its thread', async () => {
  const { text, storage, admit, readPolicy } = create();
  await storage.admit(message(`Write to ${EMAIL}`), 1);
  const { input } = admitted(admit);
  const [marker] = input.match(MARKER) ?? [];
  expect(input).toBe(`Write to ${marker}`);
  await storage.admit(message(`Write to ${EMAIL}`), 2);
  expect(admitted(admit).input).toBe(input);
  expect(await text.replace(message(''), `[Bob]: ${EMAIL} again`)).toBe(`[Bob]: ${marker} again`);
  expect(readPolicy).toHaveBeenLastCalledWith('_', 'ada');

  await storage.admit(message(`Write to ${EMAIL}`, 'bob'), 3);
  expect(admitted(admit).input).not.toBe(input);
});

it('stores a message that is tried again as it was stored first', async () => {
  const { storage, admit } = create();
  await storage.admit(message(EMAIL), 1);
  const first = admitted(admit);
  await storage.admit({ ...message(''), admission: first }, 2);
  expect(admitted(admit)).toEqual(first);
});

it('hands on the same message and asks for no key where nothing is replaced', async () => {
  const { text, storage, admit, read, other } = create();
  const input = message('Hello');
  await storage.admit(input, 1);
  expect(admit).toHaveBeenCalledWith(input, 1);
  expect(admit.mock.calls[0][0]).toBe(input);
  expect(await text.replace(input, 'Hello too')).toBe('Hello too');
  expect(read).not.toHaveBeenCalled();
  expect(storage.read).toBe(other);
});

it('leaves out a text that cannot be protected, and says so', async () => {
  const { text, storage, admit } = create();
  await storage.admit(message(`${EMAIL} ${'and wait '.repeat(8_000)}`), 1);
  const admission = admitted(admit);
  expect(admission).toMatchObject({ input: '[withheld]', withheld: true });
  expect(lacksText({ admission })).toBe(true);

  const threadContext = await text.replace(message(''), `${EMAIL} ${'x '.repeat(40_000)}`);
  const execution = { requestId: '1', conversationId: '1', parentMessageId: '1', threadContext };
  expect(lacksText({ admission: message('Hi').admission, execution })).toBe(true);
  expect(lacksText({ admission: message('Hi').admission })).toBe(false);
});

it('stores nothing while the keys cannot be read', async () => {
  const { storage, admit, store } = create();
  jest.spyOn(store, 'getUserTextKey').mockRejectedValue(new Error('down'));
  await expect(storage.admit(message(EMAIL), 1)).rejects.toThrow('down');
  expect(admit).not.toHaveBeenCalled();
});
