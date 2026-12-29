import type { SessionStart } from '../hooks/source';
import { admitRemoteMessage, withNotes } from './message';
import { setPluginHookSource } from '../hooks/source';

const START = { plugin: 'Style', text: 'Be short.', isStart: true };
const NOTE = { plugin: 'Calendar', text: 'It ships on Friday.' };
const person = { role: 'user', content: 'When do we ship?' };
const answer = { role: 'assistant', content: 'Soon.' };

const keep = jest.fn(async () => {});
const checkSubmission = jest.fn();
const startSession = jest.fn(async ({ isDue }: SessionStart) => ((await isDue()) ? [START] : []));

const admit = (messages: { role: string; content?: unknown }[], due: boolean) =>
  admitRemoteMessage(
    { messages, userId: 'user-1', sessionId: 'chat-1', start: { isDue: async () => due, keep } },
    undefined,
  );

beforeEach(() => {
  jest.clearAllMocks();
  checkSubmission.mockResolvedValue({ ok: true, context: [NOTE] });
  setPluginHookSource({
    hasHooks: () => true,
    register: () => 0,
    checkSubmission,
    submissionPlugins: () => ({ limitMs: 5_000, unanswered: [], onGuardFailure: undefined }),
    startSession,
  });
});
afterEach(() => setPluginHookSource(undefined));

describe('admitRemoteMessage', () => {
  it('puts what plugins say as a conversation starts before what they say about the message', async () => {
    expect(await admit([person], true)).toEqual({ ok: true, pluginContext: [START, NOTE] });
    expect(await admit([person], false)).toMatchObject({ ok: true, pluginContext: [NOTE] });
  });

  it('stores what they said at the start before the run, and goes on where that fails', async () => {
    await admit([person], false);
    expect(keep).not.toHaveBeenCalled();
    await admit([person], true);
    expect(keep).toHaveBeenCalledWith([START]);
    keep.mockRejectedValueOnce(new Error('The database is away'));
    expect(await admit([person], true)).toEqual({ ok: true, pluginContext: [START, NOTE] });
  });

  it('starts nothing with a message that is refused', async () => {
    checkSubmission.mockResolvedValue({ ok: false, code: 'prompt_refused', plugin: 'a' });
    expect(await admit([person], true)).toMatchObject({ ok: false });
    expect(startSession).not.toHaveBeenCalled();
  });

  it.each([
    ['only an image', { role: 'user', content: [{ type: 'image_url', image_url: 'x' }] }, ''],
    ['only a file', { role: 'user', content: [{ type: 'file', file: {} }] }, ''],
    ['nothing', { role: 'user', content: '' }, ''],
    ['no content', { role: 'user' }, ''],
    ['instructions', { role: 'system', content: 'Say when we ship.' }, 'Say when we ship.'],
  ])('has a message with %s read', async (_case, message, prompt) => {
    const read = [person, answer, message];
    const messages = message.role === 'user' ? read : [message];
    expect(await admit(messages, false)).toEqual({ ok: true, pluginContext: [NOTE] });
    expect(checkSubmission).toHaveBeenCalledTimes(1);
    expect(checkSubmission.mock.calls[0][0]).toMatchObject({ prompt, sessionId: 'chat-1' });
    checkSubmission.mockResolvedValue({ ok: false, code: 'prompt_refused', plugin: 'a' });
    expect(await admit(messages, false)).toMatchObject({ ok: false, status: 400 });
  });

  it('has the result of a tool read by nobody', async () => {
    expect(await admit([{ role: 'tool', content: 'Friday' }], false)).toEqual({ ok: true });
    expect(await admit([], false)).toEqual({ ok: true });
    expect(checkSubmission).not.toHaveBeenCalled();
  });

  it('starts a conversation without a message of a person', async () => {
    const admission = await admit([answer], true);
    expect(admission).toEqual({ ok: true, pluginContext: [START] });
    expect(checkSubmission).not.toHaveBeenCalled();
    expect(withNotes([answer], [START])).toEqual([{ ...answer, pluginContext: [START] }]);
  });
});

describe('withNotes', () => {
  it('keeps them with the newest message of the person', () => {
    expect(withNotes([person, answer, person, answer], [NOTE])).toEqual([
      person,
      answer,
      { ...person, pluginContext: [NOTE] },
      answer,
    ]);
    expect(withNotes([person], undefined)).toEqual([person]);
  });
});
