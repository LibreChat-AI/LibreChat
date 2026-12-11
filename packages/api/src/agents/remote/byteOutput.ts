import { Writable } from 'node:stream';
import { finished } from 'node:stream/promises';

export interface AgentByteOutput {
  done: Promise<void>;
  readonly committed: boolean;
  begin: () => void;
  abort: () => void;
  dispose: () => void;
  writer: {
    readonly destroyed: boolean;
    readonly writableEnded: boolean;
    write(bytes: string | Buffer): boolean;
  };
  end: () => void;
}

/** Synchronous protocol renderers may fill one bounded queue; the destination handles one write at a time. */
export function createAgentByteOutput(
  sink: Writable,
  limits: { maxBufferedBytes: number; writeStallMs: number },
  onAbort: () => void,
  onCommit?: () => void,
): AgentByteOutput {
  let committed = false;
  function commit() {
    if (!committed) onCommit?.();
    committed = true;
  }
  let stall: NodeJS.Timeout | undefined;
  function armStall() {
    clearTimeout(stall);
    stall = setTimeout(() => fail(), limits.writeStallMs);
    stall.unref();
  }
  const writer = new Writable({
    highWaterMark: limits.maxBufferedBytes,
    write(chunk: Buffer, _encoding, callback) {
      armStall();
      let written = false;
      let drained = false;
      function next() {
        if (!written || !drained) return;
        clearTimeout(stall);
        callback();
      }
      // Writable callbacks acknowledge bytes; 'drain' reopens a saturated destination.
      drained = sink.write(chunk, (error) => {
        if (error) {
          fail();
          return;
        }
        written = true;
        next();
      });
      if (!drained)
        sink.once('drain', () => {
          drained = true;
          next();
        });
    },
    final(callback) {
      commit();
      armStall();
      sink.end(callback);
    },
  });

  function dispose() {
    if (writer.destroyed) return;
    writer.destroy(new Error('Agent output interrupted'));
    if (committed) sink.destroy();
  }
  function fail() {
    if (writer.destroyed) return;
    dispose();
    onAbort();
  }
  const sinkFailed = () => {
    if (!sink.writableFinished) fail();
  };
  sink.on('close', sinkFailed);
  sink.on('error', sinkFailed);
  const done = finished(writer, { cleanup: true }).finally(() => {
    clearTimeout(stall);
    sink.off('close', sinkFailed);
    sink.off('error', sinkFailed);
  });
  // A sink can fail while provider cleanup is still running.
  void done.catch(() => undefined);
  return {
    done,
    get committed() {
      return committed;
    },
    begin: commit,
    abort: fail,
    dispose,
    writer: {
      get destroyed() {
        return writer.destroyed;
      },
      get writableEnded() {
        return writer.writableEnded;
      },
      write(bytes: string | Buffer) {
        if (writer.destroyed || writer.writableEnded) return false;
        if (writer.writableLength + Buffer.byteLength(bytes) > limits.maxBufferedBytes) {
          fail();
          return false;
        }
        commit();
        return writer.write(bytes);
      },
    },
    end() {
      if (!writer.writableEnded && !writer.destroyed) writer.end();
    },
  };
}
