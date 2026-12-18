import { Constants } from 'librechat-data-provider';
import type {
  ChatAction,
  ChatDisclosure,
  ChatPanelEvent,
  ChatTurnEnding,
  ChatTurnStart,
  Deliver,
} from './events';
import type { ChatSubmitOptions, ChatSubmitResult, Sender, TurnResult } from './send';
import type { ChatFailureCause } from '../../core/errors/cause';
import type { AskStatus, LoadReply, Run } from './runs';
import type { ComposerDraft } from '../composer/draft';
import type { DraftStorage } from './drafts';
import type { ChatTarget } from './target';
import { isSubmittableMessage } from '../../core/turns/draft';
import { reportListenerError } from '../../core/listeners';
import { createDrafts } from './drafts';
import { sameTarget } from './target';
import { createRuns } from './runs';
import { reported } from './send';

/** What a chat panel shows, for a host drawing its own header or remembering the last chat. */
export type ChatSnapshot = {
  /** `null` until the server has started a new chat's first turn. */
  conversationId: string | null;
  /** `null` until the chat has a title of its own. */
  title: string | null;
  /** What the next turn runs against, even when it is unavailable. */
  target: ChatTarget | null;
  /**
   * `none`: nothing is chosen and there is no default. `resolving`: the saved chat's target or the
   * reader's access to an agent is still being read, which a chat that failed to open never
   * finishes. `unavailable`: the agent is gone or no longer
   * shared, and nothing is sent until another target is chosen.
   */
  targetStatus: 'none' | 'resolving' | 'ready' | 'unavailable';
  /** `loading` covers opening a chat, and reading the saved messages again after a reply. */
  status: 'loading' | 'ready' | 'running' | 'paused' | 'failed';
  /** Why a chat failed to open. */
  error: 'not_found' | 'unavailable' | null;
  /** There while the last thing that failed, a load or a turn, did so because the reader is signed
   *  out or has reached a limit. The next try takes it away. */
  cause?: ChatFailureCause;
};

/**
 * What came of `ChatController.open`, for the chat it was asked for. `not_found`: it does not exist,
 * or not for this reader. `unavailable`: it could not be read now, and can be opened again.
 * `superseded`: another chat was opened first. `closed`: the account changed first.
 */
export type ChatOpenResult =
  | { opened: true; conversationId: string | null }
  | {
      opened: false;
      conversationId: string;
      code: 'not_found' | 'unavailable' | 'superseded' | 'closed';
      cause?: ChatFailureCause;
    };

/**
 * One panel's chat, held by the host and passed to `ChatPanel` as `chat`. It outlives the panel: a
 * panel mounted again opens the chat the last one showed. Create one per signed-in session.
 */
export type ChatController = {
  getSnapshot(): ChatSnapshot;
  /** Calls `listener` after each change of the snapshot; returns the unsubscribe. */
  subscribe(listener: () => void): () => void;
  /** Opens a saved chat; `null` starts a fresh one, even from a fresh one. It settles once a panel
   *  has loaded the chat, or it is clear that none will, and never rejects. */
  open(conversationId: string | null): Promise<ChatOpenResult>;
  /** Chooses what the next turn runs against, here and in later new chats; `null` goes back to the
   *  default target. */
  select(target: ChatTarget | null): void;
  /**
   * Sends one turn, and settles once the server runs it or it is clear that it will not. It waits
   * for a panel and for the chat to load, but never behind a running turn. It always resolves, and
   * leaves the reader's unsent text alone.
   */
  send(text: string, options?: ChatSubmitOptions): Promise<ChatSubmitResult>;
  /** Puts text in the composer, in place of what is there, for the reader to send or change. */
  setDraft(text: string): void;
  /** Focuses the composer, as soon as a panel shows it. */
  focus(): void;
};

export type ChatControllerOptions = {
  /** The saved chat to open first. Absent: a new chat. */
  conversationId?: string | null;
  /** Where a new chat goes when nothing else is chosen, or the choice is unavailable. */
  defaultTarget?: ChatTarget;
  /** A remembered choice, used for new chats while it is available. */
  target?: ChatTarget;
  /** Where each chat's unsent text is kept, such as `sessionStorage`. Absent: only the open chat's,
   *  in memory. */
  drafts?: DraftStorage;
};

/** What a panel draws: the snapshot, and which transcript is mounted for it. */
export type ChatView = {
  snapshot: ChatSnapshot;
  /**
   * The transcript on screen. It keeps its `key` when a new chat is given an id, so a running reply
   * is never remounted; `id` is the conversation it was opened on.
   */
  seat: { key: number; id: string | null };
  /** Whether the target is a choice made in this chat, which a rerun of any reply follows too. */
  picked: boolean;
  /** What the chat last ran against, which a paused run continues on whatever is chosen since. */
  stored: ChatTarget | null | undefined;
  /** Whether the composer is to take the focus when it can. */
  focus: boolean;
};

/** What the transcript on screen is doing. */
export type ChatPhase = Pick<ChatSnapshot, 'status' | 'error' | 'cause'>;

/**
 * One mounted panel's side of a controller. While a newer panel is attached to the same
 * controller, this one keeps what it shows and its calls change nothing.
 */
export type ChatLink = {
  /** Takes the controller over and delivers its events; returns the release. */
  attach(deliver: Deliver): () => void;
  /** How this panel reads what became of a reply nobody follows any more; nothing to not read it. */
  watch(ask: AskStatus | undefined, load?: LoadReply): void;
  getView(): ChatView;
  subscribe(listener: () => void): () => void;
  /** The reader opened a chat, or started a new one. */
  open(conversationId: string | null): void;
  /** The server branched `from` into a new chat, which opens unless the reader has moved on. */
  fork(conversationId: string, from: string): void;
  /** The reader did something in the open chat that sends no turn. */
  note(event: ChatAction | ChatDisclosure): void;
  /** The reader chose a target; `known` when it came from the list of agents they can use. */
  select(target: ChatTarget, known: boolean): void;
  /** A turn of this conversation runs on the server. A new chat's first one gives it this id;
   *  `target` is absent for a turn another client started. */
  start(conversationId: string, target?: ChatTarget, turnId?: string): void;
  /** The transcript sends a turn to the server. */
  send(turn: Outgoing, key: number): void;
  /** What the server stores for a saved chat. */
  describe(
    conversationId: string,
    stored: { title?: string | null; target?: ChatTarget | null },
  ): void;
  /** Whether the reader can use an agent. */
  judge(agentId: string, usable: boolean): void;
  /** What the transcript mounted for the seat `key` is doing. */
  report(phase: ChatPhase, key: number): void;
  /** The transcript is gone while its panel stays: the next one opens the chat from the server. */
  leave(): void;
  /** What came of the turn the transcript sent last, as soon as that is known. `named` is what the
   *  server called the turn, and the error it refused it with. */
  settle(result: TurnResult, key: number, named?: Pick<ChatTurnStart, 'turnId' | 'code'>): void;
  /** The transcript follows a reply. */
  follow(turnId: string): void;
  /** It no longer does; `over` when the server said nothing runs. */
  lose(run: Run, over?: boolean): void;
  /** A reply it followed ended. */
  end(ending: ChatTurnEnding): void;
  /** The open chat's unsent text. */
  draft: ComposerDraft;
  /** Stores the unsent text now, as when the page may be closing. */
  flush(): void;
  /** A control that had the focus is gone, so the composer is to take it. */
  focus(): void;
  /** The composer took the focus. */
  focused(): void;
  /** Offers the transcript on screen for the host's sends; returns the withdrawal. */
  serve(sender: Sender): () => void;
};

/** A turn on its way to the server. */
export type Outgoing = Pick<ChatTurnStart, 'trigger' | 'target' | 'replacesId'>;

type State = {
  /** The account the state belongs to, once a panel has attached. */
  session: string | undefined;
  seat: ChatView['seat'];
  conversationId: string | null;
  title: string | null;
  /** The choice made in this chat; `null` is the default target, `undefined` is none. */
  pick: ChatTarget | null | undefined;
  /** The choice a new chat starts on. */
  choice: ChatTarget | null | undefined;
  /** What the open chat last ran against: `null` when it names none, `undefined` until read. */
  stored: ChatTarget | null | undefined;
  usable: ReadonlyMap<string, boolean>;
  phase: ChatPhase;
  focus: boolean;
};

/** A turn the host asked for. */
type Command = {
  text: string;
  /** The target it names, if any: it goes nowhere else. */
  target?: ChatTarget;
  settle: (result: ChatSubmitResult) => void;
  /** The panel it was handed to, after which it is never handed to another. */
  by?: Attachment;
};

/** The turn on its way to the server, and the panel and seat it left from. */
type Sending = Outgoing &
  Pick<ChatTurnStart, 'origin' | 'draft' | 'turnId'> & { by: Attachment; key: number };

type Attachment = {
  deliver: Deliver;
  ask?: AskStatus;
  load?: LoadReply;
  /** What this panel showed when a newer one took the controller over. */
  held?: ChatView;
  /** What this panel's transcript last reported, and for which seat. */
  last?: { key: number; phase: ChatPhase };
  sender?: Sender;
};

/** A chat the host asked for and has not heard about. */
type Opening = { id: string; settle: (result: ChatOpenResult) => void };

type Driver = { link(session: string): ChatLink };

const drivers = new WeakMap<ChatController, Driver>();
/** Seats are counted across controllers, so a panel given another one mounts a new transcript. */
let seats = 0;
const seat = (id: string | null): ChatView['seat'] => ({ key: ++seats, id });
const READY: ChatPhase = { status: 'ready', error: null };
const LOADING: ChatPhase = { status: 'loading', error: null };
/** How long two panels may overlap, as during a transition, before it is a mistake. */
const OVERLAP_MS = 2000;
const UNCONFIRMED: ChatSubmitResult = { accepted: false, code: 'unconfirmed' };

/** An absent id in any of the ways a host may store one. */
const normalize = (id: string | null | undefined): string | null =>
  id && id !== Constants.NEW_CONVO ? id : null;

const phaseOf = (id: string | null): ChatPhase => (id === null ? READY : LOADING);

/**
 * The target of the next turn. A new chat falls back to the default when its choice is gone, since
 * that was only a preference; a saved chat never changes agents without the reader.
 */
function resolve(
  { conversationId, pick, choice, stored, usable }: State,
  fallback: ChatTarget | undefined,
): Pick<ChatSnapshot, 'target' | 'targetStatus'> & { fell: boolean } {
  const gone = (target: ChatTarget) =>
    target.agentId != null && usable.get(target.agentId) === false;
  let wanted = fallback ?? null;
  if (pick !== undefined) {
    wanted = pick ?? wanted;
  } else if (conversationId === null) {
    wanted = choice ?? wanted;
  } else if (stored === undefined) {
    return { target: null, targetStatus: 'resolving', fell: false };
  } else {
    wanted = stored ?? wanted;
  }
  const fell =
    conversationId === null &&
    wanted !== null &&
    gone(wanted) &&
    fallback != null &&
    !sameTarget(wanted, fallback);
  const target = fell && fallback ? fallback : wanted;
  if (target === null) {
    return { target, targetStatus: 'none', fell };
  }
  if (gone(target)) {
    return { target, targetStatus: 'unavailable', fell };
  }
  const checked = target.agentId == null || usable.has(target.agentId);
  return { target, targetStatus: checked ? 'ready' : 'resolving', fell };
}

/**
 * Creates the controller of one chat panel. It reads nothing and sends nothing until a panel
 * attaches, so it is safe to call while rendering or on a server.
 */
export function createChatController({
  conversationId,
  defaultTarget,
  target: remembered,
  drafts: storage,
}: ChatControllerOptions = {}): ChatController {
  const first = normalize(conversationId);
  const listeners = new Set<() => void>();
  const attachments: Attachment[] = [];
  const newest = (): Attachment | undefined => attachments[attachments.length - 1];
  let queue: ChatPanelEvent[] = [];
  let draining = false;
  let overlap: ReturnType<typeof setTimeout> | undefined;
  let warned = false;
  let openings: Opening[] = [];
  const drafts = createDrafts(storage);
  let command: Command | undefined;
  let sending: Sending | undefined;
  let state: State = {
    session: undefined,
    seat: seat(first),
    conversationId: first,
    title: null,
    pick: undefined,
    choice: remembered,
    stored: undefined,
    usable: new Map(),
    phase: phaseOf(first),
    focus: false,
  };
  if (first !== null) {
    queue.push({
      type: 'conversation',
      reason: 'opened',
      conversationId: first,
      previousId: null,
      origin: 'host',
    });
  }

  const draw = (from: State, previous?: ChatView): ChatView => {
    const { target, targetStatus } = resolve(from, defaultTarget);
    const snapshot: ChatSnapshot = {
      conversationId: from.conversationId,
      title: from.title,
      target,
      targetStatus,
      ...from.phase,
    };
    const held = previous?.snapshot;
    const same =
      held != null &&
      held.conversationId === snapshot.conversationId &&
      held.title === snapshot.title &&
      sameTarget(held.target, snapshot.target) &&
      held.targetStatus === snapshot.targetStatus &&
      held.status === snapshot.status &&
      held.error === snapshot.error &&
      held.cause === snapshot.cause;
    const picked = from.pick !== undefined;
    if (
      same &&
      previous?.seat === from.seat &&
      previous.picked === picked &&
      previous.stored === from.stored &&
      previous.focus === from.focus
    ) {
      return previous;
    }
    const { seat, stored, focus } = from;
    return { snapshot: same ? held : snapshot, seat, picked, stored, focus };
  };
  let view = draw(state);

  const drain = () => {
    if (draining) {
      return;
    }
    draining = true;
    for (let current = newest(); current && queue.length > 0; current = newest()) {
      const event = queue.shift();
      if (event) {
        try {
          current.deliver(event);
        } catch (error) {
          reportListenerError(error);
        }
      }
    }
    draining = false;
  };
  /** Events wait for a panel, and for the change they describe to be on screen. */
  const deliverSoon = () => {
    if (queue.length > 0 && attachments.length > 0) {
      queueMicrotask(drain);
    }
  };

  const tell = (event: ChatPanelEvent) => {
    queue.push(event);
    deliverSoon();
  };
  const runs = createRuns(tell);

  /** Tells what came of the turn on its way to the server: once for each. */
  const conclude = (
    result: ChatSubmitResult,
    { turnId, code }: Pick<ChatTurnStart, 'turnId' | 'code'> = {},
  ) => {
    if (!sending) {
      return;
    }
    const { by: _by, key: _key, turnId: started, ...turn } = sending;
    sending = undefined;
    const sent = { type: 'turn' as const, ...turn, turnId: turnId ?? started };
    if (result.accepted) {
      tell({ ...sent, phase: 'accepted', conversationId: result.conversationId });
      return;
    }
    const { conversationId } = state;
    if (result.code === 'unconfirmed') {
      tell({ ...sent, phase: 'unconfirmed', conversationId });
      return;
    }
    const { cause } = result;
    const reason = result.code === 'refused' ? code : result.code;
    tell({
      ...sent,
      phase: 'refused',
      conversationId,
      code: reason,
      ...(cause && { cause }),
    });
  };

  /** Answers the host about the chats it opened, as far as the state now says. */
  const answer = () => {
    const { conversationId: open, phase } = state;
    const { cause } = phase;
    const waiting = openings;
    openings = waiting.filter(({ id }) => id === open && phase.status === 'loading');
    for (const { id, settle } of waiting) {
      if (id !== open) {
        settle({ opened: false, conversationId: id, code: 'superseded' });
      } else if (phase.status === 'failed') {
        settle({
          opened: false,
          conversationId: id,
          code: phase.error ?? 'unavailable',
          ...(cause && { cause }),
        });
      } else if (phase.status !== 'loading') {
        settle({ opened: true, conversationId: id });
      }
    }
  };

  const commit = (next: Partial<State>, ...events: ChatPanelEvent[]) => {
    state = { ...state, ...next };
    queue.push(...events);
    const previous = view;
    view = draw(state, previous);
    if (view !== previous) {
      for (const listener of listeners) {
        try {
          listener();
        } catch (error) {
          reportListenerError(error);
        }
      }
    }
    deliverSoon();
    answer();
    advance();
  };

  const finish = (result: ChatSubmitResult) => {
    const done = command;
    command = undefined;
    done?.settle(result);
  };

  /** A transcript went before the server answered the turn it sent: nothing will tell what came of
   *  it, so its text is the reader's again. */
  const abandon = (panel: Attachment, drove: boolean) => {
    if (sending?.by === panel) {
      conclude(UNCONFIRMED);
    }
    if (command?.by === panel) {
      finish(UNCONFIRMED);
    }
    if (drove) {
      drafts.release();
    }
    drafts.flush();
  };

  /** Hands a waiting turn to the transcript on screen, once the chat it is for is there. */
  function advance() {
    const { target, targetStatus, status, cause } = view.snapshot;
    const panel = newest();
    if (!command || command.by || !panel || status === 'loading') {
      return;
    }
    if (status === 'failed') {
      finish({ accepted: false, code: 'load_failed', ...(cause && { cause }) });
    } else if (status !== 'ready') {
      finish({ accepted: false, code: 'busy' });
    } else if (
      command.target &&
      targetStatus !== 'resolving' &&
      !sameTarget(command.target, target)
    ) {
      /* A new chat falls back to the default when an agent is gone, and the turn must not. */
      finish({ accepted: false, code: 'target_unavailable' });
    } else if (targetStatus === 'none') {
      finish({ accepted: false, code: 'no_target' });
    } else if (targetStatus === 'unavailable') {
      finish({ accepted: false, code: 'target_unavailable' });
    } else if (targetStatus === 'ready' && panel.sender) {
      const waiting = command;
      const { sender } = panel;
      /* React mounts a panel twice in Strict Mode, and draws a new target after it is chosen: the
         turn goes out once what was offered here still stands. */
      queueMicrotask(() => {
        const stands =
          newest() === panel && panel.sender === sender && view.snapshot.status === 'ready';
        if (
          command !== waiting ||
          waiting.by ||
          !stands ||
          sender.seat !== state.seat.key ||
          !sameTarget(sender.target, view.snapshot.target) ||
          !sameTarget(target, view.snapshot.target)
        ) {
          return;
        }
        waiting.by = panel;
        const settle = (result: ChatSubmitResult) => {
          if (command === waiting) {
            finish(result);
          }
        };
        void sender.run(waiting.text).then(settle, () => settle(UNCONFIRMED));
      });
    }
  }

  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const open = (
    requested: string | null,
    origin: 'user' | 'host',
    reason: 'opened' | 'forked' = 'opened',
  ) => {
    const id = normalize(requested);
    const previousId = state.conversationId;
    if (id !== null && id === previousId && state.phase.status !== 'failed') {
      return;
    }
    conclude(UNCONFIRMED);
    finish(command?.by ? UNCONFIRMED : { accepted: false, code: 'superseded' });
    drafts.open(id);
    commit(
      {
        seat: seat(id),
        conversationId: id,
        title: null,
        pick: undefined,
        stored: undefined,
        phase: phaseOf(id),
      },
      {
        type: 'conversation',
        reason: id === null ? 'cleared' : reason,
        conversationId: id,
        previousId,
        origin,
      },
    );
  };

  const select = (target: ChatTarget | null, origin: 'user' | 'host', known = false) => {
    const usable = new Map(state.usable);
    if (target?.agentId != null) {
      /* A fresh choice is checked again: access may have come back. */
      if (known) {
        usable.set(target.agentId, true);
      } else if (usable.get(target.agentId) === false) {
        usable.delete(target.agentId);
      }
    }
    const next = { pick: target, choice: target, usable };
    const before = resolve(state, defaultTarget).target;
    const after = resolve({ ...state, ...next }, defaultTarget).target;
    const changed = !sameTarget(before, after) || !sameTarget(state.choice ?? null, target ?? null);
    if (changed) {
      commit(next, { type: 'target', target: after, reason: origin });
    } else {
      commit(next);
    }
  };

  /**
   * A transcript that learned its id while mounted cannot be mounted again on the empty chat it was
   * opened on: whichever panel draws the chat next opens it from the server.
   */
  const reseat = (): Partial<State> =>
    state.conversationId !== null && state.seat.id !== state.conversationId
      ? { seat: seat(state.conversationId) }
      : {};

  /** Another account's chat and choices never reach this one; the default target is the host's. */
  const blank = (session: string): State => ({
    session,
    seat: seat(null),
    conversationId: null,
    title: null,
    pick: undefined,
    choice: undefined,
    stored: undefined,
    usable: new Map(),
    phase: READY,
    focus: false,
  });

  const warn = () => {
    warned = true;
    console.warn(
      'Two mounted ChatPanels share one chat controller. Only the newest one follows it; create a controller for each panel.',
    );
  };

  const link = (session: string): ChatLink => {
    let own: Attachment | undefined;
    let foreign: ChatView | undefined;
    /** This panel, where several follow the same reply. */
    const panel = {};
    const current = () => own !== undefined && newest() === own;
    return {
      subscribe,
      attach(deliver) {
        const attachment: Attachment = { deliver };
        const above = newest();
        if (above) {
          above.held = view;
          if (!warned) {
            clearTimeout(overlap);
            overlap = setTimeout(warn, OVERLAP_MS);
          }
        }
        own = attachment;
        attachments.push(attachment);
        if (state.session !== undefined && state.session !== session) {
          queue = [];
          sending = undefined;
          runs.forget();
          for (const { id, settle } of openings) {
            settle({ opened: false, conversationId: id, code: 'closed' });
          }
          openings = [];
          finish({ accepted: false, code: 'closed' });
          drafts.forget();
          commit(blank(session));
        } else {
          /* The older panel keeps the transcript that learned the chat's id; this one opens it. */
          const moved = above ? reseat() : {};
          commit({ session, ...moved, ...(moved.seat && { phase: LOADING }) });
        }
        drafts.attach(session, state.conversationId);
        runs.use(undefined);
        return () => {
          const index = attachments.indexOf(attachment);
          if (index < 0) {
            return;
          }
          const drove = index === attachments.length - 1;
          attachments.splice(index, 1);
          runs.use(newest()?.ask, newest()?.load);
          abandon(attachment, drove);
          if (attachments.length < 2) {
            clearTimeout(overlap);
          }
          if (own === attachment) {
            own = undefined;
          }
          if (!drove) {
            return;
          }
          const heir = newest();
          const moved = reseat();
          const key = moved.seat?.key ?? state.seat.key;
          const phase = heir?.last?.key === key ? heir.last.phase : phaseOf(state.conversationId);
          if (heir) {
            heir.held = undefined;
          }
          commit({ ...moved, phase });
        };
      },
      getView() {
        if (own) {
          return own.held ?? view;
        }
        if (state.session === undefined || state.session === session) {
          return view;
        }
        foreign ??= draw(blank(session));
        return foreign;
      },
      open(id) {
        if (current()) {
          open(id, 'user');
        }
      },
      fork(id, from) {
        if (current() && state.conversationId === from) {
          open(id, 'user', 'forked');
          /* The button that had the focus went with the chat it was in. */
          commit({ focus: true });
        }
      },
      note(event) {
        if (current()) {
          tell(event);
        }
      },
      select(target, known) {
        if (current()) {
          select(target, 'user', known);
        }
      },
      start(id, ran, turnId) {
        if (!current()) {
          return;
        }
        if (state.conversationId !== null) {
          if (state.conversationId === id && ran && !sameTarget(state.stored, ran)) {
            commit({ stored: ran });
          }
          return;
        }
        /* The turn already runs on this target, which the chat now keeps. A choice that fell back
           was never this chat's. */
        const { target, fell } = resolve(state, defaultTarget);
        commit(
          { conversationId: id, stored: ran ?? target, ...(fell && { pick: undefined }) },
          {
            type: 'conversation',
            reason: 'created',
            conversationId: id,
            previousId: null,
            origin: command?.by ? 'host' : 'user',
            turnId,
          },
        );
        drafts.rename(id);
      },
      describe(id, { title, target }) {
        if (!current() || state.conversationId !== id) {
          return;
        }
        commit({
          ...(title !== undefined && { title }),
          ...(target !== undefined && state.stored === undefined && { stored: target }),
        });
      },
      judge(agentId, usable) {
        if (!current() || state.usable.get(agentId) === usable) {
          return;
        }
        const next = { usable: new Map(state.usable).set(agentId, usable) };
        const after = resolve({ ...state, ...next }, defaultTarget);
        if (after.fell && !resolve(state, defaultTarget).fell) {
          commit(next, { type: 'target', target: after.target, reason: 'fallback' });
        } else {
          commit(next);
        }
      },
      report(phase, key) {
        if (!own) {
          return;
        }
        own.last = { key, phase };
        /* The transcript of the last chat can still speak before the next one takes its place. */
        if (current() && key === state.seat.key) {
          commit({ phase });
        }
      },
      leave() {
        if (own && current()) {
          abandon(own, true);
          commit({ ...reseat(), phase: phaseOf(state.conversationId) });
        }
      },
      send(turn, key) {
        if (!own || !current() || key !== state.seat.key) {
          return;
        }
        const origin = command?.by === own ? 'host' : 'user';
        const draft = origin === 'host' ? 'set' : drafts.source();
        sending = { ...turn, origin, ...(turn.trigger === 'send' && { draft }), by: own, key };
      },
      watch(ask, load) {
        if (!own) {
          return;
        }
        own.ask = ask;
        own.load = load;
        if (current()) {
          runs.use(ask, load);
        }
      },
      follow(turnId) {
        /* A chat left before the turn is known to run still says which turn that was. */
        if (own && sending?.by === own) {
          sending.turnId ??= turnId;
        }
        runs.follow(turnId, panel);
      },
      lose(run, over) {
        /* The last account's transcript can go after the next one's panel has come. */
        if (state.session === session) {
          runs.lose(run, panel, over);
        }
      },
      end(ending) {
        if (state.session === session) {
          runs.end(ending);
        }
      },
      settle(result, key, named) {
        if (sending?.key === key && sending.by === own) {
          conclude(reported(result), named);
        }
        /* The last chat's transcript can still hear of its turn after another chat opened. */
        if (key !== state.seat.key) {
          return;
        }
        /* Text of a turn the server took is kept, out of the field, until it is known to run. */
        if (current() && (result.accepted || result.code !== 'taken')) {
          drafts.settle(result.accepted);
        }
        if (command?.by && command.by === own) {
          finish(reported(result));
        }
      },
      draft: drafts,
      flush: drafts.flush,
      focus() {
        if (current()) {
          commit({ focus: true });
        }
      },
      focused() {
        if (current()) {
          commit({ focus: false });
        }
      },
      serve(sender) {
        const attachment = own;
        if (!attachment) {
          return () => undefined;
        }
        attachment.sender = sender;
        advance();
        return () => {
          if (attachment.sender === sender) {
            attachment.sender = undefined;
          }
        };
      },
    };
  };

  function send(text: string, { conversationId: wanted, target }: ChatSubmitOptions = {}) {
    const refuse = (code: Exclude<ChatSubmitResult, { accepted: true }>['code']) =>
      Promise.resolve<ChatSubmitResult>({ accepted: false, code });
    if (!isSubmittableMessage(text)) {
      return refuse('empty');
    }
    const id = wanted === undefined ? state.conversationId : normalize(wanted);
    const { status } = state.phase;
    const fresh = wanted !== undefined && id === null && status !== 'ready';
    if (id !== state.conversationId || fresh || (wanted !== undefined && status === 'failed')) {
      open(id, 'host');
    } else if (command || status === 'running' || status === 'paused') {
      return refuse('busy');
    }
    if (target) {
      select(target, 'host');
    }
    return new Promise<ChatSubmitResult>((settle) => {
      command = { text, target, settle };
      advance();
    });
  }

  const controller: ChatController = {
    getSnapshot: () => view.snapshot,
    /* A panel follows more than the snapshot; a host hears only of what it can read. */
    subscribe(listener) {
      let seen = view.snapshot;
      return subscribe(() => {
        if (view.snapshot !== seen) {
          seen = view.snapshot;
          listener();
        }
      });
    },
    open(requested) {
      const id = normalize(requested);
      open(id, 'host');
      if (id === null) {
        return Promise.resolve({ opened: true, conversationId: null });
      }
      return new Promise((settle) => {
        openings.push({ id, settle });
        answer();
      });
    },
    select: (target) => select(target, 'host'),
    send,
    setDraft: drafts.prefill,
    focus: () => commit({ focus: true }),
  };
  drivers.set(controller, { link });
  return controller;
}

/** Connects one panel, for one account, to the controller its host made. */
export function linkChat(controller: ChatController, session: string): ChatLink {
  const driver = drivers.get(controller);
  if (!driver) {
    throw new Error('`chat` must be a controller made by `createChatController`');
  }
  return driver.link(session);
}
