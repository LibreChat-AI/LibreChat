import { randomUUID } from 'node:crypto';
import { logger } from '@librechat/data-schemas';
import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as wait } from 'node:timers/promises';
import { SdkError, SdkErrorCode, isInputRequiredResult } from '@modelcontextprotocol/client';
import type {
  InputRequiredResult,
  RequestOptions,
  ElicitResult,
  InputRequest,
} from '@modelcontextprotocol/client';
import type { ToolInputAnswer } from 'librechat-data-provider';
import type { FlowLease, FlowStateManager } from '~/flow/manager';
import type { TextKey } from '~/protection/private/crypto';
import type { MCPKeepAccess } from './questions';
import type { MCPResult } from './requests';
import { createPrivateTextCipher, isTextKey } from '~/protection/private/crypto';
import { getSafeErrorMetadata } from '~/utils/errors';
import { getShutdownSignal } from '~/app/shutdown';
import { toAnswerParams } from './questions';

/**
 * A server of an older revision asks the person while its call stays open. The run pauses as it
 * does for a newer one, and this process keeps the call. What the run stores as the server's state
 * is only the name of the call here, and the answer finds it by that name.
 */

type Outcome = MCPResult<'tools/call'> | InputRequiredResult;
type Send = (
  options: Pick<RequestOptions, 'signal' | 'timeout' | 'onprogress'>,
) => Promise<Outcome>;
type Question = Extract<InputRequest, { method: 'elicitation/create' }>;

/** What travels to the process that took the answer: what the call came to, or why it ended. */
type Message = { outcome: Outcome } | { error: string };

export type KeptCallFlows = Pick<
  FlowStateManager<string>,
  'initFlow' | 'completeFlow' | 'getFlowState' | 'deleteFlow'
>;
type Leases = Pick<FlowStateManager, 'acquireLease'>;

/** Whom a call belongs to. Only the same call of the same person gets back to it. */
export interface CallOwner {
  tenantId?: string;
  userId: string;
  serverName: string;
  toolName: string;
  callId: string;
}

interface Shared {
  owner: CallOwner;
  /** Where the processes meet, and the key for what they leave there. */
  flows?: KeptCallFlows;
  key?: TextKey;
}

export interface KeptCallOptions extends Shared {
  /** The connection it runs on. */
  connection: object;
  access: MCPKeepAccess;
  leases: Leases;
  /** How long the server may stay silent, and take in all. A question stops both. */
  timeoutMs: number;
  maxTimeoutMs: number;
  /** Holds the connection open, and gives back what lets go of it. */
  hold: () => () => Promise<void>;
  /** Notes what the person may do now, and gives back a check whether that still holds. */
  watch: () => Promise<() => Promise<boolean>>;
}

const PREFIX = 'librechat-call:';
const NAME = /^librechat-call:([0-9a-f-]{36}):(\d+)$/;
const KEY = 'question';
const CANCEL: ElicitResult = { action: 'cancel' };

const ANSWER = 'mcp_call_answer';
const RESULT = 'mcp_call_result';

/** The longest delay a timer takes. The clock of the call ends it, not the client's own. */
const NEVER = 2 ** 31 - 1;
const LOOK_MS = 1_000;
const CHECK_MS = 5_000;
const LEASE_MS = 60_000;
/** A process that keeps a call takes an answer within one look. */
const TAKEN_MS = 10_000;

/** A kept call that ended before its tool did. It is never sent again by itself. */
export class KeptCallError extends Error {
  constructor(serverName: string, toolName: string, reason: string) {
    super(
      `The call of \`${toolName}\` on the server "${serverName}" ended ${reason}. The tool may ` +
        'have done a part of its work. Do not call it again unless the user asks for it.',
    );
    this.name = 'KeptCallError';
  }
}

const isSame = (one: CallOwner, other: CallOwner): boolean =>
  one.userId === other.userId &&
  one.tenantId === other.tenantId &&
  one.serverName === other.serverName &&
  one.toolName === other.toolName &&
  one.callId === other.callId;

/** One timer for the silence of the server and for the whole call, that can stand still. */
class Clock {
  private timer?: NodeJS.Timeout;
  private since = 0;

  constructor(
    private readonly silence: number,
    private left: number,
    private readonly end: () => void,
  ) {}

  start(): void {
    this.stop();
    this.since = Date.now();
    this.timer = setTimeout(this.end, Math.max(0, Math.min(this.silence, this.left)));
  }

  stop(): void {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.left -= Date.now() - this.since;
  }

  /** The server reported progress. */
  restart(): void {
    if (this.timer) this.start();
  }
}

/** Seals what two processes tell each other about one question of one call. */
function createSeal({ owner, key }: Shared, name: string) {
  if (!isTextKey(key)) return undefined;
  const cipher = createPrivateTextCipher(key);
  const { tenantId = '', userId, serverName, toolName, callId } = owner;
  const bind = (type: string) => [type, name, tenantId, userId, serverName, toolName, callId];
  return {
    seal: (type: string, value: unknown) => cipher.seal(JSON.stringify(value), bind(type)),
    open: (type: string, text: string) => cipher.open(text, bind(type)),
  };
}

/** Waits until the other process wrote its part, or, for `gone`, took what was left for it. */
async function waitFor(
  flows: KeptCallFlows,
  name: string,
  type: string,
  { limit, signal, gone = false }: { limit: number; signal?: AbortSignal; gone?: boolean },
): Promise<{ result?: string } | undefined> {
  const until = Date.now() + limit;
  while (Date.now() < until) {
    await wait(LOOK_MS, undefined, { signal });
    const flow = await flows.getFlowState(name, type);
    if (gone && !flow) return {};
    if (!gone && !flow) return undefined;
    if (!gone && flow?.status === 'COMPLETED') return { result: flow.result };
  }
  return undefined;
}

const kept = new Map<string, KeptCall>();
/** The calls that run on a connection that can answer, for a question that names none of them. */
const running = new WeakMap<object, Set<KeptCall>>();
/** The call whose response the client is reading. */
const current = new AsyncLocalStorage<KeptCall>();

interface Asked {
  question: Question;
  reply: (result: ElicitResult) => void;
}

export class KeptCall {
  private readonly id = randomUUID();
  private readonly controller = new AbortController();
  private readonly clock: Clock;
  private outcome?: Promise<Outcome>;
  private isSettled = false;
  private isEnded = false;
  private reason?: unknown;
  private notes = new Set<string>();
  private report?: RequestOptions['onprogress'];

  private readonly asked: Asked[] = [];
  private wake?: () => void;
  private count = 0;

  /** The question the run waits with, and by which number its answer comes. */
  private shown?: Pick<Asked, 'reply'> & { round: number };
  private round = 0;
  private expiry?: NodeJS.Timeout;
  private listening?: AbortController;

  private keeping?: Promise<boolean>;
  private letGo: (() => unknown)[] = [];

  constructor(private readonly options: KeptCallOptions) {
    const { timeoutMs, maxTimeoutMs } = options;
    this.clock = new Clock(timeoutMs, maxTimeoutMs, () =>
      this.end(new SdkError(SdkErrorCode.RequestTimeout, 'Request timed out')),
    );
  }

  start(send: Send): void {
    const { connection } = this.options;
    const calls = running.get(connection) ?? new Set();
    running.set(connection, calls.add(this));
    this.clock.start();
    const settle = () => {
      this.isSettled = true;
      this.clock.stop();
      calls.delete(this);
    };
    this.outcome = current.run(this, () =>
      send({
        timeout: NEVER,
        signal: this.controller.signal,
        onprogress: (progress) => {
          this.clock.restart();
          this.report?.(progress);
        },
      }),
    );
    this.outcome.then(settle, settle);
  }

  /** Added to the result, for the model. */
  note(text: string): void {
    this.notes.add(text);
  }

  /** The server asks. Answered by the person, or with `cancel` where that cannot be. */
  async ask(params: Question['params'], signal: AbortSignal): Promise<ElicitResult> {
    const { access, owner } = this.options;
    if (this.isEnded) return CANCEL;
    this.count += 1;
    if (this.count > access.rounds) {
      this.note(`The server "${owner.serverName}" asked the user more often than one call may.`);
      return CANCEL;
    }
    this.clock.stop();
    this.keeping ??= this.keep();
    if (!(await this.keeping)) {
      this.goOn();
      this.note(
        `The server "${owner.serverName}" wanted to ask the user something. Too many other calls ` +
          'wait for their answer, so this question was not shown.',
      );
      return CANCEL;
    }
    return new Promise<ElicitResult>((resolve) => {
      const question = { method: 'elicitation/create' as const, params };
      const entry = {
        question,
        reply: (result: ElicitResult) => {
          signal.removeEventListener('abort', withdraw);
          const index = this.asked.indexOf(entry);
          if (index >= 0) this.asked.splice(index, 1);
          this.goOn();
          resolve(result);
        },
      };
      const withdraw = () => entry.reply(CANCEL);
      if (signal.aborted || this.isEnded) return entry.reply(CANCEL);
      signal.addEventListener('abort', withdraw, { once: true });
      this.asked.push(entry);
      this.wake?.();
    });
  }

  /**
   * What comes first: the end of the call, or its next question, in the form in which a newer
   * server asks. A stop of the step that waits here ends the call.
   */
  async next(signal?: AbortSignal, report?: RequestOptions['onprogress']): Promise<Outcome> {
    this.report = report;
    const stop = () => this.end(signal?.reason);
    if (signal?.aborted) stop();
    signal?.addEventListener('abort', stop, { once: true });
    try {
      const asked = await Promise.race([this.outcome!.then(() => undefined), this.nextQuestion()]);
      if (asked) return await this.show(asked);
      const outcome = await this.outcome!;
      this.finish();
      if (isInputRequiredResult(outcome) || this.notes.size === 0) return outcome;
      const notes = [...this.notes].map((text) => ({ type: 'text' as const, text }));
      return { ...outcome, content: [...(outcome.content ?? []), ...notes] };
    } catch (error) {
      this.finish();
      throw this.reason instanceof KeptCallError ? this.reason : error;
    } finally {
      signal?.removeEventListener('abort', stop);
      this.report = undefined;
    }
  }

  /** Gives the answer to the server and waits for what comes next. */
  answer(
    round: number,
    owner: CallOwner,
    answer: ToolInputAnswer,
    signal?: AbortSignal,
    report?: RequestOptions['onprogress'],
  ): Promise<Outcome> {
    const { shown } = this;
    if (shown?.round !== round || !isSame(owner, this.options.owner)) {
      return Promise.reject(createLostError(owner));
    }
    this.hide();
    shown.reply(toAnswerParams({ answer }).inputResponses?.[KEY] ?? CANCEL);
    return this.next(signal, report);
  }

  belongsTo(userId: string, serverName?: string): boolean {
    const { owner } = this.options;
    return owner.userId === userId && (serverName == null || owner.serverName === serverName);
  }

  /** Ends the call and tells the server. */
  end(reason: unknown): void {
    if (this.isEnded) return;
    this.isEnded = true;
    this.reason = reason;
    /** The client would also cancel a request that is already answered. */
    if (!this.isSettled) this.controller.abort(reason);
    this.finish();
  }

  endBecause(reason: string): void {
    const { serverName, toolName } = this.options.owner;
    this.end(new KeptCallError(serverName, toolName, reason));
  }

  /** The time of the server runs again once nobody has to answer it. */
  private goOn(): void {
    if (this.asked.length === 0 && !this.isEnded && !this.isSettled) this.clock.start();
  }

  private finish(): void {
    this.isEnded = true;
    this.clock.stop();
    this.hide();
    for (const { reply } of [...this.asked]) reply(CANCEL);
    kept.delete(this.id);
    for (const release of this.letGo.splice(0)) {
      void Promise.resolve()
        .then(release)
        .catch((error: unknown) => this.logFailure('let go of', error));
    }
  }

  private async nextQuestion(): Promise<Asked> {
    while (!this.asked[0]) {
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
    }
    return this.asked[0];
  }

  private async show({ question, reply }: Asked): Promise<Outcome> {
    const round = ++this.round;
    this.shown = { reply, round };
    this.expiry = setTimeout(
      () => this.endBecause('because nobody answered its question in time'),
      this.options.access.maxMs,
    );
    this.expiry.unref();
    await this.listen(`${this.id}:${round}`, round);
    return {
      resultType: 'input_required',
      inputRequests: { [KEY]: question },
      requestState: `${PREFIX}${this.id}:${round}`,
    };
  }

  private hide(): void {
    clearTimeout(this.expiry);
    this.listening?.abort();
    this.shown = undefined;
  }

  /** Holds on to the call beyond the step that sent it, if the person has room for one more. */
  private async keep(): Promise<boolean> {
    const { access, hold, watch } = this.options;
    try {
      const lease = await this.takePlace();
      if (!lease) return false;
      this.letGo.push(lease.release);
      if (this.isEnded) {
        this.finish();
        return false;
      }
      this.letGo.push(hold());
      kept.set(this.id, this);
      const { signal } = access;
      const shutdown = getShutdownSignal();
      const stop = () => this.end(signal?.reason);
      const close = () => this.endBecause('because LibreChat is restarting');
      signal?.addEventListener('abort', stop, { once: true });
      shutdown.addEventListener('abort', close, { once: true });
      this.letGo.push(() => {
        signal?.removeEventListener('abort', stop);
        shutdown.removeEventListener('abort', close);
      });
      if (signal?.aborted) stop();
      if (shutdown.aborted) close();
      const isAllowed = await watch();
      const checks = setInterval(() => void this.check(lease, isAllowed), CHECK_MS);
      checks.unref();
      this.letGo.push(() => clearInterval(checks));
      if (this.isEnded) this.finish();
      return !this.isEnded;
    } catch (error) {
      this.logFailure('keep', error);
      return false;
    }
  }

  /** Counted for the person in all processes. A process that crashed soon gives its places back. */
  private async takePlace(): Promise<FlowLease | null> {
    const { access, leases, owner } = this.options;
    for (let place = 0; place < access.maxCalls; place++) {
      const name = JSON.stringify(['mcp-kept-call', owner.tenantId ?? '', owner.userId, place]);
      const lease = await leases.acquireLease(name, { leaseMs: LEASE_MS, waitMs: 0 });
      if (lease) return lease;
    }
    return null;
  }

  private async check(lease: FlowLease, isAllowed: () => Promise<boolean>): Promise<void> {
    try {
      await lease.renew?.();
      if (this.shown && !(await isAllowed())) {
        this.endBecause('because the user may no longer use it, or its settings changed');
      }
    } catch (error) {
      this.logFailure('check', error);
    }
  }

  /** Takes the answer from another process, and leaves there what the call comes to. */
  private async listen(name: string, round: number): Promise<void> {
    const { flows, owner, access } = this.options;
    const seal = createSeal(this.options, name);
    if (!flows || !seal) return;
    const listening = new AbortController();
    this.listening = listening;
    let isTaken = false;
    const take = async () => {
      let answer: ToolInputAnswer;
      try {
        const { signal } = listening;
        const found = await waitFor(flows, name, ANSWER, { limit: access.maxMs, signal });
        if (found?.result == null || signal.aborted) return;
        isTaken = true;
        answer = JSON.parse(seal.open(ANSWER, found.result));
      } finally {
        await flows.deleteFlow(name, ANSWER);
      }
      const message = await this.answer(round, owner, answer).then(
        (outcome): Message => ({ outcome }),
        (error: unknown): Message => ({
          error: error instanceof Error ? error.message : 'The tool call failed',
        }),
      );
      await flows.completeFlow(name, RESULT, seal.seal(RESULT, this.fit(message)));
    };
    try {
      await flows.initFlow(name, ANSWER);
      take().catch((error: unknown) => {
        if (isTaken || !listening.signal.aborted) this.logFailure('hand over', error);
      });
    } catch (error) {
      this.logFailure('announce', error);
    }
  }

  private fit(message: Message): Message {
    const { access, owner } = this.options;
    if (Buffer.byteLength(JSON.stringify(message)) <= access.maxResultBytes) return message;
    const { message: error } = new KeptCallError(
      owner.serverName,
      owner.toolName,
      'with a result that is larger than LibreChat passes on after a question',
    );
    return { error };
  }

  private logFailure(what: string, error: unknown): void {
    logger.warn(`[MCP] Could not ${what} a waiting call`, getSafeErrorMetadata(error));
  }
}

const createLostError = ({ serverName, toolName }: CallOwner) =>
  new KeptCallError(serverName, toolName, 'before the answer reached it');

/**
 * The question handler of a connection that says it can answer. A question that came outside the
 * response of a call is not matched to one, not even where only one is open.
 */
export async function askInCall(
  connection: object,
  params: Question['params'],
  signal: AbortSignal,
): Promise<ElicitResult> {
  const call = current.getStore();
  if (call) return call.ask(params, signal);
  for (const open of running.get(connection) ?? []) {
    open.note(
      'While this tool ran, its server asked the user something without saying for which call. ' +
        'LibreChat did not show it and answered that nobody replied.',
    );
  }
  return CANCEL;
}

/** Whether a stored state names a call kept by one of our processes. */
export const isKeptCall = (state: string | undefined): state is string =>
  state != null && NAME.test(state);

/** Gives the answer to the call it is for, in this process or another one. */
export async function answerKeptCall(
  state: string,
  answer: ToolInputAnswer,
  {
    signal,
    report,
    maxTimeoutMs,
    ...shared
  }: Shared & {
    signal?: AbortSignal;
    report?: RequestOptions['onprogress'];
    maxTimeoutMs: number;
  },
): Promise<Outcome> {
  const { owner, flows } = shared;
  const [, id = '', number] = NAME.exec(state) ?? [];
  const call = kept.get(id);
  if (call) return call.answer(Number(number), owner, answer, signal, report);

  const name = `${id}:${number}`;
  const seal = createSeal(shared, name);
  if (!flows || !seal) throw createLostError(owner);
  await flows.initFlow(name, RESULT);
  try {
    const isLeft = await flows.completeFlow(name, ANSWER, seal.seal(ANSWER, answer));
    if (!isLeft) throw createLostError(owner);
    const isTaken = await waitFor(flows, name, ANSWER, { limit: TAKEN_MS, signal, gone: true });
    if (!isTaken) {
      await flows.deleteFlow(name, ANSWER);
      throw createLostError(owner);
    }
    const found = await waitFor(flows, name, RESULT, { limit: maxTimeoutMs, signal });
    if (found?.result == null) throw createLostError(owner);
    const message: Message = JSON.parse(seal.open(RESULT, found.result));
    if ('error' in message) throw new Error(message.error);
    return message.outcome;
  } finally {
    await flows.deleteFlow(name, RESULT);
  }
}

/** Ends a call whose question or answer goes no further. */
export function dropKeptCall(state: string | undefined): void {
  const [, id = ''] = NAME.exec(state ?? '') ?? [];
  kept.get(id)?.endBecause('because LibreChat did not pass its question on');
}

/** Ends the calls of a person on a server, or on all, whose settings or sign-in changed. */
export function endKeptCalls(userId: string, serverName?: string): void {
  for (const call of [...kept.values()]) {
    if (call.belongsTo(userId, serverName)) {
      call.endBecause('because the user may no longer use it, or its settings changed');
    }
  }
}
