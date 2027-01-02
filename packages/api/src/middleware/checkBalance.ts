import { randomUUID } from 'crypto';
import { logger } from '@librechat/data-schemas';
import {
  ViolationTypes,
  MIN_BALANCE_RESERVATION_TTL_MS,
  DEFAULT_BALANCE_RESERVATION_TTL_MS,
} from 'librechat-data-provider';
import type {
  BalanceReservationRequest,
  BalanceReservationTransfer,
  BalanceReservationRenewal,
  BalanceReservationRelease,
  BalanceReservationResult,
  IBalanceUpdate,
  BalanceConfig,
} from '@librechat/data-schemas';
import { buildBalanceUpdateFields } from './balance';

interface TxData {
  user: string;
  model?: string;
  endpoint?: string;
  valueKey?: string;
  tokenType?: string;
  amount: number;
  endpointTokenConfig?: unknown;
  generations?: unknown[];
}

export interface CheckBalanceDeps {
  getMultiplier: (params: Record<string, unknown>) => number;
  reserveBalance: (request: BalanceReservationRequest) => Promise<BalanceReservationResult | null>;
  renewBalanceReservation: (params: BalanceReservationRenewal) => Promise<void>;
  releaseBalanceReservation: (params: BalanceReservationRelease) => Promise<void>;
  logViolation: (
    req: unknown,
    res: unknown,
    type: string,
    errorMessage: Record<string, unknown>,
    score: number,
  ) => Promise<void>;
  /** Balance config for lazy initialization when no record exists, and the reservation TTL */
  balanceConfig?: BalanceConfig;
}

/**
 * Credits held for an admitted request until its usage has been recorded. The reservation is
 * renewed every half TTL until released, so only a reservation whose process stopped expires.
 */
export interface BalanceReservation {
  /** Idempotent; stops renewal. A failed release is logged and left to expire. */
  release: () => Promise<void>;
}

/** What a run still holds, in whole credits. Each of its confirmed charges lowers it. */
export interface BalanceHold {
  readonly id: string;
  amount: number;
}

/** A reservation and what it held at first, in credits. */
export interface HeldBalance extends BalanceReservation {
  credits: number;
  hold: BalanceHold;
}

/** The balance reservations admitted during one turn. */
export interface BalanceReservations {
  /** Tracks an admission that may still be pending; returns the same promise. */
  track: <T extends BalanceReservation | undefined>(admission: Promise<T>) => Promise<T>;
  /** Keeps the turn's reservations held until `work` settles, such as a run continuing in the background. */
  holdUntil: (work: Promise<unknown>) => void;
  /**
   * Releases every tracked reservation, first waiting for admissions still pending so a
   * reservation that settles after its turn failed is released too, and for work passed to
   * `holdUntil`. Failed admissions hold nothing.
   */
  release: () => Promise<void>;
}

const noReservation = (): undefined => undefined;

export function createBalanceReservations(): BalanceReservations {
  let admissions: Promise<BalanceReservation | undefined>[] = [];
  return {
    track: (admission) => {
      admissions.push(admission.catch(() => undefined));
      return admission;
    },
    holdUntil: (work) => {
      admissions.push(work.then(noReservation, noReservation));
    },
    release: async () => {
      const pending = admissions;
      admissions = [];
      const reservations = await Promise.all(pending);
      await Promise.all(reservations.map((reservation) => reservation?.release()));
    },
  };
}

/** Runs one turn and releases whatever balance reservations it admitted once it settles. */
export async function withBalanceReservations<T>(
  run: (reservations: BalanceReservations) => Promise<T>,
): Promise<T> {
  const reservations = createBalanceReservations();
  try {
    return await run(reservations);
  } finally {
    await reservations.release();
  }
}

/** Node clamps a timer delay above a signed 32-bit millisecond count to 1 ms. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/**
 * Keeps an admitted reservation alive until it is released: renews it at half of its stored
 * expiry, measured from the expiry rather than from when the write that stored it settled, so a
 * slow admission or renewal write cannot let the hold expire before the next renewal. A failed
 * renewal retries well within the remaining half so a transient failure does not let it expire.
 */
function holdReservation(
  {
    user,
    reservationId,
    amount,
    ttlMs,
    expiresAt,
    renewed = true,
  }: {
    user: string;
    reservationId: string;
    amount: number;
    ttlMs: number;
    expiresAt: Date;
    renewed?: boolean;
  },
  deps: Pick<CheckBalanceDeps, 'renewBalanceReservation' | 'releaseBalanceReservation'>,
): HeldBalance {
  const retryEveryMs = Math.min(ttlMs / 20, 5_000);
  let timer: NodeJS.Timeout | undefined;
  let released: Promise<void> | undefined;
  const hold: BalanceHold = { id: reservationId, amount: Math.ceil(amount) };

  const schedule = (delayMs: number) => {
    timer = setTimeout(renew, Math.min(delayMs, MAX_TIMER_DELAY_MS));
    timer.unref();
  };

  const scheduleFrom = (storedExpiry: Date) =>
    schedule(Math.max(0, storedExpiry.getTime() - ttlMs / 2 - Date.now()));

  function renew() {
    const renewedExpiry = new Date(Date.now() + ttlMs);
    deps.renewBalanceReservation({ user, reservationId, expiresAt: renewedExpiry }).then(
      () => (released ? undefined : scheduleFrom(renewedExpiry)),
      (error) => {
        logger.error('[Balance.check] Failed to renew balance reservation', { user, error });
        if (!released) {
          schedule(retryEveryMs);
        }
      },
    );
  }

  if (renewed && amount > 0) {
    scheduleFrom(expiresAt);
  }

  return {
    credits: amount,
    hold,
    release: () => {
      clearTimeout(timer);
      released ??= deps
        .releaseBalanceReservation({ user, reservationId, amount: hold.amount })
        .catch((error) => {
          logger.error('[Balance.check] Failed to release balance reservation', { user, error });
        });
      return released;
    },
  };
}

let warnedInvalidReservationTtl = false;

function getReservationTtlMs(config?: BalanceConfig): number {
  const ttl = config?.reservationTtlMs;
  if (ttl == null) {
    return DEFAULT_BALANCE_RESERVATION_TTL_MS;
  }
  const valid = Number.isFinite(ttl) && ttl > 0;
  const effective = valid
    ? Math.max(ttl, MIN_BALANCE_RESERVATION_TTL_MS)
    : DEFAULT_BALANCE_RESERVATION_TTL_MS;
  if (effective !== ttl && !warnedInvalidReservationTtl) {
    warnedInvalidReservationTtl = true;
    logger.warn('[Balance.check] Adjusting balance.reservationTtlMs', {
      reservationTtlMs: ttl,
      effectiveMs: effective,
      minimumMs: MIN_BALANCE_RESERVATION_TTL_MS,
    });
  }
  return effective;
}

function buildInitialBalance(user: string, config?: BalanceConfig): IBalanceUpdate | undefined {
  if (config?.startBalance == null) {
    return undefined;
  }
  return buildBalanceUpdateFields(config, null, user);
}

/**
 * What a reservation applies to the balance record: its start when the user has none, and the
 * refills that this deployment grants now.
 */
export function getBalanceTerms(
  user: string,
  config?: BalanceConfig,
): Pick<BalanceReservationRequest, 'initialBalance' | 'refillPolicy'> {
  const initialBalance = buildInitialBalance(user, config);
  if (config == null) return { initialBalance };
  // Initialization fields must never restore credits or restart an existing period.
  const {
    user: _user,
    tokenCredits: _credits,
    allotment: _allotment,
    allottedAt: _allottedAt,
    lastRefill: _lastRefill,
    ...policy
  } = buildBalanceUpdateFields(config, null, user);
  return {
    initialBalance,
    refillPolicy: { autoRefillEnabled: false, refillMode: config.refillMode ?? 'add', ...policy },
  };
}

/**
 * Admits a request against the user's balance and holds its token cost until the returned
 * reservation is released, so concurrent requests are admitted only against credits that no
 * other in-flight request holds. A missing balance record is created from `startBalance`.
 * Throws with the balance info if the credits are insufficient.
 */
export async function checkBalance(
  /** `req` and `res` only reach `logViolation`. */
  {
    req,
    res,
    txData,
    handoverId,
  }: {
    req: unknown;
    res: unknown;
    txData: TxData;
    /**
     * Set when another process goes on holding the reservation, with `takeOverBalance` and this
     * id. It is not renewed here: if nobody takes it over or releases it, it expires.
     */
    handoverId?: string;
  },
  deps: CheckBalanceDeps,
): Promise<HeldBalance> {
  const { user, model, endpoint, valueKey, tokenType, amount, endpointTokenConfig } = txData;
  /**
   * Price with the same inputs transaction writers pass (`calculateTokenValue` /
   * `prepareTokenSpend`): omit `endpoint` so a custom endpoint named like a `tokenValues`
   * key (such as `deepseek` or `gemini`) does not skip model matching in `getValueKey`.
   */
  const multiplier = deps.getMultiplier({
    valueKey,
    tokenType,
    model,
    endpointTokenConfig,
    /** A long prompt is charged at its tier's price, so that is the price to hold it at. */
    inputTokenCount: tokenType === 'prompt' ? amount : undefined,
  });
  const tokenCost = amount * multiplier;
  logger.debug('[Balance.check] Reserving token cost', {
    user,
    model,
    endpoint,
    valueKey,
    tokenType,
    amount,
    multiplier,
    tokenCost,
    endpointTokenConfig: !!endpointTokenConfig,
  });

  const result = await reserveCredits(user, tokenCost, deps, deps.balanceConfig, handoverId);
  if (result.reservation) return result.reservation;

  const type = ViolationTypes.TOKEN_BALANCE;
  const errorMessage: Record<string, unknown> = {
    type,
    balance: Math.max(0, result.balance),
    tokenCost,
    promptTokens: txData.amount,
  };

  if (txData.generations && txData.generations.length > 0) {
    errorMessage.generations = txData.generations;
  }

  await deps.logViolation(req, res, type, errorMessage, 0);
  throw new Error(JSON.stringify(errorMessage));
}

/** Reserve an already priced amount without treating a declined order as a violation. */
export async function reserveCredits(
  user: string,
  tokenCost: number,
  deps: Pick<
    CheckBalanceDeps,
    'reserveBalance' | 'renewBalanceReservation' | 'releaseBalanceReservation'
  >,
  balanceConfig?: BalanceConfig,
  handoverId?: string,
): Promise<{ balance: number; reservation?: HeldBalance }> {
  const reservationId = handoverId ?? randomUUID();
  const ttlMs = getReservationTtlMs(balanceConfig);

  const expiresAt = new Date(Date.now() + ttlMs);
  const result = await deps.reserveBalance({
    user,
    reservationId,
    amount: tokenCost,
    expiresAt,
    ...getBalanceTerms(user, balanceConfig),
  });

  if (!result) logger.debug('[Balance.check] No balance record found for user', { user });
  if (!result?.reserved) return { balance: result?.balance ?? 0 };
  const reservation = holdReservation(
    {
      user,
      reservationId,
      amount: tokenCost,
      ttlMs,
      expiresAt,
      renewed: handoverId == null,
    },
    deps,
  );
  return { balance: result.balance, reservation };
}

export interface TakeOverBalanceDeps
  extends Pick<
    CheckBalanceDeps,
    'renewBalanceReservation' | 'releaseBalanceReservation' | 'balanceConfig'
  > {
  takeBalanceReservation: (params: BalanceReservationTransfer) => Promise<boolean>;
}

/**
 * Goes on holding what `checkBalance` reserved for a `handoverId`, in one conditional write.
 * Resolves to `undefined` when that reservation is gone or was taken over before.
 */
export async function takeOverBalance(
  { user, handoverId, credits }: { user: string; handoverId: string; credits: number },
  deps: TakeOverBalanceDeps,
): Promise<HeldBalance | undefined> {
  const reservationId = randomUUID();
  const ttlMs = getReservationTtlMs(deps.balanceConfig);
  const expiresAt = new Date(Date.now() + ttlMs);
  const taken = await deps.takeBalanceReservation({
    user,
    reservationId: handoverId,
    nextId: reservationId,
    expiresAt,
  });
  return taken
    ? holdReservation({ user, reservationId, amount: credits, ttlMs, expiresAt }, deps)
    : undefined;
}
