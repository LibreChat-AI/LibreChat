import { JsonPlusSerializer } from '@langchain/langgraph-checkpoint';
import { AIMessage, HumanMessage, ToolMessage } from '@librechat/agents/langchain/messages';
import type { BaseMessage } from '@librechat/agents/langchain/messages';
import type { Checkpoint } from '@langchain/langgraph-checkpoint';
import type { KeepArtifactsConfig } from '@librechat/agents';
import { MODEL_ONLY_ARTIFACT_KEY } from '~/agents/tools';
import { dropSeenPictures } from './pictures';

const PICTURE = 'x'.repeat(1000);

const call = (...ids: string[]) =>
  new AIMessage({
    content: '',
    tool_calls: ids.map((id) => ({ id, name: 'read_file', args: {} })),
  });

const LIMITS = { images: 2, chars: 1_000_000, dropAtOnce: 1, previews: 16 };

const read = (id: string, modelOnly = true, kept = false) =>
  new ToolMessage({
    id: `message-${id}`,
    tool_call_id: id,
    name: 'read_file',
    status: 'success',
    content: `Image: workspace/${id}.png`,
    artifact: {
      ...(modelOnly ? { [MODEL_ONLY_ARTIFACT_KEY]: true } : {}),
      content: [{ type: 'image_url', image_url: { url: PICTURE } }],
      ...(kept && { keep: { preview: [{ type: 'image_url', image_url: { url: 'small' } }] } }),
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
async function stored(
  messages: BaseMessage[],
  limits?: KeepArtifactsConfig,
): Promise<BaseMessage[]> {
  const serde = new JsonPlusSerializer();
  const [type, bytes] = await serde.dumpsTyped(dropSeenPictures(state(messages), limits));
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

  const long = () =>
    ['a', 'b', 'c'].flatMap((id) => [
      call(id, `skill-${id}`),
      read(id, true, true),
      read(`skill-${id}`),
    ]);

  it('keeps what the run still shows its model, and of the others the small copy', async () => {
    const later = await stored([...long(), call('d')], LIMITS);

    expect(pictures(later)).toEqual(['b', 'c']);
    expect((later[1] as ToolMessage).artifact.keep.preview).toHaveLength(1);
  });

  it('keeps only the small copies for a run without limits', async () => {
    const later = await stored([...long(), call('d')]);

    expect(pictures(later)).toEqual([]);
    expect((later[7] as ToolMessage).artifact.keep.preview).toHaveLength(1);
  });

  it('gives the same answer for a state that it has trimmed already', async () => {
    const once = await stored([...long(), call('d')], LIMITS);
    const again = state(once);
    expect(dropSeenPictures(again, LIMITS)).toBe(again);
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
