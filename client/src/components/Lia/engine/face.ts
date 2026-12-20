import type { Ctx } from './pixels';
import { C, rect } from './pixels';

/* The face is drawn in screen-local coordinates: the screen is 22 x 15 pixels with rounded corners. */
export const SCREEN_W = 22;
export const SCREEN_H = 15;

export const FACES = [
  'idle',
  'blink',
  'listening',
  'thinking',
  'pleased',
  'focused',
  'concerned',
] as const;
export type Face = (typeof FACES)[number];

export interface FaceState {
  /** Expression key, like `happy`; each expression shows one of the seven faces. */
  face: string;
  dx: number;
  dy: number;
  t: number;
  blink: boolean;
}

export interface Expression {
  key: string;
  /** Translation key for the feeling, like `com_ui_lia_feel_happy`. */
  label: `com_ui_lia_feel_${string}`;
  face: Face;
  /** Arm pose and body pose that suit the expression when Lia plays it as an emote. */
  arms?: string;
  pose?: string;
}

/** Fills the screen, leaving its four corner pixels to the bezel. */
export function fillScreen(c: Ctx, color: string) {
  rect(c, 1, 0, SCREEN_W - 2, SCREEN_H, color);
  rect(c, 0, 1, 1, SCREEN_H - 2, color);
  rect(c, SCREEN_W - 1, 1, 1, SCREEN_H - 2, color);
}

type Eye = 'open' | 'closed' | 'arc' | 'wide' | 'side' | 'narrow';
type Paint = (c: Ctx, x: number, y: number) => void;

const dot = (c: Ctx, x: number, y: number, w = 1, h = 1) => rect(c, x, y, w, h, C.MINT);

const EYES: Record<Eye, Paint> = {
  open: (c, x, y) => dot(c, x + 1, y, 2, 3),
  closed: (c, x, y) => dot(c, x, y + 2, 4),
  arc: (c, x, y) => {
    dot(c, x, y + 2);
    dot(c, x + 1, y + 1, 2);
    dot(c, x + 3, y + 2);
  },
  wide: (c, x, y) => dot(c, x + 1, y - 1, 2, 4),
  side: (c, x, y) => dot(c, x + 2, y, 2, 2),
  narrow: (c, x, y) => dot(c, x, y + 1, 4, 2),
};
const OPEN: ReadonlySet<Eye> = new Set(['open', 'wide', 'side', 'narrow']);

/** Brows for the left and right eye, relative to each eye's top-left corner. */
const BROWS: Partial<Record<Face, readonly [Paint, Paint]>> = {
  listening: [(c, x, y) => dot(c, x + 1, y - 3, 2), (c, x, y) => dot(c, x + 1, y - 3, 2)],
  thinking: [(c, x, y) => dot(c, x, y - 1, 4), (c, x, y) => dot(c, x, y - 2, 4)],
  focused: [
    (c, x, y) => {
      dot(c, x, y - 2, 2);
      dot(c, x + 2, y - 1, 2);
    },
    (c, x, y) => {
      dot(c, x, y - 1, 2);
      dot(c, x + 2, y - 2, 2);
    },
  ],
  concerned: [
    (c, x, y) => {
      dot(c, x, y - 1, 2);
      dot(c, x + 2, y - 2, 2);
    },
    (c, x, y) => {
      dot(c, x, y - 2, 2);
      dot(c, x + 2, y - 1, 2);
    },
  ],
};

const smile = (c: Ctx) => {
  dot(c, 7, 9);
  dot(c, 8, 10, 6);
  dot(c, 14, 9);
};

const LOOKS: Record<Face, { eye: Eye; mouth: (c: Ctx, t: number) => void }> = {
  idle: { eye: 'open', mouth: smile },
  blink: { eye: 'closed', mouth: smile },
  listening: { eye: 'wide', mouth: (c) => dot(c, 10, 9, 2, 2) },
  thinking: {
    eye: 'side',
    mouth: (c, t) => {
      dot(c, 11, 10, 4);
      const k = Math.floor(t / 300) % 4;
      for (let i = 0; i < k; i++) {
        dot(c, 16 + i * 2, 12);
      }
    },
  },
  pleased: {
    eye: 'arc',
    mouth: (c) => {
      dot(c, 6, 9);
      dot(c, 7, 10);
      dot(c, 8, 11, 6);
      dot(c, 14, 10);
      dot(c, 15, 9);
    },
  },
  focused: { eye: 'narrow', mouth: (c) => dot(c, 9, 10, 4) },
  concerned: {
    eye: 'open',
    mouth: (c) => {
      dot(c, 7, 11);
      dot(c, 8, 10, 6);
      dot(c, 14, 11);
    },
  },
};

type Row = [key: string, face: Face, arms?: string | null, pose?: string | null];

const ROWS: Row[] = [
  ['neutral', 'idle'],
  ['happy', 'pleased'],
  ['joyful', 'pleased', 'cheer', 'bounce'],
  ['laughing', 'pleased', null, 'shake'],
  ['giggle', 'pleased', 'cover', 'wiggle'],
  ['content', 'blink'],
  ['smug', 'idle'],
  ['wink', 'pleased', 'thumbs'],
  ['cheeky', 'pleased'],
  ['love', 'pleased', 'hug', 'sway'],
  ['starstruck', 'listening', 'jazz'],
  ['blushing', 'pleased'],
  ['shy', 'blink', 'hug', 'tilt'],
  ['curious', 'listening', null, 'tilt'],
  ['confused', 'thinking', 'scratch', 'tiltR'],
  ['thinking', 'thinking', 'scratch'],
  ['skeptical', 'thinking'],
  ['surprised', 'listening'],
  ['shocked', 'listening', 'shrug', 'jump'],
  ['scared', 'concerned', 'shield', 'shiver'],
  ['nervous', 'concerned'],
  ['sad', 'concerned', null, 'slump'],
  ['crying', 'concerned', 'rub'],
  ['sobbing', 'concerned', null, 'shake'],
  ['pouting', 'focused', 'hips'],
  ['angry', 'focused', 'box'],
  ['furious', 'focused', 'shrug', 'stomp'],
  ['annoyed', 'focused', 'hips'],
  ['bored', 'idle', null, 'slump'],
  ['sleepy', 'blink', 'rub'],
  ['asleep', 'blink', null, 'sit'],
  ['dizzy', 'thinking', null, 'dizzy'],
  ['dazed', 'thinking', null, 'dizzy'],
  ['sick', 'concerned', null, 'slump'],
  ['cool', 'idle', 'thumbs'],
  ['nerd', 'idle', 'pointUp'],
  ['fancy', 'idle', 'hips'],
  ['rich', 'pleased', 'cheer'],
  ['hungry', 'listening'],
  ['yummy', 'pleased'],
  ['kissy', 'pleased'],
  ['whistling', 'idle', null, 'sway'],
  ['determined', 'focused', 'flex'],
  ['proud', 'pleased', 'hips', 'tiptoe'],
  ['relieved', 'blink'],
  ['embarrassed', 'concerned', 'facepalm'],
  ['mischievous', 'thinking', 'rub'],
  ['sneezy', 'concerned'],
  ['focused', 'focused'],
  ['hopeful', 'listening'],
  ['grumpy', 'focused'],
  ['catface', 'pleased'],
  ['deadpan', 'idle'],
  ['zen', 'blink', null, 'float'],
  ['excited', 'pleased', 'cheer', 'bounce'],
  ['tired', 'blink'],
  ['suspicious', 'thinking'],
  ['hurt', 'concerned'],
  ['dreamy', 'blink', null, 'sway'],
  ['startled', 'listening', 'shield', 'jump'],
  ['chewing', 'idle'],
  ['amazed', 'listening'],
];

/** Literal feeling labels: the unused-i18n-key check reads source tokens, so the dynamic template alone looks unused. */
const FEEL_LABELS: Record<string, Expression['label']> = {
  neutral: 'com_ui_lia_feel_neutral',
  happy: 'com_ui_lia_feel_happy',
  joyful: 'com_ui_lia_feel_joyful',
  laughing: 'com_ui_lia_feel_laughing',
  giggle: 'com_ui_lia_feel_giggle',
  content: 'com_ui_lia_feel_content',
  smug: 'com_ui_lia_feel_smug',
  wink: 'com_ui_lia_feel_wink',
  cheeky: 'com_ui_lia_feel_cheeky',
  love: 'com_ui_lia_feel_love',
  starstruck: 'com_ui_lia_feel_starstruck',
  blushing: 'com_ui_lia_feel_blushing',
  shy: 'com_ui_lia_feel_shy',
  curious: 'com_ui_lia_feel_curious',
  confused: 'com_ui_lia_feel_confused',
  thinking: 'com_ui_lia_feel_thinking',
  skeptical: 'com_ui_lia_feel_skeptical',
  surprised: 'com_ui_lia_feel_surprised',
  shocked: 'com_ui_lia_feel_shocked',
  scared: 'com_ui_lia_feel_scared',
  nervous: 'com_ui_lia_feel_nervous',
  sad: 'com_ui_lia_feel_sad',
  crying: 'com_ui_lia_feel_crying',
  sobbing: 'com_ui_lia_feel_sobbing',
  pouting: 'com_ui_lia_feel_pouting',
  angry: 'com_ui_lia_feel_angry',
  furious: 'com_ui_lia_feel_furious',
  annoyed: 'com_ui_lia_feel_annoyed',
  bored: 'com_ui_lia_feel_bored',
  sleepy: 'com_ui_lia_feel_sleepy',
  asleep: 'com_ui_lia_feel_asleep',
  dizzy: 'com_ui_lia_feel_dizzy',
  dazed: 'com_ui_lia_feel_dazed',
  sick: 'com_ui_lia_feel_sick',
  cool: 'com_ui_lia_feel_cool',
  nerd: 'com_ui_lia_feel_nerd',
  fancy: 'com_ui_lia_feel_fancy',
  rich: 'com_ui_lia_feel_rich',
  hungry: 'com_ui_lia_feel_hungry',
  yummy: 'com_ui_lia_feel_yummy',
  kissy: 'com_ui_lia_feel_kissy',
  whistling: 'com_ui_lia_feel_whistling',
  determined: 'com_ui_lia_feel_determined',
  proud: 'com_ui_lia_feel_proud',
  relieved: 'com_ui_lia_feel_relieved',
  embarrassed: 'com_ui_lia_feel_embarrassed',
  mischievous: 'com_ui_lia_feel_mischievous',
  sneezy: 'com_ui_lia_feel_sneezy',
  focused: 'com_ui_lia_feel_focused',
  hopeful: 'com_ui_lia_feel_hopeful',
  grumpy: 'com_ui_lia_feel_grumpy',
  catface: 'com_ui_lia_feel_catface',
  deadpan: 'com_ui_lia_feel_deadpan',
  zen: 'com_ui_lia_feel_zen',
  excited: 'com_ui_lia_feel_excited',
  tired: 'com_ui_lia_feel_tired',
  suspicious: 'com_ui_lia_feel_suspicious',
  hurt: 'com_ui_lia_feel_hurt',
  dreamy: 'com_ui_lia_feel_dreamy',
  startled: 'com_ui_lia_feel_startled',
  chewing: 'com_ui_lia_feel_chewing',
  amazed: 'com_ui_lia_feel_amazed',
};

export const EXPRESSIONS: readonly Expression[] = ROWS.map(([key, face, arms, pose]) => ({
  key,
  label: FEEL_LABELS[key] ?? `com_ui_lia_feel_${key}`,
  face,
  arms: arms ?? undefined,
  pose: pose ?? undefined,
}));
export const EXPRESSION_BY_KEY: ReadonlyMap<string, Expression> = new Map(
  EXPRESSIONS.map((e) => [e.key, e]),
);

const EYE_X = [5, 13] as const;
const EYE_Y = 4;

export function drawFace(c: Ctx, fs: FaceState) {
  const name = (EXPRESSION_BY_KEY.get(fs.face) ?? EXPRESSIONS[0]).face;
  const look = LOOKS[name];
  const eye = fs.blink && OPEN.has(look.eye) ? 'closed' : look.eye;
  const brows = BROWS[name];
  fillScreen(c, C.SCREEN);
  EYE_X.forEach((x, i) => {
    EYES[eye](c, x + fs.dx, EYE_Y + fs.dy);
    brows?.[i](c, x + fs.dx, EYE_Y + fs.dy);
  });
  look.mouth(c, fs.t);
}
