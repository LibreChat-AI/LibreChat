/** MPEG-1 layer 3, 128 kbps, 44.1 kHz frames: 417 bytes and 1152 samples each */
export const mp3 = (frames: number): Buffer =>
  Buffer.concat(
    Array.from({ length: frames }, () =>
      Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x00]), Buffer.alloc(413)]),
    ),
  );

/** 8-bit mono PCM at 8000 Hz: 8000 bytes a second */
export const wav = (seconds: number): Buffer => {
  const data = Buffer.alloc(seconds * 8000);
  const fmt = Buffer.alloc(16);
  fmt.writeUInt16LE(1, 0);
  fmt.writeUInt16LE(1, 2);
  fmt.writeUInt32LE(8000, 4);
  fmt.writeUInt32LE(8000, 8);
  fmt.writeUInt16LE(1, 12);
  fmt.writeUInt16LE(8, 14);
  const chunk = (id: string, body: Buffer): Buffer => {
    const head = Buffer.alloc(8);
    head.write(id, 0, 'latin1');
    head.writeUInt32LE(body.length, 4);
    return Buffer.concat([head, body]);
  };
  const body = Buffer.concat([Buffer.from('WAVE'), chunk('fmt ', fmt), chunk('data', data)]);
  const riff = Buffer.alloc(8);
  riff.write('RIFF', 0, 'latin1');
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
};

export const opus = (seconds: number): Buffer => {
  const page = (granule: number, payload: Buffer): Buffer => {
    const head = Buffer.alloc(27);
    head.write('OggS', 0, 'latin1');
    head.writeUInt32LE(granule % 2 ** 32, 6);
    head.writeUInt32LE(Math.floor(granule / 2 ** 32), 10);
    return Buffer.concat([head, payload]);
  };
  const tags = Buffer.alloc(19);
  tags.write('OpusHead', 0, 'latin1');
  tags[8] = 1;
  tags.writeUInt16LE(312, 10);
  return Buffer.concat([page(0, tags), page(seconds * 48000 + 312, Buffer.alloc(20))]);
};

const ebml = (id: number[], body: Buffer): Buffer =>
  Buffer.concat([Buffer.from(id), Buffer.from([0x80 | body.length]), body]);

/** `declared` seconds in Info.Duration, or none (as MediaRecorder writes) with clusters to the given ms */
export const webm = (declared: number | null, lastMs = 0): Buffer => {
  const header = ebml([0x1a, 0x45, 0xdf, 0xa3], ebml([0x42, 0x82], Buffer.from('webm')));
  const scale = Buffer.alloc(3);
  scale.writeUIntBE(1_000_000, 0, 3);
  const duration = Buffer.alloc(8);
  duration.writeDoubleBE((declared ?? 0) * 1000);
  const info = ebml(
    [0x15, 0x49, 0xa9, 0x66],
    Buffer.concat([
      ebml([0x2a, 0xd7, 0xb1], scale),
      ...(declared != null ? [ebml([0x44, 0x89], duration)] : []),
    ]),
  );
  const tick = Buffer.alloc(4);
  tick.writeUInt32BE(lastMs - (lastMs % 1000));
  const block = Buffer.alloc(8);
  block[0] = 0x81;
  block.writeInt16BE(lastMs % 1000, 1);
  const cluster = ebml(
    [0x1f, 0x43, 0xb6, 0x75],
    Buffer.concat([ebml([0xe7], tick), ebml([0xa3], block)]),
  );
  /** Segment of unknown size, as a live recording leaves it */
  const segment = Buffer.concat([
    Buffer.from([0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]),
    info,
    ...(declared == null ? [cluster] : []),
  ]);
  return Buffer.concat([header, segment]);
};

export const m4a = (seconds: number): Buffer => {
  const box = (name: string, body: Buffer): Buffer => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(8 + body.length, 0);
    head.write(name, 4, 'latin1');
    return Buffer.concat([head, body]);
  };
  const mvhd = Buffer.alloc(100);
  mvhd.writeUInt32BE(1000, 12);
  mvhd.writeUInt32BE(seconds * 1000, 16);
  return Buffer.concat([
    box('ftyp', Buffer.concat([Buffer.from('M4A '), Buffer.alloc(8)])),
    box('moov', box('mvhd', mvhd)),
  ]);
};
