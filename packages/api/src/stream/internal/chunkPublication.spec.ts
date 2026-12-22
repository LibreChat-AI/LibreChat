import {
  encodeLoggedChunk,
  readChunkEmission,
  readChunkFrontier,
  stampChunkEmission,
} from './chunkPublication';

describe('logged chunk stamps', () => {
  const logged = (text: string, emission?: [string, number]): unknown => {
    const chunk = { event: 'on_message_delta', data: { text } };
    if (emission != null) {
      stampChunkEmission(chunk, emission);
    }
    return JSON.parse(encodeLoggedChunk(chunk));
  };

  it('writes the stamp beside the event and leaves an unstamped chunk as it was', () => {
    expect(logged('a', ['owner', 3])).toEqual({
      event: 'on_message_delta',
      data: { text: 'a' },
      emission: ['owner', 3],
    });
    expect(logged('a')).toEqual({ event: 'on_message_delta', data: { text: 'a' } });
  });

  it('does not stamp the chunk the log was written from', () => {
    const chunk = { event: 'on_message_delta', data: {} };
    encodeLoggedChunk(chunk);
    expect(readChunkEmission(chunk)).toBeUndefined();
  });

  it('reports the furthest count of each emitter', () => {
    const frontier = readChunkFrontier([
      logged('a', ['first', 4]),
      logged('b', ['second', 1]),
      logged('c', ['first', 2]),
      logged('d'),
    ]);
    expect(frontier).toEqual(
      new Map([
        ['first', 4],
        ['second', 1],
      ]),
    );
  });

  it('reports nothing for a log without a usable stamp', () => {
    expect(readChunkFrontier([logged('a'), { emission: ['owner', '3'] }, null])).toBeUndefined();
  });
});
