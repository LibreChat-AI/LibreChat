import type { ChatController, ChatControllerOptions, ChatLink, ChatPhase } from '../controller';
import type { ChatPanelEvent } from '../events';
import type { ChatTarget } from '../target';
import { createChatController, linkChat } from '../controller';

const agent = (agentId: string): ChatTarget => ({ endpoint: 'agents', agentId });
const spec: ChatTarget = {
  endpoint: 'Team models',
  endpointType: 'custom',
  model: 'large',
  spec: 'general',
};

/** Lets queued microtasks, and so events, run. */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve));

function mount(chat: ChatController, session = 'session') {
  const events: ChatPanelEvent[] = [];
  const link = linkChat(chat, session);
  const detach = link.attach((event) => void events.push(event));
  return { link, events, detach };
}

/** What the link's own transcript is doing. */
const report = (link: ChatLink, phase: ChatPhase) => link.report(phase, link.getView().seat.key);

function start(options?: ChatControllerOptions) {
  const chat = createChatController(options);
  return { chat, ...mount(chat) };
}

describe('createChatController', () => {
  it('starts on a new chat with no target', () => {
    expect(createChatController().getSnapshot()).toEqual({
      conversationId: null,
      title: null,
      target: null,
      targetStatus: 'none',
      status: 'ready',
      error: null,
    });
  });

  it.each(['', 'new', null, undefined])('reads %p as no saved chat', (conversationId) => {
    const chat = createChatController({ conversationId });
    expect(chat.getSnapshot()).toMatchObject({ conversationId: null, status: 'ready' });
  });

  it('refuses a controller it did not make', () => {
    const chat = createChatController();
    expect(() => linkChat({ ...chat }, 'session')).toThrow('createChatController');
  });

  it('keeps its snapshot until something in it changes', () => {
    const { chat, link } = start({ defaultTarget: spec });
    const before = chat.getSnapshot();
    const listener = jest.fn();
    chat.subscribe(listener);
    report(link, { status: 'ready', error: null });
    link.judge('unrelated', true);
    chat.select({ ...spec });
    expect(chat.getSnapshot()).toBe(before);
    expect(listener).not.toHaveBeenCalled();
  });
});

describe('the target of the next turn', () => {
  it('is the default in a new chat with nothing remembered', async () => {
    const { chat, events } = start({ defaultTarget: spec });
    expect(chat.getSnapshot()).toMatchObject({ target: spec, targetStatus: 'ready' });
    await settle();
    expect(events).toEqual([]);
  });

  it('is the remembered agent once the reader is known to have it', async () => {
    const { chat, link, events } = start({ defaultTarget: spec, target: agent('kept') });
    expect(chat.getSnapshot()).toMatchObject({ target: agent('kept'), targetStatus: 'resolving' });
    link.judge('kept', true);
    expect(chat.getSnapshot()).toMatchObject({ target: agent('kept'), targetStatus: 'ready' });
    await settle();
    expect(events).toEqual([]);
  });

  it('falls back to the default, once, when the remembered agent is gone', async () => {
    const { chat, link, events } = start({ defaultTarget: spec, target: agent('gone') });
    link.judge('gone', false);
    link.judge('gone', false);
    expect(chat.getSnapshot()).toMatchObject({ target: spec, targetStatus: 'ready' });
    chat.open(null);
    expect(chat.getSnapshot()).toMatchObject({ target: spec, targetStatus: 'ready' });
    await settle();
    expect(events.filter(({ type }) => type === 'target')).toEqual([
      { type: 'target', target: spec, reason: 'fallback' },
    ]);
  });

  it('is unavailable when the agent is gone and there is no default', async () => {
    const { chat, link, events } = start({ target: agent('gone') });
    link.judge('gone', false);
    expect(chat.getSnapshot()).toMatchObject({
      target: agent('gone'),
      targetStatus: 'unavailable',
    });
    await settle();
    expect(events).toEqual([]);
  });

  it('is what a saved chat stores, whatever is remembered', () => {
    const { chat, link } = start({
      conversationId: 'saved',
      defaultTarget: spec,
      target: agent('remembered'),
    });
    expect(chat.getSnapshot()).toMatchObject({ target: null, targetStatus: 'resolving' });
    link.describe('saved', { title: 'Saved', target: agent('stored') });
    link.judge('stored', true);
    expect(chat.getSnapshot()).toMatchObject({
      title: 'Saved',
      target: agent('stored'),
      targetStatus: 'ready',
    });
  });

  it('never moves a saved chat off an agent that is gone', async () => {
    const { chat, link, events } = start({ conversationId: 'saved', defaultTarget: spec });
    link.describe('saved', { target: agent('gone') });
    link.judge('gone', false);
    expect(chat.getSnapshot()).toMatchObject({
      target: agent('gone'),
      targetStatus: 'unavailable',
    });
    await settle();
    expect(events.map(({ type }) => type)).toEqual(['conversation']);
    chat.select(null);
    expect(chat.getSnapshot()).toMatchObject({ target: spec, targetStatus: 'ready' });
  });

  it('is the default in a saved chat that stores none', () => {
    const { chat, link } = start({ conversationId: 'saved', defaultTarget: spec });
    link.describe('saved', { target: null });
    expect(chat.getSnapshot()).toMatchObject({ target: spec, targetStatus: 'ready' });
  });

  it('is the pick, in this chat and in the next new one', async () => {
    const { chat, link, events } = start({ conversationId: 'saved', defaultTarget: spec });
    link.describe('saved', { target: spec });
    link.select(agent('picked'), true);
    expect(chat.getSnapshot()).toMatchObject({ target: agent('picked'), targetStatus: 'ready' });
    link.open('other');
    link.describe('other', { target: spec });
    expect(chat.getSnapshot()).toMatchObject({ target: spec });
    link.open(null);
    expect(chat.getSnapshot()).toMatchObject({ target: agent('picked'), targetStatus: 'ready' });
    await settle();
    expect(events).toContainEqual({ type: 'target', target: agent('picked'), reason: 'user' });
  });

  it('checks an agent again when it is chosen again', () => {
    const { chat, link } = start({ target: agent('back') });
    link.judge('back', false);
    chat.select(agent('back'));
    expect(chat.getSnapshot().targetStatus).toBe('resolving');
    link.judge('back', true);
    expect(chat.getSnapshot().targetStatus).toBe('ready');
  });

  it('becomes unavailable when a new chat is saved and its agent then goes', () => {
    const { chat, link } = start({ defaultTarget: spec, target: agent('kept') });
    link.judge('kept', true);
    link.start('created');
    link.judge('kept', false);
    expect(chat.getSnapshot()).toMatchObject({
      target: agent('kept'),
      targetStatus: 'unavailable',
    });
  });

  it('follows what a saved chat last ran against', () => {
    const { chat, link } = start({ conversationId: 'saved' });
    link.describe('saved', { target: agent('stored') });
    link.start('saved', spec);
    expect(link.getView().stored).toEqual(spec);
    link.start('saved');
    link.start('other', agent('elsewhere'));
    expect(chat.getSnapshot()).toMatchObject({ target: spec, targetStatus: 'ready' });
  });

  it('stays on the default a new chat fell back to once that chat is saved', () => {
    const { chat, link } = start({ defaultTarget: spec, target: agent('gone') });
    link.judge('gone', false);
    link.start('created');
    expect(chat.getSnapshot()).toMatchObject({ target: spec, targetStatus: 'ready' });
  });

  it('stays on the default once the chat is saved when the host chose an agent that is gone', () => {
    const { chat, link } = start({ target: agent('gone'), defaultTarget: spec });
    chat.select(agent('gone'));
    link.judge('gone', false);
    link.start('created');
    expect(chat.getSnapshot()).toMatchObject({ target: spec, targetStatus: 'ready' });
  });
});

describe('opening chats', () => {
  it('reports each opening once, with who did it and where it came from', async () => {
    const { chat, link, events } = start({ conversationId: 'first' });
    link.open('second');
    link.open('second');
    chat.open(null);
    chat.open(null);
    await settle();
    expect(events).toEqual([
      {
        type: 'conversation',
        reason: 'opened',
        conversationId: 'first',
        previousId: null,
        origin: 'host',
      },
      {
        type: 'conversation',
        reason: 'opened',
        conversationId: 'second',
        previousId: 'first',
        origin: 'user',
      },
      {
        type: 'conversation',
        reason: 'cleared',
        conversationId: null,
        previousId: 'second',
        origin: 'host',
      },
      {
        type: 'conversation',
        reason: 'cleared',
        conversationId: null,
        previousId: null,
        origin: 'host',
      },
    ]);
  });

  it('keeps the transcript on screen when a new chat is given its id', async () => {
    const { chat, link, events } = start({ defaultTarget: spec });
    const { seat } = link.getView();
    link.start('created');
    link.start('another');
    expect(link.getView().seat).toBe(seat);
    expect(chat.getSnapshot()).toMatchObject({ conversationId: 'created', target: spec });
    await settle();
    expect(events).toEqual([
      {
        type: 'conversation',
        reason: 'created',
        conversationId: 'created',
        previousId: null,
        origin: 'user',
      },
    ]);
  });

  it('opens a chat that failed to load again', () => {
    const { chat, link } = start({ conversationId: 'saved' });
    report(link, { status: 'failed', error: 'not_found' });
    expect(chat.getSnapshot()).toMatchObject({ status: 'failed', error: 'not_found' });
    const { key } = link.getView().seat;
    chat.open('saved');
    expect(chat.getSnapshot()).toMatchObject({ status: 'loading', error: null });
    expect(link.getView().seat.key).not.toBe(key);
  });

  it('ignores what it learns about a chat it has left', () => {
    const { chat, link } = start({ conversationId: 'first' });
    chat.open('second');
    link.describe('first', { title: 'First', target: spec });
    expect(chat.getSnapshot()).toMatchObject({ title: null, target: null });
  });
});

describe('open', () => {
  const ready: ChatPhase = { status: 'ready', error: null };

  it('settles once the chat it asked for has loaded', async () => {
    const { chat, link } = start();
    const settled = jest.fn();
    const opened = chat.open('saved').then(settled);
    await settle();
    expect(settled).not.toHaveBeenCalled();
    report(link, ready);
    await opened;
    expect(settled).toHaveBeenCalledWith({ opened: true, conversationId: 'saved' });
    await expect(chat.open('saved')).resolves.toEqual({ opened: true, conversationId: 'saved' });
    await expect(chat.open(null)).resolves.toEqual({ opened: true, conversationId: null });
  });

  it.each(['not_found', 'unavailable'] as const)('says a chat is %s', async (code) => {
    const { chat, link } = start();
    const opened = chat.open('saved');
    report(link, { status: 'failed', error: code });
    await expect(opened).resolves.toEqual({ opened: false, conversationId: 'saved', code });
  });

  it('is not answered by the transcript of the chat before', async () => {
    const { chat, link } = start({ conversationId: 'first' });
    const { key } = link.getView().seat;
    const opened = chat.open('second');
    link.report(ready, key);
    expect(chat.getSnapshot().status).toBe('loading');
    report(link, { status: 'failed', error: 'not_found' });
    await expect(opened).resolves.toMatchObject({ opened: false, code: 'not_found' });
  });

  it('is superseded by another chat and closed by another account', async () => {
    const { chat, detach } = start();
    const first = chat.open('first');
    const second = chat.open('second');
    await expect(first).resolves.toEqual({
      opened: false,
      conversationId: 'first',
      code: 'superseded',
    });
    detach();
    mount(chat, 'another');
    await expect(second).resolves.toMatchObject({ conversationId: 'second', code: 'closed' });
  });
});

describe('events', () => {
  it('are delivered after the snapshot changed, one at a time', async () => {
    const chat = createChatController();
    const seen: string[] = [];
    linkChat(chat, 'session').attach((event) => {
      if (event.type !== 'conversation') {
        return;
      }
      seen.push(`start ${event.conversationId}`);
      expect(chat.getSnapshot().conversationId).toBe(event.conversationId);
      if (event.conversationId === 'first') {
        chat.open('second');
      }
      seen.push(`end ${event.conversationId}`);
    });
    chat.open('first');
    expect(seen).toEqual([]);
    await settle();
    expect(seen).toEqual(['start first', 'end first', 'start second', 'end second']);
  });

  it('continue after a listener throws', async () => {
    const report = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const chat = createChatController();
    const seen: ChatPanelEvent[] = [];
    linkChat(chat, 'session').attach((event) => {
      seen.push(event);
      throw new Error('listener');
    });
    chat.open('first');
    chat.open('second');
    await settle();
    expect(seen).toHaveLength(2);
    expect(report).toHaveBeenCalledTimes(2);
    report.mockRestore();
  });

  it('wait for a panel', async () => {
    const chat = createChatController();
    chat.open('saved');
    await settle();
    const { events } = mount(chat);
    await settle();
    expect(events).toHaveLength(1);
  });
});

describe('attaching panels', () => {
  it('fires nothing again when React mounts a panel twice', async () => {
    const chat = createChatController({ conversationId: 'saved' });
    const events: ChatPanelEvent[] = [];
    const link = linkChat(chat, 'session');
    const deliver = (event: ChatPanelEvent) => void events.push(event);
    link.attach(deliver)();
    const { seat } = link.getView();
    link.attach(deliver);
    await settle();
    expect(events).toHaveLength(1);
    expect(link.getView().seat).toBe(seat);
  });

  it('opens the chat from the server in the next panel once it has an id', async () => {
    const chat = createChatController({ defaultTarget: spec });
    const first = mount(chat);
    first.link.start('created');
    report(first.link, { status: 'running', error: null });
    await settle();
    expect(first.events).toHaveLength(1);
    first.detach();
    expect(chat.getSnapshot().status).toBe('loading');
    const second = mount(chat);
    expect(second.link.getView().seat.id).toBe('created');
    expect(chat.getSnapshot()).toMatchObject({ conversationId: 'created', target: spec });
    await settle();
    expect(second.events).toEqual([]);
  });

  describe('when two overlap', () => {
    let older: ReturnType<typeof mount>;
    let newer: ReturnType<typeof mount>;
    let chat: ChatController;
    let warn: jest.SpyInstance;

    beforeEach(async () => {
      warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      chat = createChatController({ conversationId: 'first' });
      older = mount(chat);
      await settle();
      report(older.link, { status: 'running', error: null });
      newer = mount(chat);
    });

    afterEach(() => {
      older.detach();
      newer.detach();
      warn.mockRestore();
    });

    it('follows the newest and keeps what the older one shows', async () => {
      const shown = older.link.getView();
      chat.open('second');
      expect(older.link.getView()).toBe(shown);
      expect(newer.link.getView().snapshot.conversationId).toBe('second');
      older.link.open('third');
      older.link.select(agent('picked'), true);
      report(older.link, { status: 'paused', error: null });
      expect(chat.getSnapshot()).toMatchObject({ conversationId: 'second', status: 'loading' });
      await settle();
      expect(newer.events.map((event) => event.type)).toEqual(['conversation']);
      expect(older.events).toHaveLength(1);
    });

    it('hands back to the older one, with what its transcript is doing', () => {
      newer.detach();
      expect(chat.getSnapshot().status).toBe('running');
      older.link.open('second');
      expect(chat.getSnapshot().conversationId).toBe('second');
    });

    it('opens a chat the older one started from the server in the newer one', () => {
      newer.detach();
      older.link.open(null);
      older.link.start('created', spec);
      const shown = older.link.getView();
      newer = mount(chat);
      expect(newer.link.getView().seat.id).toBe('created');
      expect(chat.getSnapshot()).toMatchObject({ conversationId: 'created', status: 'loading' });
      expect(older.link.getView().seat).toBe(shown.seat);
      older.detach();
      expect(newer.link.getView().seat.id).toBe('created');
    });

    it('ignores the older one going first', () => {
      older.detach();
      older.detach();
      newer.link.open('second');
      expect(chat.getSnapshot().conversationId).toBe('second');
    });
  });

  it('warns once when two panels stay on one controller', () => {
    jest.useFakeTimers();
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const chat = createChatController();
    const first = mount(chat);
    const second = mount(chat);
    second.detach();
    jest.runAllTimers();
    expect(warn).not.toHaveBeenCalled();
    mount(chat);
    mount(chat);
    jest.runAllTimers();
    expect(warn).toHaveBeenCalledTimes(1);
    first.detach();
    warn.mockRestore();
    jest.useRealTimers();
  });

  it("drops one account's chat, choices and events for the next", async () => {
    const chat = createChatController({ conversationId: 'private', defaultTarget: spec });
    const first = mount(chat, 'one');
    await settle();
    first.link.describe('private', { title: 'Private', target: spec });
    chat.select(agent('picked'));
    first.detach();
    const second = linkChat(chat, 'two');
    expect(second.getView().snapshot).toMatchObject({ conversationId: null, title: null });
    const events: ChatPanelEvent[] = [];
    second.attach((event) => void events.push(event));
    expect(chat.getSnapshot()).toEqual({
      conversationId: null,
      title: null,
      target: spec,
      targetStatus: 'ready',
      status: 'ready',
      error: null,
    });
    await settle();
    expect(events).toEqual([]);
  });
});
