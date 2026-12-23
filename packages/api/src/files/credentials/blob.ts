const contents = new WeakMap<Blob, Uint8Array>();

const copy = (bytes: Uint8Array): ArrayBuffer => new Uint8Array(bytes).buffer;

/**
 * A `Blob` whose bytes can be read synchronously. The C2PA module is built for browsers and reads
 * its input through `FileReaderSync`, which Node does not have.
 */
export class SyncBlob extends Blob {
  constructor(bytes: Uint8Array, type = '') {
    super([], { type });
    contents.set(this, bytes);
  }

  private get content(): Uint8Array {
    return contents.get(this) ?? new Uint8Array();
  }

  override get size(): number {
    return this.content.byteLength;
  }

  override slice(start = 0, end = this.size, type = ''): SyncBlob {
    return new SyncBlob(this.content.subarray(start, end), type);
  }

  override async arrayBuffer(): Promise<ArrayBuffer> {
    return copy(this.content);
  }
}

/** The part of the browser's `FileReaderSync` the C2PA module calls. */
export class FileReaderSync {
  readAsArrayBuffer(blob: Blob): ArrayBuffer {
    const bytes = contents.get(blob);
    if (!bytes) {
      throw new TypeError('Only a SyncBlob can be read');
    }
    return copy(bytes);
  }
}
