import { logger } from '@librechat/data-schemas';
import type {
  PluginAnswer,
  MessageReaders,
  SubmissionHost,
  SubmissionChecker,
  SubmissionPlugins,
} from './submission';
import {
  judgeSubmission,
  admitSubmission,
  setSubmissionHost,
  filterPluginNotes,
  listMessageReaders,
} from './submission';
import { withRunTicket } from '../host/context';
import { setPluginHookSource } from './source';

const said = (plugin: string, rest: Partial<PluginAnswer> = {}): PluginAnswer => ({
  plugin,
  failures: [],
  notes: [],
  ...rest,
});
const crashed = said('Release guard', { failures: [{}] });
const pii: Parameters<typeof admitSubmission>[1] = { filters: { messages: { pii: {} } } };

const check = { sessionId: 'chat-1', userId: 'user-1', canAsk: true, quotes: undefined };

function install(checker: SubmissionChecker, plugins: Partial<SubmissionPlugins> = {}): void {
  setPluginHookSource({
    hasHooks: () => true,
    register: () => 0,
    checkSubmission: checker,
    submissionPlugins: () => ({
      limitMs: 5_000,
      unanswered: [crashed],
      onGuardFailure: undefined,
      ...plugins,
    }),
  });
}

let warn: jest.SpyInstance;
beforeEach(() => {
  warn = jest.spyOn(logger, 'warn').mockImplementation();
  jest.spyOn(logger, 'error').mockImplementation();
});
afterEach(() => {
  setSubmissionHost(undefined);
  setPluginHookSource(undefined);
  jest.restoreAllMocks();
});

describe('judgeSubmission', () => {
  it('lets a message through with what every plugin added, in the order they loaded', () => {
    expect(
      judgeSubmission([said('a', { notes: ['one', 'two'] }), said('b', { notes: ['three'] })], {
        canAsk: true,
      }),
    ).toEqual({
      ok: true,
      context: [
        { plugin: 'a', text: 'one' },
        { plugin: 'a', text: 'two' },
        { plugin: 'b', text: 'three' },
      ],
    });
  });

  it('puts a refusal before a failed check, and the first refusal before a later one', () => {
    expect(
      judgeSubmission([crashed, said('b', { refusal: 'no' }), said('c', { refusal: 'never' })], {
        canAsk: true,
        sendUnchecked: true,
        onGuardFailure: 'allow',
      }),
    ).toEqual({ ok: false, code: 'prompt_refused', plugin: 'b', reason: 'no' });
  });

  it.each([
    ['the default', undefined, true, false, { canSend: true }],
    ['ask', 'ask', true, false, { canSend: true }],
    ['ask, nobody there', 'ask', false, false, { canSend: false }],
    ['ask, nobody there, asked to send', 'ask', false, true, { canSend: false }],
    ['ask, sent anyway', 'ask', true, true, undefined],
    ['deny', 'deny', true, false, { canSend: false }],
    ['deny, sent anyway', 'deny', true, true, { canSend: false }],
    ['allow', 'allow', true, false, undefined],
    ['allow, nobody there', 'allow', false, false, undefined],
  ] as const)('follows the rule %s for a failed check', (_, rule, canAsk, sent, stopped) => {
    const verdict = judgeSubmission([crashed], {
      canAsk,
      sendUnchecked: sent,
      onGuardFailure: rule,
    });
    expect(verdict).toEqual(
      stopped
        ? { ok: false, code: 'prompt_check_failed', plugin: 'Release guard', ...stopped }
        : { ok: true, context: [] },
    );
  });

  it('lets a plugin ask for a stricter rule, never for a looser one', () => {
    const strict = said('strict', { failures: [{ demand: 'deny' }] });
    const loose = said('loose', { failures: [{ demand: 'allow' }] });
    expect(judgeSubmission([crashed, strict], { canAsk: true, sendUnchecked: true })).toMatchObject(
      { plugin: 'strict', canSend: false },
    );
    expect(
      judgeSubmission([loose], { canAsk: true, onGuardFailure: 'deny', sendUnchecked: true }),
    ).toMatchObject({ plugin: 'loose', canSend: false });
  });

  it('says when a check ran out of its time', () => {
    const slow = said('slow', { failures: [{ slow: true }] });
    expect(judgeSubmission([slow], { canAsk: true })).toMatchObject({ slow: true });
    expect(judgeSubmission([crashed], { canAsk: true })).not.toHaveProperty('slow');
  });

  it('logs that a person sent a message no plugin had checked', () => {
    judgeSubmission([crashed], { canAsk: true, sendUnchecked: true });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"Release guard"'));
  });
});

describe('admitSubmission', () => {
  it('asks nobody and adds nothing where no plugin reads messages', async () => {
    const checker = jest.fn();
    setPluginHookSource({ hasHooks: () => true, register: () => 0, checkSubmission: checker });
    setSubmissionHost(checker);
    await expect(admitSubmission({ ...check, text: 'hello' }, undefined)).resolves.toEqual({
      ok: true,
    });
    expect(checker).not.toHaveBeenCalled();
  });

  it('gives a plugin the text and the ids, nothing else', async () => {
    const checker = jest.fn<ReturnType<SubmissionChecker>, Parameters<SubmissionChecker>>(
      async () => ({ ok: true, context: [] }),
    );
    install(checker);
    await admitSubmission({ ...check, text: 'hello', sendUnchecked: false }, undefined);
    expect(checker.mock.calls[0][0]).toEqual({ ...check, prompt: 'hello', sendUnchecked: false });
  });

  it('names the plugin and its reason in a refusal', async () => {
    install(async () => ({ ok: false, code: 'prompt_refused', plugin: 'Guard', reason: 'No.' }));
    await expect(admitSubmission({ ...check, text: 'hello' }, undefined)).resolves.toEqual({
      ok: false,
      status: 400,
      body: {
        code: 'plugin_refused',
        plugin: 'Guard',
        reason: 'No.',
        message: 'The plugin "Guard" refused this message: No.',
      },
    });
  });

  it('counts no answer at all as a failed check of every plugin', async () => {
    install(async () => {
      throw new Error('unreachable');
    });
    await expect(admitSubmission({ ...check, text: 'hello' }, undefined)).resolves.toMatchObject({
      ok: false,
      body: { code: 'plugin_check_failed', plugin: 'Release guard', canSend: true },
    });
    install(
      async () => {
        throw new Error('unreachable');
      },
      { onGuardFailure: 'allow' },
    );
    await expect(admitSubmission({ ...check, text: 'hello' }, undefined)).resolves.toMatchObject({
      ok: true,
    });
  });

  it('stops waiting after the time the plugins have', async () => {
    install(
      (_, signal) =>
        new Promise((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason)),
        ),
      { limitMs: 20 },
    );
    await expect(admitSubmission({ ...check, text: 'hello' }, undefined)).resolves.toMatchObject({
      ok: false,
      body: { code: 'plugin_check_failed' },
    });
  });

  it('runs no plugin in this process once another one checks', async () => {
    const here = jest.fn();
    install(here);
    const host = jest.fn<ReturnType<SubmissionHost>, Parameters<SubmissionHost>>(async () => ({
      ok: true,
      context: [{ plugin: 'a', text: 'note' }],
    }));
    setSubmissionHost(host);
    await expect(admitSubmission({ ...check, text: 'hello' }, undefined)).resolves.toEqual({
      ok: true,
      pluginContext: [{ plugin: 'a', text: 'note' }],
    });
    expect(here).not.toHaveBeenCalled();
    expect(host.mock.calls[0][0]).toEqual({ ...check, prompt: 'hello', hooks: ['Release guard'] });
  });
});

describe('a run that another process handed over', () => {
  const passes: SubmissionChecker = async () => ({
    ok: true,
    context: [{ plugin: 'Release guard', text: 'note' }],
  });
  const send = (readers: MessageReaders | undefined, extra: Partial<typeof check> = {}) =>
    withRunTicket(
      'ticket',
      () => admitSubmission({ ...check, ...extra, text: 'hello' }, undefined),
      { readers },
    );
  const audit = { hooks: [{ plugin: 'Release guard' }, { plugin: 'Audit' }] };

  it('says which hooks read messages, with their rules, and nothing where none does', () => {
    expect(listMessageReaders()).toBeUndefined();
    install(passes, { unanswered: [] });
    expect(listMessageReaders()).toBeUndefined();
    install(passes, {
      unanswered: [crashed, said('Audit', { failures: [{ demand: 'deny' }, {}] })],
      onGuardFailure: 'allow',
    });
    expect(listMessageReaders()).toEqual({
      hooks: [
        { plugin: 'Release guard' },
        { plugin: 'Audit', demand: 'deny' },
        { plugin: 'Audit' },
      ],
      onGuardFailure: 'allow',
    });
  });

  it('is read by the plugins here when none is missing', async () => {
    install(passes);
    const readers = listMessageReaders();
    await expect(send(readers)).resolves.toEqual({
      ok: true,
      pluginContext: [{ plugin: 'Release guard', text: 'note' }],
    });
    await expect(send(undefined)).resolves.toMatchObject({ ok: true });
  });

  it('counts a missing plugin as a failed check, also where no plugin is left', async () => {
    const failed = { ok: false, body: { code: 'plugin_check_failed', canSend: true } };
    await expect(send(audit)).resolves.toMatchObject(failed);
    install(passes);
    await expect(send(audit)).resolves.toMatchObject({
      ...failed,
      body: { plugin: 'Audit', canSend: true },
    });
    await expect(send(audit, { canAsk: false })).resolves.toMatchObject({
      ok: false,
      body: { plugin: 'Audit', canSend: false },
    });
    const twice = { hooks: [{ plugin: 'Release guard' }, { plugin: 'Release guard' }] };
    await expect(send(twice)).resolves.toMatchObject(failed);
  });

  it.each([
    ['deny', undefined],
    [undefined, 'deny'],
  ] as const)(
    'takes the strictest rule of a plugin that lacks a hook: %s, %s',
    async (...rules) => {
      install(passes);
      const hooks = rules.map((demand) => ({ plugin: 'Release guard', ...(demand && { demand }) }));
      await expect(send({ hooks })).resolves.toMatchObject({
        ok: false,
        body: { plugin: 'Release guard', canSend: false },
      });
    },
  );

  it('follows the rule of the process that took the message', async () => {
    install(passes, { onGuardFailure: 'deny' });
    await expect(send({ ...audit, onGuardFailure: 'allow' })).resolves.toMatchObject({ ok: true });
    const strict = { hooks: [{ plugin: 'Audit', demand: 'deny' as const }] };
    await expect(
      withRunTicket(
        'ticket',
        () => admitSubmission({ ...check, text: 'hello', sendUnchecked: true }, undefined),
        { readers: strict },
      ),
    ).resolves.toMatchObject({ ok: false, body: { plugin: 'Audit', canSend: false } });
  });

  it('is still read by the plugins that are here when its sender goes on without one', async () => {
    const checker = jest.fn<ReturnType<SubmissionChecker>, Parameters<SubmissionChecker>>(
      async () => ({ ok: false, code: 'prompt_refused', plugin: 'Release guard', reason: 'No.' }),
    );
    install(checker);
    await expect(
      withRunTicket(
        'ticket',
        () => admitSubmission({ ...check, text: 'hello', sendUnchecked: true }, undefined),
        { readers: audit },
      ),
    ).resolves.toMatchObject({ ok: false, body: { code: 'plugin_refused' } });
    expect(checker).toHaveBeenCalledTimes(1);
  });
});

describe('filterPluginNotes', () => {
  it('leaves out added text that the rules for messages would block', () => {
    const clean = { plugin: 'a', text: 'Use the release calendar.' };
    expect(
      filterPluginNotes([clean, { plugin: 'b', text: 'key sk-proj-DEFAULT-STARTER' }], pii),
    ).toEqual([clean]);
    expect(warn).toHaveBeenCalledWith(expect.not.stringContaining('sk-'));
  });

  it('keeps everything where no rule is set', () => {
    const notes = [{ plugin: 'a', text: 'anything' }];
    expect(filterPluginNotes(notes, undefined)).toEqual(notes);
    expect(filterPluginNotes(undefined, undefined)).toEqual([]);
  });
});
