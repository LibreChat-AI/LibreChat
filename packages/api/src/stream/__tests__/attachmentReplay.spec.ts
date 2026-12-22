import type { ServerSentEvent } from '~/types';
import { ATTACHMENTS, KINDS, attachmentData, searchSnapshot } from './helpers/attachments';
import { InMemoryEventTransport } from '~/stream/implementations/InMemoryEventTransport';
import { InMemoryJobStore } from '~/stream/implementations/InMemoryJobStore';
import { GenerationJobManagerClass } from '~/stream/GenerationJobManager';

const STREAM = 'conversation-1';

describe('attachments for a reader who joins a running reply late (memory store)', () => {
  let manager: GenerationJobManagerClass;
  let transport: InMemoryEventTransport;

  beforeEach(async () => {
    manager = new GenerationJobManagerClass();
    transport = new InMemoryEventTransport();
    manager.configure({
      jobStore: new InMemoryJobStore({ ttlAfterComplete: 60000 }),
      eventTransport: transport,
      isRedis: false,
    });
    manager.initialize();
    await manager.createJob(STREAM, 'user-1');
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await manager.destroy();
  });

  /** What one reader is sent: the sync frame's replayed events, then live delivery. */
  async function join() {
    const live: ServerSentEvent[] = [];
    const { subscription, resumeState, pendingEvents } = await manager.subscribeWithResume(
      STREAM,
      (event) => live.push(event),
    );
    const replayed: ServerSentEvent[] = JSON.parse(JSON.stringify(pendingEvents));
    subscription?.activate();
    return { live, replayed, resumeState, leave: () => subscription?.unsubscribe() };
  }

  describe.each(['a second reader', 'a reader who reloads'])('%s', (reader) => {
    test.each(KINDS)('gets a %s sent earlier, once', async (kind) => {
      const first = await join();
      await manager.emitChunk(STREAM, ATTACHMENTS[kind]);
      expect(attachmentData(first.live)).toEqual([ATTACHMENTS[kind].data]);
      if (reader === 'a reader who reloads') {
        first.leave();
      }

      const late = await join();
      expect(late.resumeState).not.toBeNull();
      expect(attachmentData([...late.replayed, ...late.live])).toEqual([ATTACHMENTS[kind].data]);
    });
  });

  test('keeps the order attachments were sent in and goes on with the live ones', async () => {
    await manager.emitChunk(STREAM, ATTACHMENTS.file);
    await manager.emitChunk(STREAM, ATTACHMENTS.ui_resources);
    const late = await join();
    await manager.emitChunk(STREAM, ATTACHMENTS.image);
    expect(attachmentData(late.replayed)).toEqual([
      ATTACHMENTS.file.data,
      ATTACHMENTS.ui_resources.data,
    ]);
    expect(attachmentData(late.live)).toEqual([ATTACHMENTS.image.data]);
  });

  test('sends only the latest snapshot of one search', async () => {
    for (const processed of [0, 1, 2]) {
      await manager.emitChunk(STREAM, searchSnapshot(processed));
    }
    const late = await join();
    expect(attachmentData(late.replayed)).toEqual([searchSnapshot(2).data]);
  });

  test('sends a file with its resolved preview once', async () => {
    const pending = { file_id: 'deck', filepath: '/deck.pptx', toolCallId: 'call-deck' };
    const workspaceChange = { path: 'deck.pptx' };
    await manager.emitChunk(STREAM, {
      event: 'attachment',
      data: { ...pending, workspaceChange, status: 'pending', text: null },
    });
    await manager.emitChunk(STREAM, {
      event: 'attachment',
      data: { ...pending, status: 'ready', text: '<p>slide</p>' },
    });
    const late = await join();
    expect(attachmentData(late.replayed)).toEqual([
      { ...pending, workspaceChange, status: 'ready', text: '<p>slide</p>' },
    ]);
  });

  test('keeps one file apart per tool call, and two results of one tool call apart', async () => {
    const shared = { file_id: 'shared', filepath: '/shared.txt' };
    const memory = { type: 'memory', toolCallId: 'call_0' };
    const sent = [
      { ...shared, toolCallId: 'call-a' },
      { ...shared, toolCallId: 'call-b' },
      { ...memory, memory: { key: 'a', value: '1' } },
      { ...memory, memory: { key: 'b', value: '2' } },
    ];
    for (const data of sent) {
      await manager.emitChunk(STREAM, { event: 'attachment', data });
    }
    await manager.emitChunk(STREAM, { event: 'attachment', data: { ...sent[3] } });
    const late = await join();
    expect(attachmentData(late.replayed)).toEqual(sent);
  });

  test.each(['before the snapshot', 'after the snapshot', 'while subscribing'] as const)(
    'delivers an attachment sent %s once',
    async (window) => {
      await manager.emitChunk(STREAM, ATTACHMENTS.file);
      let sent = false;
      const send = async (at: typeof window) => {
        if (!sent && at === window) {
          sent = true;
          await manager.emitChunk(STREAM, ATTACHMENTS.image);
        }
      };
      const read = manager.getResumeState.bind(manager);
      jest.spyOn(manager, 'getResumeState').mockImplementation(async (...args) => {
        await send('before the snapshot');
        const state = await read(...args);
        await send('after the snapshot');
        return state;
      });
      const subscribe = transport.subscribe.bind(transport);
      jest.spyOn(transport, 'subscribe').mockImplementation((...args) => {
        void send('while subscribing');
        return subscribe(...args);
      });
      const late = await join();
      expect(sent).toBe(true);
      expect(attachmentData([...late.replayed, ...late.live])).toEqual([
        ATTACHMENTS.file.data,
        ATTACHMENTS.image.data,
      ]);
    },
  );
});
