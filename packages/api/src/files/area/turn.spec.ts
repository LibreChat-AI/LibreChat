import { ImageEditErrorCode } from 'librechat-data-provider';
import type { Request, Response } from 'express';
import type { AreaSourceFile } from './turn';
import { createImageAreaGate, getImageArea, rejectImageArea, restoreImageArea } from './turn';

const files: Array<AreaSourceFile & { user: string }> = [
  { file_id: 'mine', user: 'ana', type: 'image/png', width: 64, height: 64, bytes: 100 },
  { file_id: 'theirs', user: 'bo', type: 'image/png', width: 64, height: 64, bytes: 100 },
  { file_id: 'drawing', user: 'ana', type: 'image/svg+xml', width: 64, height: 64, bytes: 100 },
  { file_id: 'huge', user: 'ana', type: 'image/png', width: 9000, height: 9000, bytes: 100 },
  { file_id: 'long', user: 'ana', type: 'image/png', width: 40000, height: 600, bytes: 100 },
  { file_id: 'other-org', user: 'ana', tenantId: 'b', type: 'image/png', width: 64, height: 64 },
  {
    file_id: 'expired',
    user: 'ana',
    type: 'image/png',
    width: 64,
    height: 64,
    expiredAt: new Date(0),
  },
  { file_id: 'remote', user: 'ana', type: 'image/png', width: 64, height: 64, source: 'openai' },
];

const getFiles = async ({ user, file_id }: { user: string; file_id: string }) =>
  files.filter((file) => file.user === user && file.file_id === file_id);

const rect = { type: 'rect', x: 0, y: 0, width: 0.5, height: 0.5 };
const edit = (file_id: string) => ({ file_id, shapes: [rect] });

async function admit(body: object, stored?: object) {
  const req = { user: { id: 'ana' }, body } as unknown as Request;
  const sent: { status?: number; body?: { code?: string } } = {};
  const res = {
    status(status: number) {
      sent.status = status;
      return this;
    },
    json(value: { code?: string }) {
      sent.body = value;
    },
  } as unknown as Response;
  let admitted = false;
  const gate = createImageAreaGate({
    getFiles,
    getMessages: async () => [{ imageEdit: stored, parentMessageId: 'm1' }],
  });
  await gate(req, res, () => {
    admitted = true;
  });
  return { admitted, sent, area: getImageArea(req) };
}

describe('image area admission', () => {
  it('admits an area of the person’s own image', async () => {
    const { admitted, area } = await admit({ imageEdit: edit('mine') });
    expect(admitted).toBe(true);
    expect(area).toEqual({ ok: true, edit: edit('mine') });
  });

  it('leaves a message without an area alone', async () => {
    const { admitted, area } = await admit({ text: 'hello' });
    expect(admitted).toBe(true);
    expect(area).toBeUndefined();
  });

  it.each([
    ['another person’s image', 'theirs', ImageEditErrorCode.sourceNotFound],
    ['an image of another organization', 'other-org', ImageEditErrorCode.sourceNotFound],
    ['a deleted image', 'gone', ImageEditErrorCode.sourceNotFound],
    ['an SVG', 'drawing', ImageEditErrorCode.unsupportedImage],
    ['an expired image', 'expired', ImageEditErrorCode.sourceNotFound],
    ['an image the tools cannot read', 'remote', ImageEditErrorCode.unsupportedImage],
    ['an image over the pixel limit', 'huge', ImageEditErrorCode.imageTooLarge],
    ['an image too long to draw a mask for', 'long', ImageEditErrorCode.imageTooLarge],
  ])('refuses %s before the model runs', async (_name, file_id, code) => {
    const { admitted, sent } = await admit({ imageEdit: edit(file_id) });
    expect(admitted).toBe(false);
    expect(sent).toEqual({ status: 400, body: expect.objectContaining({ code }) });
  });

  it.each([
    ['no shapes', []],
    ['a rectangle outside the image', [{ ...rect, x: 0.8 }]],
    ['a huge brush', [{ type: 'brush', size: 1e308, points: [[0.5, 0.5]] }]],
    ['a point outside the image', [{ type: 'brush', size: 0.1, points: [[2, 0.5]] }]],
    [
      'too many points',
      Array.from({ length: 6 }, () => ({
        type: 'brush',
        size: 0.1,
        points: Array.from({ length: 1000 }, () => [0.5, 0.5]),
      })),
    ],
  ])('refuses %s', async (_name, shapes) => {
    const { sent } = await admit({ imageEdit: { file_id: 'mine', shapes } });
    expect(sent.body?.code).toBe(ImageEditErrorCode.invalid);
  });

  it('uses the stored area of a regenerated message, not the request’s', async () => {
    const body = { overrideParentMessageId: 'm1', conversationId: 'c1', imageEdit: edit('theirs') };
    const { area } = await admit(body, edit('mine'));
    expect(area).toEqual({ ok: true, edit: edit('mine') });
  });

  it('gives a regenerated message without an area none', async () => {
    const body = { overrideParentMessageId: 'm1', conversationId: 'c1' };
    const { admitted, area } = await admit(body);
    expect(admitted).toBe(true);
    expect(area).toBeUndefined();
  });

  it('refuses a new area on a replayed message that has none', async () => {
    const body = { overrideParentMessageId: 'm1', conversationId: 'c1', imageEdit: edit('mine') };
    const { admitted, sent } = await admit(body);
    expect(admitted).toBe(false);
    expect(sent.body?.code).toBe(ImageEditErrorCode.invalid);
  });

  it('uses the stored area of an edited reply, found through the message it answers', async () => {
    const body = { editedContent: {}, conversationId: 'c1', responseMessageId: 'r1' };
    const { area } = await admit(body, edit('mine'));
    expect(area).toEqual({ ok: true, edit: edit('mine') });
  });

  it('keeps a failed check on resume, so the edit is not run without its area', async () => {
    const req = { user: { id: 'ana' }, body: {} } as unknown as Request;
    await restoreImageArea(req, edit('gone'), getFiles);
    expect(getImageArea(req)).toEqual({ ok: false, code: ImageEditErrorCode.sourceNotFound });
  });
});

describe('image area on a running response', () => {
  const send = (body: object) => {
    const req = { body } as unknown as Request;
    const sent: { code?: string; passed: boolean } = { passed: false };
    const res = {
      status() {
        return this;
      },
      json(value: { code: string }) {
        sent.code = value.code;
        return this;
      },
    } as unknown as Response;
    rejectImageArea(req, res, () => {
      sent.passed = true;
    });
    return sent;
  };

  it('refuses a steer or queued turn with an area instead of dropping it', () => {
    expect(send({ text: 'edit', imageEdit: edit('mine') })).toEqual({
      code: ImageEditErrorCode.notQueueable,
      passed: false,
    });
  });

  it('leaves one without an area alone', () => {
    expect(send({ text: 'hello' }).passed).toBe(true);
  });
});
