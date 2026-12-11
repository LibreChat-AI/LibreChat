import { Writable } from 'node:stream';
import { createAgentByteOutput } from './byteOutput';

describe('Agent byte output', () => {
  it('forwards exact bytes across UTF-8 splits and waits for a saturated reader', async () => {
    const parts: Buffer[] = [];
    const acknowledgements: Array<() => void> = [];
    const sink = new Writable({
      highWaterMark: 1,
      write(bytes: Buffer, _encoding, done) {
        parts.push(Buffer.from(bytes));
        acknowledgements.push(done);
      },
    });
    const raw = Buffer.from(': pulse\n\ndata: {"word":"雪"}\n\ndata: [DONE]\n\n');
    const split = raw.indexOf(Buffer.from('雪')) + 1;
    const output = createAgentByteOutput(
      sink,
      { maxBufferedBytes: 100, writeStallMs: 5000 },
      jest.fn(),
    );
    output.writer.write(raw.subarray(0, split));
    output.writer.write(raw.subarray(split));
    output.end();
    expect(parts).toHaveLength(1);
    acknowledgements.shift()!();
    await new Promise<void>((r) => setImmediate(r));
    expect(parts).toHaveLength(2);
    acknowledgements.shift()!();
    await output.done;
    expect(Buffer.concat(parts)).toEqual(raw);
  });

  it.each(['overflow', 'stall', 'disconnect', 'write failure'])(
    'aborts a stalled producer on %s',
    async (failure) => {
      let acknowledge: ((error?: Error | null) => void) | undefined;
      const sink = new Writable({
        write(_bytes, _encoding, done) {
          acknowledge = done;
        },
      });
      const abort = jest.fn();
      const output = createAgentByteOutput(sink, { maxBufferedBytes: 6, writeStallMs: 30 }, abort);
      output.writer.write('first');
      if (failure === 'overflow') output.writer.write('next');
      if (failure === 'disconnect') sink.destroy();
      if (failure === 'write failure') acknowledge!(new Error('sensitive downstream detail'));
      await expect(output.done).rejects.toThrow();
      expect(abort).toHaveBeenCalledTimes(1);
      expect(output.writer.write('late')).toBe(false);
    },
  );
});
