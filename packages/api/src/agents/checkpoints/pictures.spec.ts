import { JsonPlusSerializer } from '@langchain/langgraph-checkpoint';
import { AIMessage, HumanMessage, ToolMessage } from '@librechat/agents/langchain/messages';
import type { BaseMessage } from '@librechat/agents/langchain/messages';
import type { Checkpoint } from '@langchain/langgraph-checkpoint';
import { MODEL_ONLY_ARTIFACT_KEY } from '~/agents/tools';
import { dropSeenPictures } from './pictures';

const PICTURE = 'x'.repeat(1000);

const call = (...ids: string[]) =>
  new AIMessage({
    content: '',
    tool_calls: ids.map((id) => ({ id, name: 'read_file', args: {} })),
  });

const read = (id: string, modelOnly = true) =>
  new ToolMessage({
    id: `message-${id}`,
    tool_call_id: id,
    name: 'read_file',
    status: 'success',
    content: `Image: workspace/${id}.png`,
    artifact: {
      ...(modelOnly ? { [MODEL_ONLY_ARTIFACT_KEY]: true } : {}),
      content: [{ type: 'image_url', image_url: { url: PICTURE } }],
    },
  });

const state = (messages: BaseMessage[]) =>
  ({
    v: 4,
    id: 'checkpoint',
    ts: '',
    channel_values: { messages, other: ['kept'], empty: [] },
    channel_versions: {},
    versions_seen: {},
  }) as Checkpoint;

/** The messages as a later process reads them. */
async function stored(messages: BaseMessage[]): Promise<BaseMessage[]> {
  const serde = new JsonPlusSerializer();
  const [type, bytes] = await serde.dumpsTyped(dropSeenPictures(state(messages)));
  return (await serde.loadsTyped(type, bytes)).channel_values.messages;
}

const pictures = (messages: BaseMessage[]) =>
  messages.flatMap((message) =>
    message instanceof ToolMessage && message.artifact.content.length ? [message.tool_call_id] : [],
  );

describe('dropSeenPictures', () => {
  it('stores only the pictures that the model has not answered yet, and every line of text', async () => {
    const messages = [new HumanMessage('Fix it.'), call('a', 'b'), read('a'), read('b')];
    messages.push(call('c', 'd'), read('c'), read('d'));
    const later = await stored(messages);

    expect(pictures(later)).toEqual(['c', 'd']);
    expect(later[2]).toMatchObject({
      id: 'message-a',
      tool_call_id: 'a',
      name: 'read_file',
      status: 'success',
      content: 'Image: workspace/a.png',
    });
    expect(later).toHaveLength(messages.length);
  });

  it('leaves the running graph as it is', () => {
    const messages = [call('a'), read('a'), call('b')];
    dropSeenPictures(state(messages));

    expect(pictures(messages)).toEqual(['a']);
  });

  it('changes nothing without a picture that was seen, nor other results of tools', () => {
    for (const messages of [
      [call('a'), read('a')],
      [call('a'), read('a', false), call('b')],
    ]) {
      const before = state(messages);
      expect(dropSeenPictures(before)).toBe(before);
    }
  });
});
