import type { TArtifactMark } from 'librechat-data-provider';
import { describeMarkup, parseMarkup, withoutPageWords } from './markup';

const mark: TArtifactMark = {
  type: 'box',
  box: [20, 140, 900, 240],
  element: { name: 'section#pricing.card', text: 'Pro $20 per month' },
  inside: [{ name: 'h2', text: 'Pro' }, { name: 'button#buy' }],
};
const drawing = (...marks: object[]) => ({ size: [800, 600], marks });

describe('parseMarkup', () => {
  it('takes a drawing as the panel sends it', () => {
    expect(parseMarkup(drawing(mark))).toEqual({ ok: true, value: drawing(mark) });
  });

  it('drops what it does not know, such as an owner', () => {
    const parsed = parseMarkup({ ...drawing({ ...mark, note: 'x' }), user: 'another' });
    expect(parsed).toEqual({ ok: true, value: drawing(mark) });
  });

  it('cuts what comes from the page to size instead of refusing it', () => {
    const name = `div\n\u202e${'a'.repeat(200)}`;
    const inside = Array.from({ length: 40 }, () => ({ name: 'p' }));
    const parsed = parseMarkup(drawing({ ...mark, element: { name }, inside }));
    const [read] = parsed.ok ? parsed.value.marks : [];
    expect(read.element?.name).toMatch(/^div a+$/);
    expect(read.element?.name).toHaveLength(80);
    expect(read.inside).toHaveLength(6);
  });

  it.each([
    ['no marks', drawing()],
    ['too many marks', drawing(...Array.from({ length: 31 }, () => mark))],
    ['a place outside', drawing({ ...mark, box: [0, 0, 1001, 0] })],
    ['a place that is no number', drawing({ ...mark, box: [{ $gt: 0 }, 0, 0, 0] })],
    ['another kind of mark', drawing({ ...mark, type: 'script' })],
    ['nothing', undefined],
  ])('refuses %s', (_name, body) => {
    expect(parseMarkup(body)).toEqual({ ok: false, error: { code: 'invalid_request' } });
  });

  it('refuses more than a drawing can be', () => {
    const element = { name: 'p', text: 'a'.repeat(70_000) };
    expect(parseMarkup(drawing({ ...mark, element }))).toEqual({
      ok: false,
      error: { code: 'markup_too_large' },
    });
  });
});

it('keeps only the names of HTML tags of a live page', () => {
  const secret = {
    ...mark,
    inside: [{ name: 'balance-4711', text: 'x' }, { name: 'td (2 of 7)' }],
  };
  expect(withoutPageWords([secret, { type: 'pin', box: [1, 2, 0, 0] }])).toEqual([
    {
      type: 'box',
      box: mark.box,
      element: { name: 'section' },
      inside: [{ name: 'element' }, { name: 'td' }],
    },
    { type: 'pin', box: [1, 2, 0, 0] },
  ]);
});

it('says that the place in a text or a picture is not known, where no mark has an element', () => {
  const pin: TArtifactMark = { type: 'pin', box: [500, 500, 0, 0] };
  const about = { markupId: 'mk_1', number: 1 };
  expect(describeMarkup({ ...about, size: [800, 600], marks: [pin, pin] })).toHaveProperty(
    'scroll',
    expect.stringContaining('not known how far'),
  );
  expect(describeMarkup({ ...about, size: [800, 600], marks: [pin, mark] })).not.toHaveProperty(
    'scroll',
  );
});

it('says in words where each mark is and what is there', () => {
  const pin: TArtifactMark = { type: 'pin', box: [990, 990, 0, 0] };
  const all: TArtifactMark = { type: 'box', box: [0, 0, 1000, 1000] };
  expect(
    describeMarkup({ markupId: 'mk_1', number: 3, size: [800, 600], marks: [mark, pin, all] }),
  ).toEqual({
    id: 'mk_1',
    version: 3,
    how_to_read: expect.stringContaining('Note n of the message is about the element of mark n'),
    visible_area: '800x600',
    marks: [
      {
        n: 1,
        kind: 'box',
        place: 'upper center',
        box_percent: [2, 14, 90, 24],
        element: 'section#pricing.card',
        text: 'Pro $20 per month',
        inside: ['h2 "Pro"', 'button#buy'],
      },
      { n: 2, kind: 'pin', place: 'lower right', box_percent: [99, 99, 0, 0] },
      { n: 3, kind: 'box', place: 'everything visible', box_percent: [0, 0, 100, 100] },
    ],
  });
});
