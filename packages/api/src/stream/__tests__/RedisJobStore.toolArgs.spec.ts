import { RedisJobStore } from '../implementations/RedisJobStore';
import { first, open, piece } from './helpers/toolArgs';

const read = async (chunks: object[]) => {
  const store: RedisJobStore = Object.create(RedisJobStore.prototype);
  Object.defineProperty(store, 'getChunkSnapshot', {
    value: async () => ({ chunks, durableEventCount: chunks.length }),
  });
  return store.getContentParts('run', undefined, { durableOnly: true });
};

const emission = (ordinal: number) => ({ emission: ['owner', ordinal] });

describe('RedisJobStore tool arguments', () => {
  it('returns what an unfinished call has written beside the content, not in it', async () => {
    const result = await read([
      open('x', 0),
      first('x'),
      { ...piece('x', '{"a"'), ...emission(3) },
      { ...piece('x', ':1'), ...emission(4) },
    ]);

    expect(result?.writtenArgs).toEqual(new Map([['x', '{"a":1']]));
    expect(JSON.stringify(result?.content)).not.toContain(':1');
  });

  it('returns none when a chunk carries no stamp to tell it from its live delivery', async () => {
    const result = await read([
      open('x', 0),
      first('x'),
      piece('x', '{"a"'),
      { ...piece('x', ':1'), ...emission(4) },
    ]);

    expect(result?.content).toHaveLength(1);
    expect(result?.writtenArgs).toBeUndefined();
  });
});
