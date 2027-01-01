import sharp from 'sharp';
import { crc32 } from 'node:zlib';
import type { Sharp } from 'sharp';
import { stripMetadata } from './metadata';
import { preparePicture } from './view';

const SECRET = 'Secret Camera';
const exif = {
  IFD0: { Model: SECRET, Copyright: SECRET },
  IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '52/1 31/1 0/1' },
};
const LONGEST = 2000;

/** A picture with edges, colors and noise, so that a changed pixel would show. */
function scene(width = 120, height = 80): Sharp {
  const pixels = Buffer.alloc(width * height * 3);
  for (let index = 0; index < pixels.length; index++) {
    pixels[index] = (index * 7 + (index % 251) * (index % 13)) % 256;
  }
  return sharp(pixels, { raw: { width, height, channels: 3 } });
}

const segment = (marker: number, data: Buffer | string): Buffer => {
  const body = Buffer.isBuffer(data) ? data : Buffer.from(data, 'latin1');
  const head = Buffer.from([0xff, marker, 0, 0]);
  head.writeUInt16BE(body.length + 2, 2);
  return Buffer.concat([head, body]);
};

const chunk = (type: string, data: Buffer | string = ''): Buffer => {
  const body = Buffer.concat([
    Buffer.from(type, 'latin1'),
    Buffer.isBuffer(data) ? data : Buffer.from(data, 'latin1'),
  ]);
  const [length, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
  length.writeUInt32BE(body.length - 4);
  sum.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, sum]);
};

const at = (input: Buffer, position: number, ...added: Buffer[]): Buffer =>
  Buffer.concat([input.subarray(0, position), ...added, input.subarray(position)]);

/** Everything a phone or an editor puts into a JPEG, also behind its end. */
async function dirtyJpeg(picture: Sharp): Promise<Buffer> {
  const plain = await picture.keepIccProfile().withExif(exif).toBuffer();
  const second = await scene(20, 20).jpeg().withExif(exif).toBuffer();
  return Buffer.concat([
    at(
      plain,
      2,
      segment(0xe0, `JFXX\0\x10${SECRET}`),
      segment(0xe1, `http://ns.adobe.com/xap/1.0/\0<x>${SECRET}</x>`),
      segment(0xe2, `MPF\0${SECRET}`),
      segment(0xed, `Photoshop 3.0\0${SECRET}`),
      segment(0xef, SECRET),
      segment(0xfe, SECRET),
    ),
    second,
    Buffer.from(`video ${SECRET}`),
  ]);
}

/** After the header chunk, where every other chunk may stand. */
const AFTER_IHDR = 33;

async function dirtyPng(picture: Sharp): Promise<Buffer> {
  const plain = await picture.withExif(exif).toBuffer();
  return Buffer.concat([
    at(
      plain,
      AFTER_IHDR,
      chunk('tEXt', `Comment\0${SECRET}`),
      chunk('iTXt', `XML:com.adobe.xmp\0\0\0\0\0${SECRET}`),
      chunk('tIME', Buffer.alloc(7, 1)),
      chunk('prVt', SECRET),
      chunk('gAMA', Buffer.from([0, 0, 0xb1, 0x8f])),
    ),
    Buffer.from(`behind ${SECRET}`),
  ]);
}

const pixels = (input: Buffer) => sharp(input).raw().toBuffer({ resolveWithObject: true });

const FILES: Array<[string, 'png' | 'jpeg', () => Promise<Buffer>]> = [
  ['a JPEG', 'jpeg', () => dirtyJpeg(scene().jpeg())],
  ['a progressive JPEG', 'jpeg', () => dirtyJpeg(scene().jpeg({ progressive: true }))],
  ['a CMYK JPEG', 'jpeg', () => dirtyJpeg(scene().toColourspace('cmyk').jpeg())],
  ['a PNG', 'png', () => dirtyPng(scene().png())],
  ['a palette PNG', 'png', () => dirtyPng(scene().png({ palette: true, colours: 16 }))],
];

describe('stripMetadata', () => {
  it.each(FILES)(
    'leaves nothing but the picture of %s, pixel by pixel',
    async (_label, format, make) => {
      const input = await make();
      expect(input.includes(SECRET)).toBe(true);
      const copy = stripMetadata(input, format)!;

      expect(copy.includes(SECRET)).toBe(false);
      const facts = await sharp(copy).metadata();
      expect([facts.exif, facts.xmp, facts.iptc, facts.comments]).toEqual([
        undefined,
        undefined,
        undefined,
        undefined,
      ]);
      const [before, after] = await Promise.all([pixels(input), pixels(copy)]);
      expect(after.info).toEqual(before.info);
      expect(after.data.equals(before.data)).toBe(true);
      /* Nothing is left to remove, so the same picture always gives the same bytes. */
      expect(stripMetadata(copy, format)!.equals(copy)).toBe(true);
    },
  );

  it('keeps the color profile, which decides how the picture looks', async () => {
    const input = await scene().withIccProfile('p3').jpeg().toBuffer();
    const { icc } = await sharp(input).metadata();
    expect(icc).toBeDefined();
    const copy = stripMetadata(input, 'jpeg')!;
    expect((await sharp(copy).metadata()).icc).toEqual(icc);
  });

  it('keeps restart markers and stops at the end of the first picture', async () => {
    const start = Buffer.from([0xff, 0xd8]);
    const scan = Buffer.concat([
      segment(0xda, 'scan'),
      Buffer.from([1, 0xff, 0x00, 2, 0xff, 0xd0, 3, 0xff, 0xd7, 4]),
    ]);
    const table = segment(0xc4, 'table between scans');
    const end = Buffer.from([0xff, 0xd9]);
    const kept = [start, segment(0xdb, 'q'), scan, table, scan, end];
    const input = Buffer.concat([
      ...kept.slice(0, 3),
      Buffer.from([0xff]),
      segment(0xfe, SECRET),
      ...kept.slice(3),
      start,
      segment(0xe1, SECRET),
      end,
    ]);
    const copy = stripMetadata(input, 'jpeg')!;
    expect(copy.includes(SECRET)).toBe(false);
    expect(copy.equals(Buffer.concat(kept))).toBe(true);
  });

  it('drops the small picture inside the first header of a JPEG', () => {
    const header = Buffer.from('JFIF\0\x01\x02\x01\0\x48\0\x48\x02\x01', 'latin1');
    const input = Buffer.concat([
      Buffer.from([0xff, 0xd8]),
      segment(0xe0, Buffer.concat([header, Buffer.from('abcdef')])),
      Buffer.from([0xff, 0xd9]),
    ]);
    const copy = stripMetadata(input, 'jpeg')!;
    expect(copy.includes('abcdef')).toBe(false);
    expect(copy).toHaveLength(input.length - 6);
    expect(copy.subarray(4, 6)).toEqual(Buffer.from([0, 16]));
  });

  it('turns an animated PNG into its still picture', async () => {
    const plain = await scene().png().toBuffer();
    const input = Buffer.concat([
      at(
        plain,
        AFTER_IHDR,
        chunk('acTL', Buffer.alloc(8, 1)),
        chunk('fcTL', Buffer.alloc(26)),
      ).subarray(0, -12),
      chunk('fdAT', Buffer.alloc(40, 1)),
      chunk('IEND'),
    ]);
    expect(stripMetadata(input, 'png')!.equals(plain)).toBe(true);
  });

  it('gives up on every file that is cut off, and never throws', async () => {
    for (const [, format, make] of FILES) {
      const copy = stripMetadata(await make(), format)!;
      for (let length = 0; length < copy.length; length += length < 700 ? 1 : 97) {
        expect(stripMetadata(copy.subarray(0, length), format)).toBeNull();
      }
    }
  });

  it('gives up on lengths and markers that cannot be true', () => {
    const signature = Buffer.from('89504e470d0a1a0a', 'hex');
    const jpeg = (...bytes: number[]) => Buffer.from([0xff, 0xd8, ...bytes, 0xff, 0xd9]);
    expect(stripMetadata(Buffer.concat([signature, Buffer.alloc(40, 0xff)]), 'png')).toBeNull();
    expect(stripMetadata(Buffer.concat([signature, Buffer.alloc(1000)]), 'png')).toBeNull();
    expect(stripMetadata(jpeg(0xff, 0xe1, 0, 0), 'jpeg')).toBeNull();
    expect(stripMetadata(jpeg(0xff, 0xe1, 0, 1), 'jpeg')).toBeNull();
    expect(stripMetadata(jpeg(0xff, 0xe1, 0xff, 0xff), 'jpeg')).toBeNull();
    expect(stripMetadata(jpeg(0xff, 0xd0), 'jpeg')).toBeNull();
    expect(stripMetadata(jpeg(0xff, 0x01, 0, 2), 'jpeg')).toBeNull();
    expect(stripMetadata(jpeg(0x00), 'jpeg')).toBeNull();
    expect(stripMetadata(Buffer.alloc(100_000, 0xff), 'jpeg')).toBeNull();
    expect(
      stripMetadata(Buffer.concat([jpeg().subarray(0, 2), Buffer.alloc(100_000, 0xff)]), 'jpeg'),
    ).toBeNull();
  });

  it('leaves a file made of very many tiny parts to the encoder', async () => {
    const tiny = (part: Buffer, count = 500_000) => Buffer.alloc(part.length * count, part);
    const jpeg = await scene().jpeg({ progressive: true }).toBuffer();
    const secondScan = jpeg.indexOf(
      Buffer.from([0xff, 0xda]),
      jpeg.indexOf(Buffer.from([0xff, 0xda])) + 2,
    );
    expect(secondScan).toBeGreaterThan(0);
    for (const part of [segment(0xfe, ''), segment(0xdb, '')]) {
      expect(stripMetadata(at(jpeg, secondScan, tiny(part)), 'jpeg')).toBeNull();
    }
    const png = await scene().png().toBuffer();
    for (const part of [chunk('tEXt'), chunk('IDAT')]) {
      expect(stripMetadata(at(png, AFTER_IHDR, tiny(part)), 'png')).toBeNull();
    }
    /* As many as a large picture can have in earnest. */
    const many = at(jpeg, secondScan, tiny(segment(0xfe, ''), 5_000));
    expect(stripMetadata(many, 'jpeg')!.equals(stripMetadata(jpeg, 'jpeg')!)).toBe(true);
  });

  it('reads random bytes without an error', () => {
    let seed = 7;
    const random = () => (seed = (seed * 48_271) % 2_147_483_647) % 256;
    for (let round = 0; round < 300; round++) {
      const bytes = Buffer.from(
        Array.from({ length: 200 }, () => (random() < 90 ? 0xff : random())),
      );
      bytes[0] = 0xff;
      bytes[1] = 0xd8;
      expect(() => [stripMetadata(bytes, 'jpeg'), stripMetadata(bytes, 'png')]).not.toThrow();
    }
  });
});

describe('the copy of a viewed picture', () => {
  const prepare = async (input: Buffer) => {
    const result = await preparePicture(input, { longest: LONGEST });
    if (!result.ok) {
      throw new Error(result.error.code);
    }
    return result.value;
  };

  it.each([
    ...FILES.map(([label, , make]) => [label, make] as const),
    ['a large JPEG', () => dirtyJpeg(scene(2400, 100).jpeg())] as const,
    ['a large PNG', () => dirtyPng(scene(2400, 100).png())] as const,
    ['a WebP', () => scene().webp().withExif(exif).toBuffer()] as const,
  ])('of %s carries no metadata', async (_label, make) => {
    const { buffer } = await prepare(await make());
    expect(buffer.includes(SECRET)).toBe(false);
    const { exif: left, xmp, iptc } = await sharp(buffer).metadata();
    expect([left, xmp, iptc]).toEqual([undefined, undefined, undefined]);
  });

  it.each(['jpeg', 'png'] as const)(
    'of a %s that is turned by its metadata is upright',
    async (format) => {
      const input = await scene(120, 80)
        .toFormat(format)
        .withMetadata({ orientation: 6 })
        .toBuffer();
      const copy = await prepare(input);
      expect(copy).toMatchObject({ width: 80, height: 120, mimeType: `image/${format}` });
      const facts = await sharp(copy.buffer).metadata();
      expect([facts.width, facts.height, facts.orientation]).toEqual([80, 120, undefined]);
      const expected = await pixels(await sharp(input).rotate().png().toBuffer());
      const { data } = await pixels(copy.buffer);
      const difference = data.reduce(
        (sum, value, index) => sum + Math.abs(value - expected.data[index]),
        0,
      );
      expect(difference / data.length).toBeLessThan(format === 'png' ? 0.001 : 12);
    },
  );

  it('is not encoded anew only because its metadata is large', async () => {
    const plain = await scene().jpeg().toBuffer();
    const comments = Array.from({ length: 20 }, () => segment(0xfe, Buffer.alloc(60_000, 65)));
    const { buffer, source } = await prepare(at(plain, 2, ...comments));
    expect(source.bytes).toBeGreaterThan(1024 * 1024);
    expect(buffer.equals(stripMetadata(plain, 'jpeg')!)).toBe(true);
  });

  it('of a file with an odd structure is encoded anew', async () => {
    /* Decoders skip this marker, but it has no place in an ordinary file. */
    const odd = at(await dirtyJpeg(scene().jpeg()), 2, Buffer.from([0xff, 0x01]));
    expect(stripMetadata(odd, 'jpeg')).toBeNull();
    const { buffer, mimeType } = await prepare(odd);
    expect(mimeType).toBe('image/jpeg');
    expect(buffer.includes(SECRET)).toBe(false);
  });
});
