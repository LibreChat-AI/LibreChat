import sharp from 'sharp';
import { ImageEditErrorCode } from 'librechat-data-provider';
import type { Request } from 'express';
import type { ImageAreaConfig } from './capability';
import { imageAreaToolContext, planAreaEdit, prepareAreaInputs } from './tool';
import { supportsImageArea } from './capability';
import { readImageStream } from './stream';
import { restoreImageArea } from './turn';

const edit = {
  file_id: 'source',
  shapes: [{ type: 'rect' as const, x: 0, y: 0, width: 0.5, height: 1 }],
};

/** A request whose turn went through the server's check. */
async function turn(config?: ImageAreaConfig, found = true) {
  const agent = Promise.resolve({ tools: ['image_gen_oai', 'gemini_image_gen'] });
  const body = { endpointOption: { agent } };
  const req = { user: { id: 'ana' }, body, config } as unknown as Request;
  await restoreImageArea(req, edit, async () =>
    found ? [{ file_id: 'source', type: 'image/jpeg', width: 40, height: 20 }] : [],
  );
  return req as Request & { config?: ImageAreaConfig };
}

const photo = () =>
  sharp({ create: { width: 40, height: 20, channels: 3, background: '#000' } })
    .jpeg()
    .toBuffer();

describe('area edit tool calls', () => {
  it('puts the source first and applies the area only to calls that name it', async () => {
    const req = await turn();

    expect(planAreaEdit(req, 'image_edit_oai', ['logo', 'source'])).toMatchObject({
      mode: 'mask',
      ids: ['source', 'logo'],
    });
    expect(planAreaEdit(req, 'image_edit_oai', ['another'])).toBeUndefined();
    expect(planAreaEdit(req, 'gemini_image_gen', undefined)).toBeUndefined();
  });

  it('refuses the edit when the area no longer passes the check', async () => {
    const req = await turn(undefined, false);

    expect(() => planAreaEdit(req, 'image_edit_oai', ['source'])).toThrow(
      ImageEditErrorCode.sourceNotFound,
    );
  });

  it('tells the model the image, never the area', async () => {
    const context = imageAreaToolContext(await turn(), ['image_gen_oai']);

    expect(context).toContain('source');
    expect(context).toContain('image_edit_oai');
    expect(context).not.toContain('0.5');
    expect(imageAreaToolContext(await turn(), ['flux'])).toBe('');
  });

  it('sends a mask tool the source and a mask in the same format and size', async () => {
    const call = planAreaEdit(await turn(), 'image_edit_oai', ['source']);
    const inputs = await prepareAreaInputs(await photo(), call!);

    const [source] = await Promise.all(inputs.images.map(({ buffer }) => sharp(buffer).metadata()));
    const mask = await sharp(inputs.mask!.buffer).metadata();
    expect([source.format, source.width, source.height]).toEqual(['png', 40, 20]);
    expect([mask.format, mask.width, mask.height, mask.hasAlpha]).toEqual(['png', 40, 20, true]);
    expect(inputs.note).toBeUndefined();
  });

  it('sends a marked copy when the tool or the setting takes no mask', async () => {
    const call = planAreaEdit(await turn({ imageEdit: { area: 'marked' } }), 'image_edit_oai', [
      'source',
    ]);
    const inputs = await prepareAreaInputs(await photo(), call!);

    expect(inputs.mask).toBeUndefined();
    expect(inputs.note).toContain('red');
    const { data, info } = await sharp(inputs.images[1].buffer)
      .raw()
      .toBuffer({ resolveWithObject: true });
    const redAt = (x: number) => data[(10 * info.width + x) * info.channels];
    expect(redAt(5)).toBeGreaterThan(90);
    expect(redAt(35)).toBeLessThan(30);
  });

  it('reports a damaged file as unsupported', async () => {
    const call = planAreaEdit(await turn(), 'image_edit_oai', ['source']);
    const whole = await photo();

    for (const bytes of [Buffer.from('not an image'), whole.subarray(0, whole.length / 2)]) {
      await expect(prepareAreaInputs(bytes, call!)).rejects.toThrow(
        ImageEditErrorCode.unsupportedImage,
      );
    }
  });

  it.each(['cmyk', 'b-w'])('tints the area of a %s picture red', async (space) => {
    const source = await sharp({
      create: { width: 40, height: 20, channels: 3, background: '#808080' },
    })
      .toColourspace(space)
      .jpeg()
      .toBuffer();
    const call = planAreaEdit(await turn({ imageEdit: { area: 'marked' } }), 'image_edit_oai', [
      'source',
    ]);
    const { images } = await prepareAreaInputs(source, call!);

    const pixel = await sharp(images[1].buffer).toColourspace('srgb').raw().toBuffer();
    expect(pixel[0]).toBeGreaterThan(pixel[1] + 80);
    expect(pixel[0]).toBeGreaterThan(pixel[2] + 80);
  });

  it('stops reading a file once it passes the limit', async () => {
    let read = 0;
    const endless = (async function* () {
      for (;;) {
        read += 1;
        yield Buffer.alloc(1024);
      }
    })();

    await expect(readImageStream(endless, 4096)).rejects.toThrow('too large');
    expect(read).toBe(5);
  });

  it.each<[string, string[], ImageAreaConfig | undefined, boolean]>([
    ['an OpenAI image agent', ['image_gen_oai'], undefined, true],
    ['a Gemini image agent', ['gemini_image_gen'], {}, true],
    ['an agent without an editing tool', ['flux', 'stable-diffusion'], undefined, false],
    ['the setting off', ['image_gen_oai'], { imageEdit: { area: 'off' } }, false],
    [
      'a tool the admin filtered',
      ['gemini_image_gen'],
      { filteredTools: ['gemini_image_gen'] },
      false,
    ],
  ])('answers for %s', (_name, tools, config, expected) => {
    expect(supportsImageArea(tools, config)).toBe(expected);
  });
});
