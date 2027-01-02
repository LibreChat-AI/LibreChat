import type { ServerSentEvent } from '~/types/events';
import { InMemoryEventTransport } from '~/stream/implementations/InMemoryEventTransport';
import { InMemoryJobStore } from '~/stream/implementations/InMemoryJobStore';
import { GenerationJobManagerClass } from '~/stream/GenerationJobManager';

const STREAM = 'chat-1';
const files = [{ file_id: 'f-1', text: 'What the file says' }];
/** A stored message with every field that a turn stores for itself. */
const stored = {
  messageId: 'm-1',
  conversationId: STREAM,
  text: 'A colour?',
  isCreatedByUser: true,
  contextUpdates: [{ key: 'note', value: 'kept' }],
  contextAnchor: [{ key: 'note', value: 'kept' }],
  providerBlock: 'input',
};
const shown = {
  messageId: 'm-1',
  conversationId: STREAM,
  text: 'A colour?',
  isCreatedByUser: true,
};

describe('What a turn stores for itself stays on the server', () => {
  let manager: GenerationJobManagerClass;
  let store: InMemoryJobStore;
  let sent: ServerSentEvent[];

  beforeEach(async () => {
    store = new InMemoryJobStore();
    manager = new GenerationJobManagerClass();
    manager.configure({ jobStore: store, eventTransport: new InMemoryEventTransport() });
    manager.initialize();
    sent = [];
    await manager.createJob(STREAM, 'user-1', STREAM);
  });

  afterEach(() => manager.destroy());

  const follow = () =>
    manager.subscribe(
      STREAM,
      (event) => void sent.push(event),
      (event) => void sent.push(event),
    );
  const created: ServerSentEvent = {
    created: true,
    message: Object.assign({ files }, stored),
    streamId: STREAM,
  };

  it('in the events a page follows, and the turn keeps its own copy', async () => {
    await follow();
    await manager.emitChunk(STREAM, created);
    await manager.emitDone(STREAM, {
      final: true,
      requestMessage: stored,
      responseMessage: { ...stored, messageId: 'm-2' },
    });

    expect(sent).toEqual([
      { created: true, message: { ...shown, files }, streamId: STREAM },
      { final: true, requestMessage: shown, responseMessage: { ...shown, messageId: 'm-2' } },
    ]);
    expect(created.message).toMatchObject(stored);
  });

  it('in the events kept for a page that comes later', async () => {
    await manager.emitChunk(STREAM, created);
    await follow();

    expect(sent).toEqual([{ created: true, message: { ...shown, files }, streamId: STREAM }]);
  });

  it('in the record a resume reads, which keeps the files of the turn', async () => {
    await manager.emitChunk(STREAM, created);

    const { userMessage } = (await store.getJob(STREAM)) ?? {};
    expect(userMessage).toMatchObject({ messageId: 'm-1', text: 'A colour?', files });
    expect(JSON.stringify(userMessage)).not.toContain('kept');
  });
});
