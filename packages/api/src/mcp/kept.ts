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
  /** Notes how things stand when the call starts, and gives back a check whether that still holds. */
  watch: () => () => Promise<boolean>;
}

const PREFIX = 'librechat-call:';
const NAME = /^librechat-call:([0-9a-f-]{36}):(\d+)$/;
const KEY = 'question';
const CANCEL: ElicitResult = { action: 'cancel' };

const ANSWER = 'mcp_call_answer';
const RESULT = 'mcp_call_result';
/** Left by another process whose run no longer waits for the call. */
const STOP = 'mcp_call_stop';

/** The longest delay a timer takes. The clock of the call ends it, not the client's own. */
const NEVER = 2 ** 31 - 1;
const LOOK_MS = 1_000;
/** Only frees what a waiting call holds. The check that counts is the one before its answer. */
const CHECK_MS = 30_000;
const LEASE_MS = 60_000;
/** Leaves room for two that fail. */
const RENEW_MS = LEASE_MS / 3;
/** A process that keeps a call takes an answer within one look. */
const TAKEN_MS = 10_000;
/** How long a server has to withdraw its question itself after its call was cancelled. */
const WITHDRAW_MS = 5_000;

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

/** Tells the process that keeps a call to end it. */
async function leaveStop(flows: KeptCallFlows, name: string): Promise<void> {
  try {
    await flows.initFlow(name, STOP);
    /** While its question waits, that process looks only at the place for the answer. */
    await flows.deleteFlow(name, ANSWER);
  } catch (error) {
    logger.warn('[MCP] Could not stop a waiting call', getSafeErrorMetadata(error));
  }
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

interface Step {
  /** A stop of the step that waits for the call. */
  signal?: AbortSignal;
  /** A stop of the run, which also counts while the call waits for its next answer. */
  run?: AbortSignal;
  report?: RequestOptions['onprogress'];
}

const NOT_ALLOWED = 'because the user may no longer use it, or its settings changed';
const NOT_CHECKED = 'because LibreChat could not check whether the user may still use it';

interface Asked {
  question: Question;
  reply: (result: ElicitResult) => void;
}

export class KeptCall {
  private readonly id = randomUUID();
  private readonly controller = new AbortController();
  private readonly stream = new AbortController();
  private readonly clock: Clock;
  private outcome?: Promise<Outcome>;
  private isSettled = false;
  private isEnded = false;
  private reason?: unknown;
  private notes = new Set<string>();
  private report?: RequestOptions['onprogress'];

  private readonly asked: Asked[] = [];
  private pending = 0;
  private refuseTimer?: NodeJS.Timeout;
  private wake?: () => void;
  private count = 0;

  /** The question the run waits with, and by which number its answer comes. */
  private shown?: Pick<Asked, 'reply'> & { round: number };
  private round = 0;
  private expiry?: NodeJS.Timeout;
  private listening?: AbortController;

  /** Resolves to why the call cannot wait for a person, if it cannot. */
  private keeping?: Promise<string | undefined>;
  private isAllowed?: () => Promise<boolean>;
  private letGo: (() => unknown)[] = [];
  private looking?: NodeJS.Timeout;

  constructor(private readonly options: KeptCallOptions) {
    const { timeoutMs, maxTimeoutMs } = options;
    this.clock = new Clock(timeoutMs, maxTimeoutMs, () =>
      this.end(new SdkError(SdkErrorCode.RequestTimeout, 'Request timed out')),
    );
  }

  start(send: Send): void {
    const { connection, watch } = this.options;
    const calls = running.get(connection) ?? new Set();
    running.set(connection, calls.add(this));
    this.clock.start();
    const settle = () => {
      this.isSettled = true;
      this.clock.stop();
      calls.delete(this);
      if (!this.hasQuestions) this.closeStream();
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
    this.isAllowed = watch();
  }

  /** Closes the POST stream once the call ends and no open question waits to be withdrawn. */
  get streamSignal(): AbortSignal {
    return this.stream.signal;
  }

  /** Added to the result, for the model. */
  note(text: string): void {
    this.notes.add(text);
  }

  private get hasQuestions(): boolean {
    return this.asked.length > 0 || this.pending > 0;
  }

  /** The server asks. Answered by the person, or with `cancel` where that cannot be. */
  async ask(params: Question['params'], signal: AbortSignal): Promise<ElicitResult> {
    const { access, owner } = this.options;
    const queue = (show: boolean): Promise<ElicitResult> =>
      new Promise<ElicitResult>((resolve) => {
        const question = { method: 'elicitation/create' as const, params };
        const entry: Asked = {
          question,
          reply: (result: ElicitResult) => {
            signal.removeEventListener('abort', withdraw);
            const index = this.asked.indexOf(entry);
            if (index >= 0) this.asked.splice(index, 1);
            this.goOn();
            if (!this.hasQuestions && (this.isEnded || this.isSettled)) this.closeStream();
            resolve(result);
          },
        };
        const withdraw = () => entry.reply(CANCEL);
        if (
          signal.aborted ||
          (!show && (!this.controller.signal.aborted || this.stream.signal.aborted))
        ) {
          return entry.reply(CANCEL);
        }
        signal.addEventListener('abort', withdraw, { once: true });
        this.asked.push(entry);
        if (show) this.wake?.();
        else this.refuseRest();
      });
    if (this.isEnded) return queue(false);
    this.count += 1;
    if (this.count > access.rounds) {
      this.note(`The server "${owner.serverName}" asked the user more often than one call may.`);
      return CANCEL;
    }
    this.clock.stop();
    this.pending += 1;
    let obstacle: string | undefined;
    try {
      this.keeping ??= this.keep();
      obstacle = await this.keeping;
    } finally {
      this.pending -= 1;
    }
    if (this.isEnded) return queue(false);
    if (obstacle) {
      this.goOn();
      if (!this.hasQuestions && this.isSettled) this.closeStream();
      this.note(
        `The server "${owner.serverName}" wanted to ask the user something. ${obstacle}, so this ` +
          'question was not shown.',
      );
      return CANCEL;
    }
    return queue(true);
  }

  /**
   * What comes first: the end of the call, or its next question, in the form in which a newer
   * server asks. A stop of the step that waits here ends the call.
   */
  async next(signal?: AbortSignal, report?: RequestOptions['onprogress']): Promise<Outcome> {
    this.report = report;
    const letGo = this.endWith(signal);
    try {
      /** Its question may still be there, for the server to take back. */
      if (this.isEnded) throw this.reason;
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
      letGo();
      this.report = undefined;
    }
  }

  /**
   * Gives the answer to the server and waits for what comes next. Every answer comes through here,
   * also one that another process took, so this is where the person must still have access.
   */
  async answer(
    round: number,
    owner: CallOwner,
    answer: ToolInputAnswer,
    { signal, run, report }: Step = {},
  ): Promise<Outcome> {
    const { shown } = this;
    if (shown?.round !== round || !isSame(owner, this.options.owner)) {
      throw createLostError(owner);
    }
    this.hide();
    this.letGo.push(this.endWith(run));
    const letGo = this.endWith(signal);
    const obstacle = await this.findObstacle();
    letGo();
    if (obstacle) this.endBecause(obstacle);
    if (!this.isEnded) shown.reply(toAnswerParams({ answer }).inputResponses?.[KEY] ?? CANCEL);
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

  /** Ends the call with a step or a run, until what this gives back is called. */
  private endWith(signal: AbortSignal | undefined): () => void {
    const stop = () => this.end(signal?.reason);
    signal?.addEventListener('abort', stop, { once: true });
    if (signal?.aborted) stop();
    return () => signal?.removeEventListener('abort', stop);
  }

  /** The time of the server runs again once nobody has to answer it. */
  private goOn(): void {
    if (!this.hasQuestions && !this.isEnded && !this.isSettled) this.clock.start();
  }

  private finish(): void {
    this.isEnded = true;
    this.clock.stop();
    this.hide();
    clearInterval(this.looking);
    this.refuseRest();
    kept.delete(this.id);
    for (const release of this.letGo.splice(0)) {
      void Promise.resolve()
        .then(release)
        .catch((error: unknown) => this.logFailure('let go of', error));
    }
  }

  private closeStream(): void {
    clearTimeout(this.refuseTimer);
    this.refuseTimer = undefined;
    this.stream.abort();
  }

  /**
   * After a cancellation an answer could overtake it, and the tool would go on as if the person had
   * replied. So the server hears of the cancellation alone and has time to take its question back.
   */
  private refuseRest(): void {
    const refuse = () => {
      for (const { reply } of [...this.asked]) reply(CANCEL);
      this.closeStream();
    };
    if (this.controller.signal.aborted && this.hasQuestions) {
      this.refuseTimer ??= setTimeout(refuse, WITHDRAW_MS).unref();
    } else {
      refuse();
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
  private async keep(): Promise<string | undefined> {
    const { access, hold } = this.options;
    try {
      const lease = await this.takePlace();
      if (!lease) return 'Too many other calls wait for their answer';
      this.letGo.push(lease.release, hold());
      kept.set(this.id, this);
      const shutdown = getShutdownSignal();
      const close = () => this.endBecause('because LibreChat is restarting');
      shutdown.addEventListener('abort', close, { once: true });
      this.letGo.push(() => shutdown.removeEventListener('abort', close));
      if (shutdown.aborted) close();
      this.letGo.push(this.endWith(access.signal));
      if (!(await this.isAllowed?.())) this.endBecause(NOT_ALLOWED);
      this.repeat(() => this.check(), CHECK_MS);
      this.repeat(() => this.renew(lease), RENEW_MS);
      if (this.isEnded) this.finish();
      return undefined;
    } catch (error) {
      this.logFailure('keep', error);
      return 'LibreChat could not keep the call open';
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

  private repeat(work: () => Promise<void>, ms: number): void {
    const timer = setInterval(() => {
      work().catch((error: unknown) => this.logFailure('check', error));
    }, ms);
    timer.unref();
    this.letGo.push(() => clearInterval(timer));
  }

  private async renew(lease: FlowLease): Promise<void> {
    if ((await lease.renew?.()) === false) this.endBecause('because another call took its place');
  }

  /** While a question waits, a check that fails says nothing yet. */
  private async check(): Promise<void> {
    if (this.shown && !(await this.isAllowed?.())) this.endBecause(NOT_ALLOWED);
  }

  /** Why an answer may not go out now, if it may not. Here a check that fails counts as a no. */
  private async findObstacle(): Promise<string | undefined> {
    try {
      return (await this.isAllowed?.()) ? undefined : NOT_ALLOWED;
    } catch (error) {
      this.logFailure('check', error);
      return NOT_CHECKED;
    }
  }

  private async endIfStopped(flows: KeptCallFlows, name: string): Promise<void> {
    if (!(await flows.getFlowState(name, STOP))) return;
    this.endBecause('because the run no longer waits for it');
    await flows.deleteFlow(name, STOP);
  }

  /** Ends the call when the run of the process that took its answer stops. */
  private lookForStop(flows: KeptCallFlows, name: string): void {
    clearInterval(this.looking);
    if (this.isEnded) return;
    this.looking = setInterval(() => {
      this.endIfStopped(flows, name).catch((error: unknown) =>
        this.logFailure('look after', error),
      );
    }, LOOK_MS);
    this.looking.unref();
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
        if (signal.aborted) return;
        if (found?.result == null) return await this.endIfStopped(flows, name);
        isTaken = true;
        answer = JSON.parse(seal.open(ANSWER, found.result));
      } finally {
        await flows.deleteFlow(name, ANSWER);
      }
      this.lookForStop(flows, name);
      const message = await this.answer(round, owner, answer).then(
        (outcome): Message => ({ outcome }),
        (error: unknown): Message => ({
          error: error instanceof Error ? error.message : 'The tool call failed',
        }),
      );
      await flows.completeFlow(name, RESULT, seal.seal(RESULT, this.fit(message)));
    };
    try {
      await flows.initFlow(name, ANSWER, {}, access.maxMs + TAKEN_MS);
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

/** Signal that closes a kept call's POST stream after any open question has been withdrawn. */
export const getKeptStreamSignal = (): AbortSignal | undefined => current.getStore()?.streamSignal;

/** Whether a stored state names a call kept by one of our processes. */
export const isKeptCall = (state: string | undefined): state is string =>
  state != null && NAME.test(state);

/** Gives the answer to the call it is for, in this process or another one. */
export async function answerKeptCall(
  state: string,
  answer: ToolInputAnswer,
  { signal, run, report, maxTimeoutMs, ...shared }: Shared & Step & { maxTimeoutMs: number },
): Promise<Outcome> {
  const { owner, flows } = shared;
  const [, id = '', number] = NAME.exec(state) ?? [];
  const call = kept.get(id);
  if (call) return call.answer(Number(number), owner, answer, { signal, run, report });

  const name = `${id}:${number}`;
  const seal = createSeal(shared, name);
  if (!flows || !seal) throw createLostError(owner);
  signal?.throwIfAborted();
  run?.throwIfAborted();
  const stop = () => void leaveStop(flows, name);
  /** Stays while the call waits for its next answer, when no step is there to stop. */
  run?.addEventListener('abort', stop, { once: true });
  let message: Message;
  try {
    await flows.initFlow(name, RESULT, {}, TAKEN_MS + maxTimeoutMs);
    const isLeft = await flows.completeFlow(name, ANSWER, seal.seal(ANSWER, answer));
    if (!isLeft) throw createLostError(owner);
    const isTaken = await waitFor(flows, name, ANSWER, { limit: TAKEN_MS, signal, gone: true });
    if (!isTaken) throw createLostError(owner);
    const found = await waitFor(flows, name, RESULT, { limit: maxTimeoutMs, signal });
    if (found?.result == null) throw createLostError(owner);
    message = JSON.parse(seal.open(RESULT, found.result));
  } catch (error) {
    run?.removeEventListener('abort', stop);
    stop();
    throw error;
  } finally {
    await flows.deleteFlow(name, RESULT);
  }
  if ('outcome' in message && isInputRequiredResult(message.outcome)) return message.outcome;
  run?.removeEventListener('abort', stop);
  if ('error' in message) throw new Error(message.error);
  return message.outcome;
}

/** Ends a call whose question or answer goes no further, in this process or another one. */
export function dropKeptCall(
  state: string | undefined,
  flows: KeptCallFlows | undefined,
  reason = 'because LibreChat did not pass its question on',
): void {
  const [, id, number] = NAME.exec(state ?? '') ?? [];
  if (!id) return;
  const call = kept.get(id);
  if (call) return call.endBecause(reason);
  if (flows) void leaveStop(flows, `${id}:${number}`);
}

/** Ends the calls of a person on a server, or on all, whose settings or sign-in changed. */
export function endKeptCalls(userId: string, serverName?: string): void {
  for (const call of [...kept.values()]) {
    if (call.belongsTo(userId, serverName)) {
      call.endBecause(NOT_ALLOWED);
    }
  }
}
