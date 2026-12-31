import {
  ContentTypes,
  imageEditSchema,
  ImageEditErrorCode,
  MAX_IMAGE_EDIT_POINTS,
  MAX_IMAGE_EDIT_SHAPES,
} from 'librechat-data-provider';
import type { TAttachment, TImageEditShape, TMessage, TSubmission } from 'librechat-data-provider';
import type { Point } from '../area';
import {
  boxOf,
  fitShapes,
  readAreaTurn,
  liveAreaSentId,
  nextAreaAttempt,
  rectBetween,
  resizeRect,
  areaNextStep,
  CENTERED_RECT,
} from '../area';

const accepted = (shapes: TImageEditShape[]) =>
  imageEditSchema.safeParse({ file_id: 'source', shapes }).success;

/** A wavy line across the picture, so thinning has something to lose. */
const stroke = (count: number, y = 0.5, size = 0.08): TImageEditShape => ({
  type: 'brush',
  size,
  points: Array.from({ length: count }, (_, i): Point => [i / count, y + Math.sin(i / 7) * 0.05]),
});

describe('fitShapes', () => {
  it('thins a stroke that is too long and keeps both its ends', () => {
    const long = stroke(3000);
    const [fitted] = fitShapes([long]);

    expect(accepted([long])).toBe(false);
    expect(accepted([fitted])).toBe(true);
    if (long.type !== 'brush' || fitted.type !== 'brush') throw new Error('not a stroke');
    expect(fitted.points[0]).toEqual(long.points[0]);
    expect(fitted.points[fitted.points.length - 1]).toEqual(long.points[long.points.length - 1]);
  });

  it('thins the whole drawing once all strokes together pass the limit', () => {
    const fitted = fitShapes(Array.from({ length: 12 }, (_, i) => stroke(900, 0.1 + i * 0.05)));

    expect(accepted(fitted)).toBe(true);
    expect(fitted).toHaveLength(12);
    const total = fitted.reduce((sum, s) => sum + (s.type === 'brush' ? s.points.length : 0), 0);
    expect(total).toBeLessThanOrEqual(MAX_IMAGE_EDIT_POINTS);
  });

  it('merges shapes past the shape limit instead of dropping what was selected', () => {
    const rects = Array.from({ length: 130 }, (_, i): TImageEditShape => {
      const x = (i % 13) * 0.07;
      const y = Math.floor(i / 13) * 0.09;
      return { type: 'rect', x, y, width: 0.02, height: 0.02 };
    });
    const fitted = fitShapes(rects);
    const covered = ({ x, y }: { x: number; y: number }) =>
      fitted.some(
        (s) =>
          s.type === 'rect' &&
          x >= s.x - 0.001 &&
          y >= s.y - 0.001 &&
          x <= s.x + s.width + 0.001 &&
          y <= s.y + s.height + 0.001,
      );

    expect(fitted).toHaveLength(MAX_IMAGE_EDIT_SHAPES);
    expect(accepted(fitted)).toBe(true);
    expect(rects.every((s) => s.type === 'rect' && covered(s))).toBe(true);
  });
});

describe('rectangles', () => {
  it('ignores a click that drew no area', () => {
    expect(rectBetween([0.5, 0.5], [0.501, 0.9])).toBeNull();
  });

  it('stays inside the picture and keeps a side when dragged past its opposite', () => {
    const squeezed = resizeRect(CENTERED_RECT, { right: true, bottom: true }, -2, 2);

    expect(accepted([squeezed])).toBe(true);
    expect(squeezed.width).toBeGreaterThan(0);
  });
  it('includes the brush radius when computing bounds and enclosing merged shapes', () => {
    const dot: TImageEditShape = { type: 'brush', size: 0.2, points: [[0.5, 0.5]] };
    const box = boxOf(dot);
    expect(box.x).toBeCloseTo(0.4, 4);
    expect(box.y).toBeCloseTo(0.4, 4);
    expect(box.width).toBeCloseTo(0.2, 4);
    expect(box.height).toBeCloseTo(0.2, 4);

    const many: TImageEditShape[] = [
      dot,
      { type: 'rect', x: 0.52, y: 0.52, width: 0.04, height: 0.04 },
      ...Array.from({ length: MAX_IMAGE_EDIT_SHAPES - 1 }, (_, i) => ({
        type: 'rect' as const,
        x: 0.02 + (i % 5) * 0.18,
        y: 0.02 + Math.floor(i / 5) * 0.18,
        width: 0.02,
        height: 0.02,
      })),
    ];
    const merged = fitShapes(many);
    expect(merged.length).toBe(MAX_IMAGE_EDIT_SHAPES);
    const covering = merged.find(
      (s) =>
        s.type === 'rect' &&
        s.x <= 0.4001 &&
        s.y <= 0.4001 &&
        s.x + s.width >= 0.5999 &&
        s.y + s.height >= 0.5999,
    );
    expect(covering).toBeDefined();
  });

  it.each<[string, { width: number; height: number }, number, number]>([
    ['wide 2000x200', { width: 2000, height: 200 }, 0.02, 0.2],
    ['tall 200x2000', { width: 200, height: 2000 }, 0.2, 0.02],
  ])(
    'uses the shorter side for brush bounds and fitting on %s images past 100 shapes',
    (_label, dims, expectedWidth, expectedHeight) => {
      const dot: TImageEditShape = { type: 'brush', size: 0.2, points: [[0.5, 0.5]] };
      const box = boxOf(dot, dims);
      expect(box.width).toBeCloseTo(expectedWidth, 4);
      expect(box.height).toBeCloseTo(expectedHeight, 4);

      const neighbor: TImageEditShape =
        dims.width > dims.height
          ? { type: 'rect', x: 0.502, y: 0.45, width: 0.01, height: 0.1 }
          : { type: 'rect', x: 0.45, y: 0.502, width: 0.1, height: 0.01 };
      /* Spread the other shapes across a 10x10 grid so dot + neighbor is the cheapest merge. */
      const fillers: TImageEditShape[] = Array.from(
        { length: MAX_IMAGE_EDIT_SHAPES - 1 },
        (_, i) => ({
          type: 'rect' as const,
          x: 0.01 + (i % 10) * 0.098,
          y: 0.01 + Math.floor(i / 10) * 0.098,
          width: 0.01,
          height: 0.01,
        }),
      );
      const many: TImageEditShape[] = [dot, neighbor, ...fillers];
      const merged = fitShapes(many, dims);
      expect(merged).toHaveLength(MAX_IMAGE_EDIT_SHAPES);

      const covering = merged.find(
        (s) =>
          s.type === 'rect' &&
          s.x <= box.x + 0.001 &&
          s.y <= box.y + 0.001 &&
          s.x + s.width >= box.x + box.width - 0.001 &&
          s.y + s.height >= box.y + box.height - 0.001,
      );
      expect(covering).toBeDefined();
      if (covering?.type !== 'rect') {
        throw new Error('expected merged rectangle');
      }
      const expectedBoxWidth =
        Math.max(box.x + box.width, neighbor.x + neighbor.width) - Math.min(box.x, neighbor.x);
      const expectedBoxHeight =
        Math.max(box.y + box.height, neighbor.y + neighbor.height) - Math.min(box.y, neighbor.y);
      expect(covering.width).toBeLessThanOrEqual(expectedBoxWidth + 0.001);
      expect(covering.height).toBeLessThanOrEqual(expectedBoxHeight + 0.001);
    },
  );
});

describe('readAreaTurn', () => {
  const image = { file_id: 'edited', filepath: '/images/edited.png', width: 64 };
  const reply = (fields: Partial<TMessage> = {}) =>
    ({ messageId: 'reply', parentMessageId: 'sent', ...fields }) as TMessage;
  const read = (messages: TMessage[], live = false, latestId = 'reply') =>
    readAreaTurn({
      messages,
      sentId: 'sent',
      source: 'source',
      liveSentId: live ? 'sent' : null,
      latestId,
    });
  /** A tool call of the reply that names the images it edits. */
  const call = (ids: string[], extra: object = {}) =>
    [
      {
        type: ContentTypes.TOOL_CALL,
        [ContentTypes.TOOL_CALL]: {
          id: 'call',
          args: JSON.stringify({ ...extra, image_ids: ids }),
        },
      },
    ] as unknown as TMessage['content'];
  const made = { ...image, toolCallId: 'call' } as TAttachment;
  const done = reply({ attachments: [made], content: call(['source']) });

  it('works while the reply streams and ends with its new picture', () => {
    expect(read([reply()], true)).toEqual({ status: 'working' });
    expect(read([done])).toEqual({
      status: 'done',
      result: {
        fileId: 'edited',
        path: '/images/edited.png',
        messageId: 'reply',
        args: { image_ids: ['source'] },
      },
    });
  });

  it('takes a picture that has only streamed so far', () => {
    expect(
      readAreaTurn({
        messages: [reply({ content: call(['source']) })],
        sentId: 'sent',
        source: 'source',
        liveSentId: 'sent',
        latestId: 'reply',
        live: { reply: [made] },
      })?.status,
    ).toBe('done');
  });

  it('fails a reply without a new picture, with the code the server gave', () => {
    const refused = reply({
      content: [
        {
          type: ContentTypes.ERROR,
          [ContentTypes.ERROR]: JSON.stringify({ code: ImageEditErrorCode.imageTooLarge }),
        },
      ] as TMessage['content'],
    });
    const untouched = reply({ attachments: [{ ...image, file_id: 'source' } as TAttachment] });

    expect(read([refused])).toEqual({ status: 'failed', code: ImageEditErrorCode.imageTooLarge });
    expect(read([untouched])).toEqual({ status: 'failed', code: undefined });
  });

  it('reads a reply a person stopped as stopped, not as failed', () => {
    expect(read([reply({ unfinished: true })])).toEqual({ status: 'stopped' });
    expect(read([reply({ unfinished: true })], true)?.status).toBe('working');
    expect(read([reply({ unfinished: true, error: true, text: 'boom' })])?.status).toBe('failed');
  });

  it('names the new picture and says what its tool call was asked for', () => {
    const named = reply({
      attachments: [{ ...made, filename: 'lamp.png' } as TAttachment],
      content: call(['source'], { prompt: 'a lamp' }),
    });

    expect(read([named])).toEqual({
      status: 'done',
      result: {
        fileId: 'edited',
        path: '/images/edited.png',
        messageId: 'reply',
        filename: 'lamp.png',
        args: { prompt: 'a lamp', image_ids: ['source'] },
      },
    });
  });

  it('shows no picture that was made from another image', () => {
    const elsewhere = reply({ attachments: [made], content: call(['logo']) });
    const drawn = reply({ attachments: [image as TAttachment] });

    expect(read([elsewhere])).toEqual({ status: 'failed', code: undefined });
    expect(read([drawn])).toEqual({ status: 'failed', code: undefined });
  });

  it.each(Object.values(ImageEditErrorCode))(
    'keeps %s from a failed image tool on a normal reply',
    (code) => {
      const message = reply({
        error: false,
        content: [
          {
            type: ContentTypes.TOOL_CALL,
            tool_call: {
              id: 'edit',
              name: 'image_edit_oai',
              args: '{"image_ids":["source"]}',
              output: `Error: The image cannot be edited by area (${code}).`,
            },
          },
        ],
      });
      expect(read([message], true)).toEqual({ status: 'working' });
      expect(read([message])).toEqual({ status: 'failed', code });
    },
  );

  it('reads the target of an edit dispatched through call_tool', () => {
    const message = reply({
      content: [
        {
          type: ContentTypes.TOOL_CALL,
          tool_call: {
            id: 'dispatch',
            name: 'call_tool',
            dispatched: { name: 'image_edit_oai', args: { image_ids: ['source'] } },
            output: 'Error: The image cannot be edited by area (image_edit_source_not_found).',
          },
        },
      ],
    });
    expect(read([message])).toEqual({ status: 'failed', code: ImageEditErrorCode.sourceNotFound });
  });

  it('ignores a prior refusal after a stop or a later transient failure', () => {
    const part = (output: string) => ({
      type: ContentTypes.TOOL_CALL as const,
      tool_call: { name: 'image_edit_oai', args: { image_ids: ['source'] }, output },
    });
    const first = part('Error: The image cannot be edited by area (image_edit_source_not_found).');
    const fallback = {
      ...first,
      tool_call: { name: 'image_gen_oai', output: 'Error: Call the edit tool instead.' },
    };
    const malformed = {
      ...first,
      tool_call: { name: 'image_edit_oai', args: '{', output: 'Error: Missing IDs.' },
    };
    expect(read([reply({ content: [first, fallback, malformed] })])).toEqual({
      status: 'failed',
      code: ImageEditErrorCode.sourceNotFound,
    });
    expect(read([reply({ unfinished: true, content: [first] })])).toEqual({ status: 'stopped' });
    expect(read([reply({ content: [first, part('Error: The tool request failed.')] })])).toEqual({
      status: 'failed',
    });
  });

  it('offers to try again only where that could end differently', () => {
    expect(areaNextStep(undefined)).toBe('retry');
    expect(areaNextStep(ImageEditErrorCode.checkFailed)).toBe('retry');
    expect(areaNextStep(ImageEditErrorCode.invalid)).toBe('redraw');
    expect(areaNextStep(ImageEditErrorCode.sourceNotFound)).toBe('none');
    expect(areaNextStep(ImageEditErrorCode.notSupported)).toBe('none');
  });

  it('does not reopen an older turn while a later one runs', () => {
    expect(read([reply()], true, 'later')?.status).toBe('failed');
  });

  it('counts as working only when liveSentId matches sentId on the active branch', () => {
    const ancestor = { messageId: 'root', parentMessageId: null } as TMessage;
    const sent = { messageId: 'sent', parentMessageId: 'root' } as TMessage;
    const failedReply = reply({ error: true });
    const otherPrompt = { messageId: 'other-sent', parentMessageId: 'root' } as TMessage;
    const otherReply = { messageId: 'other-reply', parentMessageId: 'other-sent' } as TMessage;
    const tree = [ancestor, sent, failedReply, otherPrompt, otherReply];

    expect(read([], false)).toBeNull();
    expect(read([], true)).toEqual({ status: 'working' });
    /* Running on A does not appear on B. */
    expect(read(tree, false, 'other-reply')).toBeNull();
    expect(read(tree, true, 'other-reply')).toBeNull();
    /* Failed on A stays failed when another turn (or ordinary text, liveSentId=null) runs. */
    expect(read(tree, false, 'reply')).toEqual({ status: 'failed', code: undefined });
    expect(
      readAreaTurn({
        messages: tree,
        sentId: 'sent',
        source: 'source',
        liveSentId: 'other-sent',
        latestId: 'reply',
      }),
    ).toEqual({ status: 'failed', code: undefined });
    /* Deleted branch: regenerating or starting on B never resurrects a deleted sent edit. */
    const branchBOnly = [ancestor, otherPrompt, otherReply];
    expect(
      readAreaTurn({
        messages: branchBOnly,
        sentId: 'sent',
        source: 'source',
        liveSentId: null,
        latestId: 'other-reply',
      }),
    ).toBeNull();
    expect(
      readAreaTurn({
        messages: branchBOnly,
        sentId: 'fresh-sent',
        source: 'source',
        liveSentId: 'fresh-sent',
        latestId: 'other-reply',
      }),
    ).toBeNull();
    expect(
      readAreaTurn({
        messages: [
          ...branchBOnly,
          { messageId: 'fresh-sent', parentMessageId: 'root' } as TMessage,
        ],
        sentId: 'fresh-sent',
        source: 'source',
        liveSentId: 'fresh-sent',
        latestId: 'fresh-sent',
      }),
    ).toEqual({ status: 'working' });
  });
});

describe('liveAreaSentId', () => {
  const edit = { file_id: 'source', shapes: [] };
  it('returns the turn user message id only for area sends and area regenerations in the same chat', () => {
    expect(liveAreaSentId(null)).toBeNull();
    expect(
      liveAreaSentId({
        userMessage: { messageId: 'plain-1' },
        conversation: { conversationId: 'c1' },
      } as unknown as TSubmission),
    ).toBeNull();
    expect(
      liveAreaSentId(
        {
          userMessage: { messageId: 'area-1', imageEdit: edit },
          conversation: { conversationId: 'c1' },
        } as unknown as TSubmission,
        'c1',
      ),
    ).toBe('area-1');
    expect(
      liveAreaSentId(
        {
          userMessage: { messageId: 'area-1', imageEdit: edit },
          conversation: { conversationId: 'c2' },
        } as unknown as TSubmission,
        'c1',
      ),
    ).toBeNull();
    expect(
      liveAreaSentId(
        {
          isRegenerate: true,
          userMessage: { messageId: 'replay', overrideParentMessageId: 'area-1', imageEdit: edit },
          initialResponse: { parentMessageId: 'area-1' },
          conversation: { conversationId: 'c1' },
        } as unknown as TSubmission,
        'c1',
      ),
    ).toBe('area-1');
    expect(
      liveAreaSentId(
        {
          isRegenerate: true,
          userMessage: { messageId: 'replay', overrideParentMessageId: 'plain-b' },
          initialResponse: { parentMessageId: 'plain-b' },
          conversation: { conversationId: 'c1' },
        } as unknown as TSubmission,
        'c1',
      ),
    ).toBeNull();
  });
});

describe('nextAreaAttempt', () => {
  const rect = { type: 'rect' as const, x: 0, y: 0, width: 0.5, height: 0.5 };
  const edit = { file_id: 'source', shapes: [rect] };
  const prompt = { messageId: 'sent', text: 'Paint it red', imageEdit: edit } as TMessage;
  const failed = { messageId: 'reply', parentMessageId: 'sent', error: true } as TMessage;

  it('answers the same message again while nothing changed', () => {
    /* A stored area may list its keys in another order. */
    const redrawn = { ...edit, shapes: [{ height: 0.5, width: 0.5, y: 0, x: 0, type: rect.type }] };

    expect(nextAreaAttempt([prompt, failed], 'sent', redrawn, 'Paint it red')).toEqual({
      kind: 'again',
      prompt,
      target: failed,
    });
    expect(nextAreaAttempt([prompt], 'sent', edit, 'Paint it red')).toMatchObject({
      kind: 'again',
      target: prompt,
    });
  });

  it.each([
    ['text', edit, 'Paint it blue'],
    ['area', { ...edit, shapes: [{ ...rect, width: 0.4 }] }, 'Paint it red'],
  ])('replaces the message once the %s changed', (_name, next, text) => {
    expect(nextAreaAttempt([prompt, failed], 'sent', next, text)).toEqual({ kind: 'edit', prompt });
  });

  it('knows nothing of a message the chat does not hold', () => {
    expect(nextAreaAttempt([failed], 'sent', edit, 'Paint it red')).toBeNull();
  });
});
