import { z } from 'zod';
import { EXHIBITS_CONFIG_KEY, exhibitsConfigSchema } from 'librechat-data-provider';
import type {
  AppConfig,
  ArtifactMarkupElement,
  ArtifactMarkupMark,
  LeanArtifactMarkup,
} from '@librechat/data-schemas';
import type { TArtifactError, TArtifactMarkup, TExhibitsConfig } from 'librechat-data-provider';
import type { RateLimitRequestHandler } from 'express-rate-limit';
import type { LimiterDependencies } from '~/middleware/limiter';
import type { Parsed } from './input';
import { MAX_BYTES, MAX_MARKS, UNSEEN, side, thousandth } from './marks';
import { createLimiter } from '~/middleware/limiter';

const MAX_INSIDE = 6;
const MAX_TEXT = 80;

/** Half of a character that was cut in two. */
const CUT = /[\uD800-\uDBFF]$/;

/** Comes from the page: cut to size, so that no page can keep a person from sending a drawing. */
const text = z
  .string()
  .transform((value) => value.replace(UNSEEN, ' ').trim().slice(0, MAX_TEXT).replace(CUT, ''));
const element = z.object({ name: text, text: text.optional() });

const markupSchema = z.object({
  size: z.tuple([side, side]),
  marks: z
    .array(
      z.object({
        type: z.enum(['pen', 'box', 'arrow', 'pin']),
        box: z.tuple([thousandth, thousandth, thousandth, thousandth]),
        element: element.optional(),
        inside: z
          .array(element)
          .transform((entries) => entries.slice(0, MAX_INSIDE))
          .optional(),
      }),
    )
    .min(1)
    .max(MAX_MARKS),
});

export function parseMarkup(body: unknown): Parsed<TArtifactMarkup> {
  if (Buffer.byteLength(JSON.stringify(body ?? null)) > MAX_BYTES) {
    return { ok: false, error: { code: 'markup_too_large' } };
  }
  const { success, data } = markupSchema.safeParse(body);
  return success ? { ok: true, value: data } : { ok: false, error: { code: 'invalid_request' } };
}

const TAGS: ReadonlySet<string> = new Set(
  (
    'a article aside audio blockquote body button canvas code details dialog div dl fieldset ' +
    'figure footer form h1 h2 h3 h4 h5 h6 header hr iframe img input label legend li ' +
    'librechat-artifact main nav ol option p pre section select span strong summary svg table ' +
    'tbody td textarea tfoot th thead time tr ul video'
  ).split(' '),
);
const tagOf = ({ name }: ArtifactMarkupElement): ArtifactMarkupElement => {
  const [tag] = name.split(/[#.[ ]/);
  return { name: TAGS.has(tag) ? tag : 'element' };
};

/**
 * Without the words of the page. A live page has read data that belongs to whoever looks at it, and
 * a drawing goes to an agent. What is left are the names of HTML tags.
 */
export const withoutPageWords = (marks: ArtifactMarkupMark[]): ArtifactMarkupMark[] =>
  marks.map(({ element: at, inside, ...mark }) => ({
    ...mark,
    ...(at && { element: tagOf(at) }),
    ...(inside && { inside: inside.map(tagOf) }),
  }));

const third = (value: number, names: readonly [string, string, string]): string =>
  names[Math.min(2, Math.floor(value / 334))];

/** In words, since models are better at them than at numbers. */
function placeOf([x, y, width, height]: number[]): string {
  if (width > 800 && height > 800) {
    return 'everything visible';
  }
  const row = third(y + height / 2, ['upper', 'middle', 'lower']);
  const column = third(x + width / 2, ['left', 'center', 'right']);
  return `${row} ${column}`;
}

const inWords = ({ name, text: said }: ArtifactMarkupElement): string =>
  said ? `${name} ${JSON.stringify(said)}` : name;

/** Short notes were taken for the whole artifact: "rename" changed its title. */
const HOW_TO_READ =
  'Note n of the message is about the element of mark n, not about the artifact as a whole: "rename" there means the text of that element, not the title of the artifact. "button (3 of 4)" is the third of four buttons with the same text, in the order of the page. Handle every note.';

/** A text or a picture has no script of ours in it that could tell. */
const UNKNOWN_SCROLL =
  'It is not known how far this was scrolled, so the places are only within what was visible. If the note does not say which part is meant, ask.';

/** What the agent reads about a drawing. The notes are in the person's message, by number. */
export const describeMarkup = ({
  size,
  marks,
  number,
  markupId,
}: Pick<LeanArtifactMarkup, 'size' | 'marks' | 'number' | 'markupId'>): Readonly<
  Record<string, unknown>
> => ({
  id: markupId,
  version: number,
  how_to_read: HOW_TO_READ,
  visible_area: `${size[0]}x${size[1]}`,
  ...(marks.every(({ element: at }) => !at) && { scroll: UNKNOWN_SCROLL }),
  marks: marks.map(({ type, box, element: at, inside = [] }, index) => ({
    n: index + 1,
    kind: type,
    place: placeOf(box),
    box_percent: box.map((value) => Math.round(value / 10)),
    ...(at && { element: at.name, ...(at.text && { text: at.text }) }),
    ...(inside.length > 0 && { inside: inside.map(inWords) }),
  })),
});

/** A server of an earlier release may have left a configuration without this part in the cache. */
export const markupSettingsOf = (config: AppConfig | undefined): TExhibitsConfig['markup'] =>
  exhibitsConfigSchema.shape.markup.parse(config?.[EXHIBITS_CONFIG_KEY]?.markup);

type MarkupRequest = { user?: { id?: string }; config?: AppConfig };

/** Counts for each person. Goes after the configuration, from which it takes the limit. */
export function createArtifactMarkupLimiter(
  deps: Pick<LimiterDependencies, 'limiterCache' | 'removePorts'>,
): RateLimitRequestHandler {
  return createLimiter(deps, {
    namespace: 'artifact_markup_user_limiter',
    window: 1,
    max: (req: MarkupRequest) => markupSettingsOf(req.config).maxPerMinute,
    key: (req: MarkupRequest) => req.user?.id,
    handler: async (_req, res) => {
      const body: TArtifactError = { error: { code: 'too_many_markups' } };
      res.status(429).json(body);
    },
  });
}
