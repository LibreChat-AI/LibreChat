import { flushSync } from 'react-dom';
import type { Course } from './course';
import type { Parts } from './parts';
import type { Chat } from './page';
import {
  below,
  cards,
  seatOf,
  topOf,
  chatOf,
  bottomOf,
  heightOf,
  shifting,
  restingTop,
} from './page';
import { LANDED, setMoving, setArriving } from '../../react/travel';
import { fieldOf, hostOf, isDock, likeness, lineOf } from './host';
import { closedFold, openFolds, panelOf, press } from './folds';
import { carry, pack } from './parts';
import course from './course';
import aside from './aside';
import place from './place';

/** One move. Which cards go where follows from the page before and after it. */
export interface Trip {
  /** The call the request belongs to. */
  call: string;
  /** The request stands inside its call afterwards. */
  inside: boolean;
  /** Draws the page as it is after the move. It runs inside `flushSync`. */
  change: () => void;
}

/** Room between a call and the top of the chat, which its header lies over. */
const HEAD_ROOM = 72;
/** Room under a call, for the way to the end of the chat. */
const FOOT_ROOM = 72;
/** The row of a call, right above the place of its request. */
const ROW = 32;
/** A chat this near to its end stands at its end. */
const AT_END = 24;
/** Less than this nobody sees. */
const UNSEEN = 0.5;
/** A list whose rows reach past it by no more than this has room for all of them. */
const SPILL = 4;
/** The fastest a turned move may still go, in ways per second. */
const FASTEST = [-12, 10] as const;

/** Whether cards change places at once: the reader asked for no motion, or the browser has none. */
export const isStill = (): boolean =>
  typeof Element.prototype.animate !== 'function' ||
  window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;

/** Something on its way, between two offsets from where the page has it now. */
type Leg = { node: HTMLElement; from: number; to: number; draw: (at: number) => Keyframe };

const custom = (values: Record<string, string | number>) => values as Keyframe;
/** Up or down. It has a property of its own, so nothing else that moves the node is in the way. */
const slide = (at: number) => custom({ '--travel-offset': `0px ${at}px` });
/** Cut at its lower edge, and nowhere else. */
const cut = (at: number): Keyframe => ({ clipPath: `inset(-100vh -100vw ${at}px -100vw)` });
const upperLine = (at: number): Keyframe => ({ top: `${at}px` });
const lowerLine = (at: number): Keyframe => ({ bottom: `${-at}px` });

const leg = (node: HTMLElement, from: number, to: number, draw: Leg['draw']): Leg | undefined =>
  Math.abs(from) < UNSEEN && Math.abs(to) < UNSEEN ? undefined : { node, from, to, draw };

/** Where a card is seen, and the two numbers its look follows from (`style.css`): `--go` inside its
 *  call, and `--dock` as one box with the message field. */
type Stand = {
  home: HTMLElement | null;
  /** On the message field it has the whole box. */
  rect: DOMRect;
  go: number;
  dock: number;
  held: Parts;
};

/** A card on its way. It is drawn in a layer above the page, and its place is kept open for it. */
type Mover = {
  card: HTMLElement;
  home: HTMLElement;
  layer: HTMLElement;
  berth: HTMLElement;
  /** Where that place was when the move began, from the layer. */
  aimed: number;
  /** How far the layer went along with a place that moved since. */
  drift: number;
};

type Flight = {
  call: string;
  way: Course;
  motions: { leg?: Leg; motion: Animation }[];
  /** How much of the chat's lower edge, and of a fold, is out of sight. */
  floor?: Leg;
  fold?: Leg;
  /** The height of the request inside its call. */
  room: number;
  movers: Mover[];
  stop: () => void;
};

let flight: Flight | null = null;

/** Told on every frame of a move which call it is about. */
type Follower = (call: string) => void;
const followers = new Set<Follower>();

/** For what is measured from the rows a move slides: the page keeps its layout meanwhile, so no
 *  observer tells it. */
export function onFrame(follower: Follower): () => void {
  followers.add(follower);
  return () => void followers.delete(follower);
}

/** What a move into a call changed on its way, so the way back can undo it. */
type Trail = { headers: HTMLElement[]; left: number; ended: boolean; arrived: number };
const trails = new Map<string, Trail>();

const progressOf = ({ way, motions }: Flight) => {
  const lead = motions[0]?.motion;
  return {
    share: lead?.effect?.getComputedTiming().progress ?? 1,
    speed: way.at(Number(lead?.currentTime ?? 0)).speed,
  };
};
const reached = (one: Leg | undefined, share: number) =>
  one == null ? 0 : one.from + (one.to - one.from) * share;

/** Ends the move that runs: everything stands where it was going. */
export const land = (): void => flight?.stop();

const moverOf = (card: HTMLElement) =>
  flight?.movers.find((mover) => mover.card === card && card.parentElement === mover.layer);

/** Whether a card is on its way, in the layer above the page. */
export const isTravelling = (card: HTMLElement): boolean => moverOf(card) != null;

/** Whether the chat has the call, drawn or in a closed fold, so its request has a place to go to. */
export function isInChat(call: string): boolean {
  const chat = chatOf();
  return chat != null && (seatOf(chat.content, call) ?? closedFold(chat.content, call)) != null;
}

function standOf(card: HTMLElement): Stand | undefined {
  const mover = moverOf(card);
  const home = mover?.home ?? card.parentElement;
  const holder = (isDock(home) ? hostOf() : null) ?? card;
  const box = mover == null && holder !== card ? holder : (card.firstElementChild ?? card);
  const rect = box.getBoundingClientRect();
  if (!card.isConnected || rect.height === 0) return undefined;
  const style = getComputedStyle(card);
  return {
    home,
    rect,
    go: Number(style.getPropertyValue('--go')) || 0,
    dock: Number(style.getPropertyValue('--dock')) || 0,
    held: pack(holder),
  };
}

/** The page as it is seen, also in the middle of a move. */
export type Sight = {
  share: number;
  speed: number;
  /** The place in the chat the move is about. */
  anchor: HTMLElement | null;
  tops: Map<Element, number>;
  /** The lower lines of the boxes behind rows. */
  feet: Map<Element, number>;
  floor: number;
  content: number;
  /** The upper line of the box around the message field. */
  line?: number;
  room: number;
  fold?: number;
  isLong: boolean;
  flying: ReadonlySet<HTMLElement>;
  stands: ReadonlyMap<HTMLElement, Stand>;
};

function look({ view, content }: Chat, call: string): Sight {
  const { share, speed } = flight == null ? { share: 1, speed: 0 } : progressOf(flight);
  const seat = seatOf(content, call);
  const anchor = seat ?? closedFold(content, call);
  const rows = anchor == null ? [] : below(anchor, content);
  const away = anchor == null ? 0 : topOf(anchor) - topOf(view);
  const turned = flight?.call === call ? flight : null;
  const line = lineOf(hostOf());
  return {
    share,
    speed,
    anchor,
    tops: new Map([...rows, ...shifting()].map((node) => [node, topOf(node)])),
    feet: new Map(shifting('edge').map((node) => [node, bottomOf(node)])),
    floor: bottomOf(view) - reached(flight?.floor, share),
    content: topOf(content),
    line: line == null ? undefined : topOf(line),
    room: turned?.room ?? heightOf(seat),
    fold: turned == null ? undefined : reached(turned.fold, share),
    isLong: away < -0.5 * window.innerHeight || away > 1.5 * window.innerHeight,
    flying: new Set(flight?.movers.map(({ card }) => card)),
    stands: new Map(
      cards().flatMap((card) => {
        const stand = standOf(card);
        return stand == null ? [] : [[card, stand] as const];
      }),
    ),
  };
}

/** Opens the folds around a call, or closes again those that the way there had opened. */
function turnFolds(
  { scroller, content }: Chat,
  { call, inside }: Trip,
  left: number,
  ended: boolean,
) {
  if (inside) {
    const headers = seatOf(content, call) == null ? openFolds(content, call) : [];
    trails.set(call, { headers, left, ended, arrived: scroller.scrollTop });
    return { opened: headers.length > 0 ? panelOf(headers[0]) : null, closed: [] };
  }
  const closed = (trails.get(call)?.headers ?? []).flatMap((header) => {
    if (!header.isConnected || header.getAttribute('aria-expanded') !== 'true') return [];
    press(header);
    return panelOf(header) ?? [];
  });
  return { opened: null, closed };
}

/** Where the chat has to stand for a whole call to be seen, moved no more than needed. One that
 *  stood at its end goes on standing there where the call allows it. */
function aim({ scroller }: Chat, seat: HTMLElement, ended: boolean): number {
  const { scrollTop: now, clientHeight: reach, scrollHeight } = scroller;
  const most = Math.max(0, scrollHeight - reach);
  const start = topOf(scroller) - now;
  const highest = topOf(seat) - ROW - start - HEAD_ROOM;
  if (ended && highest >= most) return most;
  const lowest = Math.max(now, bottomOf(seat) - start + FOOT_ROOM - reach);
  return Math.max(0, Math.min(lowest, highest, most));
}

function scrollTo(chat: Chat, { call, inside }: Trip, left: number, ended: boolean) {
  const { scroller, content } = chat;
  const trail = trails.get(call);
  if (inside) {
    const seat = seatOf(content, call);
    if (seat != null) scroller.scrollTop = aim(chat, seat, ended);
    if (trail != null) trail.arrived = scroller.scrollTop;
    return;
  }
  /** Whoever scrolled since then stays where they are. */
  const isBack = trail != null && Math.abs(left - trail.arrived) < 2;
  if (isBack ? trail.ended : ended) scroller.scrollTop = scroller.scrollHeight;
  else if (isBack) scroller.scrollTop = trail.left;
  trails.delete(call);
}

const STAGE = 'data-travel-stage';

/** Sets the mark of a move, and one on what holds the chat. A style that had to look for that by what
 *  is in it would make the browser go through the whole page each time. */
function startTraveling({ view }: Chat): void {
  setMoving(true);
  view.parentElement?.setAttribute(STAGE, '');
}

/** The chat may have been taken away on the way, so what was marked is looked up. */
function endTraveling(): void {
  setMoving(false);
  document.querySelectorAll(`[${STAGE}]`).forEach((node) => node.removeAttribute(STAGE));
}

/**
 * Moves a request between the message field and its call in the chat.
 *
 * The page is laid out once, as it is after the move, and then everything is drawn from where it
 * was seen to where it stands now: the rows below the call, the chat where it has to scroll, its
 * lower edge, the rows around the field, and above all of them the card itself. The place the card
 * leaves closes and the place it goes to opens on the same course as the card, so there is one card
 * in every frame, and a frame lays out nothing but that card, however long the chat is. A press on
 * the way starts again from what is seen at that moment, with the speed it had.
 */
export default function travel(trip: Trip): void {
  const { call, inside, change } = trip;
  const chat = chatOf();
  if (chat == null) {
    flushSync(change);
    return;
  }
  const still = isStill();
  const turned = flight?.call === call;
  const sight = still ? null : look(chat, call);
  /** The field as it is before a question joins it. It is seen until the question covers it. */
  const asks = !still && !inside && document.querySelector('[data-ask-box]') != null;
  const field = asks ? fieldOf(hostOf()) : null;
  const under = field == null ? null : likeness(field, 'underlay');
  land();
  const { scroller, content } = chat;
  const left = scroller.scrollTop;
  const ended = scroller.scrollHeight - scroller.clientHeight - left < AT_END;

  /* No fold may take its own time from here on. */
  startTraveling(chat);
  flushSync(change);
  const folds = turnFolds(chat, trip, left, ended);
  scrollTo(chat, trip, left, ended);
  if (sight == null) {
    void content.offsetHeight;
    endTraveling();
    document.dispatchEvent(new Event(LANDED));
    return;
  }
  const [slowest, fastest] = FASTEST;
  /** Against the new way, and measured by it: that is as long as the part that was done. */
  const speed = turned
    ? Math.min(fastest, Math.max(slowest, -sight.speed / Math.max(sight.share, 0.1)))
    : 0;
  run(chat, trip, sight, { ...folds, under, way: course(speed, sight.isLong) });
}

/** The page as it is seen just before something leaves it by itself, such as an answered question. */
export function sightOf(call: string): Sight | null {
  const chat = chatOf();
  return chat == null || flight != null || isStill() ? null : look(chat, call);
}

/** Closes the gap that it left. Returns whether a settle ran (and will emit LANDED). */
export function settle(call: string, sight: Sight): boolean {
  const chat = chatOf();
  if (chat == null || flight != null) return false;
  startTraveling(chat);
  const trip = { call, inside: false, change: () => undefined };
  run(chat, trip, sight, { opened: null, closed: [], under: null, way: course() });
  return true;
}

/** Draws everything on its way from how it was seen to how the page is laid out now. */
function run(
  { view, scroller, content, band }: Chat,
  { call, inside }: Trip,
  sight: Sight,
  {
    opened,
    closed,
    under,
    way,
  }: {
    opened: HTMLElement | null;
    closed: HTMLElement[];
    under: HTMLElement | null;
    way: Course;
  },
) {
  const stood = scroller.scrollTop;
  const floor = bottomOf(view);
  const seat = seatOf(content, call);
  const rows = sight.anchor?.isConnected ? below(sight.anchor, content) : [];
  const rest = new Map([...rows, ...shifting()].map((node) => [node, topOf(node)]));
  const feet = shifting('edge').map((node) => [node, bottomOf(node)] as const);
  /** The cards with a new place, and those that were still on their way to the one they have. */
  const bound = cards().flatMap((card) => {
    const [from, to] = [sight.stands.get(card), standOf(card)];
    if (from == null || to?.home == null) return [];
    if (from.home === to.home && !sight.flying.has(card)) return [];
    return [{ card, from, to, home: to.home, tall: heightOf(card) }];
  });

  /* What closes stays laid out until it is closed, so nothing on its way is cut off: the place in
     the call, a fold, and the part of the chat a card comes back over. */
  const stands: HTMLElement[] = [];
  const keepOpen = (into: HTMLElement, height: number) => {
    const node = document.createElement('div');
    node.style.height = `${height}px`;
    node.setAttribute('aria-hidden', 'true');
    into.append(node);
    stands.push(node);
    return node;
  };
  const plain = content.offsetHeight;
  if (!inside && sight.room > 0 && seat != null) {
    keepOpen(seat.querySelector<HTMLElement>('[data-seat-room]') ?? seat, sight.room);
  }
  const held = inside ? [] : [...closed, ...(seat == null ? [] : [seat])];
  held.forEach((node) => node.setAttribute('data-held', ''));
  const covered = Math.max(0, sight.floor - floor);
  /** What was added to it goes again, and the chat ends where it ended before that. The part a card
   *  comes back over is added to what is seen of the chat as well. */
  setArriving(scroller, Math.max(scroller.clientHeight, plain) + covered);
  if (covered > 0) {
    const { paddingBottom } = getComputedStyle(content);
    view.style.marginBottom = `${-covered}px`;
    content.style.paddingBottom = `${parseFloat(paddingBottom) + covered}px`;
  }
  scroller.scrollTop = stood;
  /* The rows of a card slide past the edges of their list, whose lower edge goes on fading them. A
     list that is scrolled would lose its place, and keeps its edges. */
  const lists = Array.from(
    document.querySelectorAll<HTMLElement>('[data-requests-part="list"]'),
  ).filter((list) => list.scrollTop === 0);
  lists.forEach((list) => {
    const isLonger = list.scrollHeight - list.clientHeight > SPILL;
    list.setAttribute('data-loose', isLonger ? 'more' : '');
  });

  const moved = sight.content - topOf(content);
  const between = (node: HTMLElement, by: number, draw: Leg['draw']) => {
    const [before, after, here] = [sight.tops.get(node), rest.get(node), topOf(node)];
    if (before == null || after == null) return undefined;
    return leg(node, before - here - by, after - here, draw);
  };
  const lower = bottomOf(view);
  /* A question that joins the field brings the box of both along, and until then the field has its
     own. Without a question on its way the box itself gets taller or lower. */
  const host = hostOf();
  const line = lineOf(host);
  const crosses = bound.some(({ from, to }) => isDock(from.home) || isDock(to.home));
  const lineBy = line == null || sight.line == null ? 0 : sight.line - topOf(line);
  if (crosses) {
    host?.setAttribute('data-crossing', '');
    if (under != null && host != null) {
      host.append(under);
      stands.push(under);
      if (line != null) line.style.top = `${lineBy}px`;
    }
  }
  const floorLeg = leg(view, lower - sight.floor, lower - floor, cut);
  const panel = opened ?? closed[0];
  const tall = heightOf(panel ?? null);
  const foldLeg = panel && leg(panel, sight.fold ?? (inside ? tall : 0), inside ? 0 : tall, cut);
  const legs = [
    leg(content, moved, 0, slide),
    ...rows.map((node) => between(node, moved, slide)),
    ...shifting().map((node) =>
      between(node, 0, node.dataset.shift === 'edge' ? upperLine : slide),
    ),
    ...feet.map(([node, after]) => {
      const [before, here] = [sight.feet.get(node), bottomOf(node)];
      return before == null ? undefined : leg(node, before - here, after - here, lowerLine);
    }),
    line != null && !crosses ? leg(line, lineBy, 0, upperLine) : undefined,
    floorLeg,
    foldLeg,
  ];

  const { duration, easing } = way;
  const options: KeyframeAnimationOptions = { duration, easing, fill: 'both' };
  const go = (one: Leg) => {
    if (one.draw === slide) one.node.setAttribute('data-travel-slide', '');
    return { leg: one, motion: one.node.animate([one.draw(one.from), one.draw(one.to)], options) };
  };
  const motions: Flight['motions'] = legs.flatMap((one) => (one == null ? [] : go(one)));

  /* The cards go above everything, in layers at the lower corner of the message field: that keeps
     its place whatever is written in it. */
  const movers = bound.map(({ card, from, to, home, tall: height }): Mover => {
    const layer = document.createElement('div');
    const docks = isDock(home);
    const crossing = docks || isDock(from.home);
    let depth = '';
    if (crossing) depth = docks ? 'under' : 'over';
    layer.setAttribute('data-travel-layer', depth);
    ((crossing ? host : null) ?? band ?? document.body).append(layer);
    if (docks) layer.style.setProperty('--below', `${heightOf(fieldOf(host))}px`);
    place(card, layer);
    const berth = keepOpen(home, height);
    const origin = layer.getBoundingClientRect();
    /* The height is given as well: a line that breaks on the way must not make the card jump. */
    const at = ({ rect, go: share, dock }: Stand) =>
      custom({
        transform: `translate(${rect.left - origin.left}px, ${rect.top - origin.top}px)`,
        width: `${rect.width}px`,
        height: `${rect.height}px`,
        '--go': share,
        '--dock': dock,
      });
    motions.push({ motion: card.animate([at(from), at(to)], options) });
    const holder = (docks ? host : null) ?? card;
    carry(holder, from.held, options).forEach((motion) => motions.push({ motion }));
    return { card, home, layer, berth, aimed: restingTop(berth) - origin.top, drift: 0 };
  });

  const cleanLayout = () => {
    held.forEach((node) => node.removeAttribute('data-held'));
    lists.forEach((list) => list.removeAttribute('data-loose'));
    if (covered > 0) {
      view.style.marginBottom = '';
      content.style.paddingBottom = '';
    }
    stands.forEach((node) => node.remove());
    host?.removeAttribute('data-crossing');
    line?.style.removeProperty('top');
  };

  if (motions.length === 0) {
    setArriving(null);
    cleanLayout();
    scroller.scrollTop = stood;
    void content.offsetHeight;
    endTraveling();
    document.dispatchEvent(new Event(LANDED));
    return;
  }

  /** A scroll, or text that arrives above it, puts its place somewhere else meanwhile. The nearer the
   *  card is, the more of that it goes along with, so it lands where its place is by then. */
  const follow = (share: number) =>
    movers.forEach((mover) => {
      const { home, layer, berth, aimed } = mover;
      /** The layer stands on the box it joins, and goes where that goes. */
      if (isDock(home)) return;
      const origin = topOf(layer) - mover.drift;
      mover.drift = (restingTop(berth) - origin - aimed) * share;
      layer.style.transform = mover.drift === 0 ? '' : `translateY(${mover.drift}px)`;
    });

  /** What arrives in the chat meanwhile goes along with what it stands under. */
  const arrivals = new MutationObserver(() => {
    const lead = motions.find((one) => one.leg != null && rows.includes(one.leg.node));
    if (lead?.leg == null || sight.anchor == null) return;
    for (const node of below(sight.anchor, content)) {
      if (sight.tops.has(node)) continue;
      sight.tops.set(node, 0);
      const joined = go({ ...lead.leg, node });
      joined.motion.currentTime = lead.motion.currentTime;
      motions.push(joined);
    }
  });
  arrivals.observe(content, { childList: true, subtree: true });

  const yielding = aside(movers.map(({ card }) => card));

  let frame = 0;
  const step = () => {
    if (flight !== own) return;
    /* The last frame is drawn at home: text in a layer is smoothed another way, and that would
       show for a moment before the timer ends the move. */
    if (motions[0]?.motion.playState === 'finished') {
      stop();
      return;
    }
    follow(progressOf(own).share);
    yielding.draw();
    followers.forEach((follower) => follower(call));
    frame = requestAnimationFrame(step);
  };
  const stop = () => {
    if (flight !== own) return;
    flight = null;
    setArriving(null);
    clearTimeout(timer);
    cancelAnimationFrame(frame);
    arrivals.disconnect();
    yielding.end();
    const { scrollTop } = scroller;
    motions.forEach(({ motion, leg: one }) => {
      motion.cancel();
      if (one?.draw === slide) one.node.removeAttribute('data-travel-slide');
    });
    movers.forEach(({ card, home, layer }) => {
      if (home.isConnected && card.parentElement === layer) place(card, home);
      layer.remove();
    });
    cleanLayout();
    scroller.scrollTop = scrollTop;
    /* A fold may take its own time again only once it is laid out at its end. */
    void content.offsetHeight;
    endTraveling();
    document.dispatchEvent(new Event(LANDED));
  };
  const timer = window.setTimeout(stop, duration + 20);
  const own: Flight = {
    call,
    way,
    motions,
    floor: floorLeg,
    fold: foldLeg,
    room: inside ? heightOf(seat) : sight.room,
    movers,
    stop,
  };
  flight = own;
  frame = requestAnimationFrame(step);
}
