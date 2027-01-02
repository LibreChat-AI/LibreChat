import { isBalanceRefillDue } from 'librechat-data-provider';
import type {
  AnyBulkWriteOperation,
  HydratedDocument,
  QueryFilter,
  UpdateQuery,
  Model,
  Types,
} from 'mongoose';
import type { TCustomConfig } from 'librechat-data-provider';
import type {
  BalanceReservationRequest,
  BalanceReservationRenewal,
  BalanceReservationTransfer,
  BalanceReservationRelease,
  BalanceReservationResult,
  IBalancePendingRefill,
  IBalanceReservation,
  BalanceDebitResult,
  IBalanceUpdate,
  IBalanceDebit,
  TransactionData,
  RemoteTransaction,
  RemoteCharges,
  IBalance,
} from '~/types';
import type { ITransaction } from '~/schema/transaction';
import { tenantPartitionFilter } from '~/models/plugins/tenantIsolation';
import { tenantSafeBulkWrite } from '~/utils/tenantBulkWrite';
import { stampKey } from '~/schema/transaction';
import logger from '~/config/winston';

const cancelRate = 1.15;
const maxReservationAttempts = 10;
/** Every balance read resolves a user to their oldest record, so duplicate records stay inert */
const oldestFirst = { _id: 1 } as const;

type MultiplierParams = {
  model?: string;
  valueKey?: string;
  tokenType?: 'prompt' | 'completion';
  inputTokenCount?: number;
  endpointTokenConfig?: Record<string, Record<string, number>>;
};

type CacheMultiplierParams = {
  cacheType?: 'write' | 'read' | 'write1h' | 'write12h';
  model?: string;
  endpointTokenConfig?: Record<string, Record<string, number>>;
  inputTokenCount?: number;
};

/** Fields read/written by the internal token value calculators */
interface InternalTxDoc {
  valueKey?: string;
  tokenType?: 'prompt' | 'completion' | 'credits';
  model?: string;
  endpointTokenConfig?: Record<string, Record<string, number>> | null;
  inputTokenCount?: number;
  rawAmount?: number;
  context?: string;
  rate?: number;
  tokenValue?: number;
  rateDetail?: Record<string, number>;
  inputTokens?: number;
  writeTokens?: number;
  /** Subset of `writeTokens` written to the 1-hour cache */
  write1hTokens?: number;
  /** Subset of `writeTokens` written to the 12-hour cache */
  write12hTokens?: number;
  readTokens?: number;
}

/** Input data for creating a transaction */
export interface TxData {
  user: string | Types.ObjectId;
  conversationId?: string;
  model?: string;
  context?: string;
  tokenType?: 'prompt' | 'completion' | 'credits';
  rawAmount?: number;
  valueKey?: string;
  endpointTokenConfig?: Record<string, Record<string, number>> | null;
  inputTokenCount?: number;
  inputTokens?: number;
  writeTokens?: number;
  /** Subset of `writeTokens` written to the 1-hour cache */
  write1hTokens?: number;
  /** Subset of `writeTokens` written to the 12-hour cache */
  write12hTokens?: number;
  readTokens?: number;
  /** `null` when the caller resolved no balance config: the same as none. */
  balance?: Partial<TCustomConfig['balance']> | null;
  transactions?: { enabled?: boolean };
}

/** Return value from a successful transaction that also updates the balance */
export interface TransactionResult {
  rate: number;
  user: string;
  balance: number;
  prompt?: number;
  completion?: number;
  credits?: number;
}

/** Aggregated spend for a single user within a usage summary window */
export interface UserUsageSummaryItem {
  user: string;
  name?: string;
  email?: string;
  totalCost: number;
  transactionCount: number;
}

export interface UserUsageSummaryResult {
  items: UserUsageSummaryItem[];
  total: number;
}

export interface ChargeDeps {
  /** How charges are written in a process that may not write them. Undefined where this one does. */
  getRemoteCharges?: () => RemoteCharges | undefined;
}

/** Most debits remembered per balance; about 120 KB. More only fit once earlier ones have expired. */
const MAX_APPLIED_DEBITS = 2_000;

/**
 * The part of a write that remembers a debit. Expired ones are removed from the front, in the same
 * write, and only while the list is still the one that was read: a position says nothing about a
 * list that another debit changed. `prune` is false after such a conflict, so that debits which
 * arrive together do not wait for each other; a later one removes them.
 */
function debitNote(debit: IBalanceDebit, known: IBalanceDebit[], prune: boolean) {
  const now = Date.now();
  const live = known.findIndex(({ until }) => until.getTime() > now);
  const expired = live === -1 ? known.length : live;
  const removing = prune && expired > 0;
  const kept = removing ? known.length - expired + 1 : MAX_APPLIED_DEBITS;
  return {
    guard: {
      'appliedDebits.id': { $ne: debit.id },
      ...(removing && {
        appliedDebits: { $size: known.length },
        'appliedDebits.0.id': known[0].id,
      }),
    },
    update: {
      $push: {
        appliedDebits: { $each: [debit], $slice: -Math.min(kept, MAX_APPLIED_DEBITS) },
      },
    },
  };
}

/**
 * The part of a debit that lowers what its run holds: the credits it takes are no longer to come.
 * A reservation that is spent is removed. Whole credits, like the hold, and rounded up, so that a run whose calls are
 * charged one by one never leaves its owner with less to spend than one charged at its end.
 */
function holdNote(held: IBalanceReservation | undefined, debited: number) {
  const lowered = held ? Math.min(held.amount, Math.ceil(debited)) : 0;
  if (!held || !(lowered > 0)) return undefined;
  const { id, amount } = held;
  const guard = { reservations: { $elemMatch: { id, amount } } };
  if (lowered === amount) {
    const spent = { $pull: { reservations: { id } } };
    return { guard, left: 0, update: spent, increments: { reservedCredits: -lowered } };
  }
  return {
    guard,
    left: amount - lowered,
    increments: { reservedCredits: -lowered, 'reservations.$[held].amount': -lowered },
    options: { arrayFilters: [{ 'held.id': id }] },
  };
}

function initialDebitBalance(balance: TxData['balance']): IBalanceUpdate | undefined {
  if (!balance?.enabled || balance.startBalance == null) {
    return;
  }
  const grantedAt = new Date();
  return {
    tokenCredits: balance.startBalance,
    allotment: balance.startBalance,
    allottedAt: grantedAt,
    lastRefill: grantedAt,
    autoRefillEnabled: balance.autoRefillEnabled ?? false,
    refillAmount: balance.refillAmount,
    refillMode: balance.refillMode ?? 'add',
    refillIntervalValue: balance.refillIntervalValue,
    refillIntervalUnit: balance.refillIntervalUnit,
    refillAnchor: balance.refillAnchor ?? null,
  };
}

type BalanceGuard = null | { $gte: number } | { $lt: number };

/** The guard on `tokenCredits` and the matching update that apply `delta` without going below zero */
function balanceWrite(
  credits: number | null | undefined,
  delta: number,
  setValues: Omit<IBalanceUpdate, 'tokenCredits'> = {},
): { guard: BalanceGuard; update: UpdateQuery<IBalance> } {
  if (credits == null) {
    return { guard: null, update: { $set: { ...setValues, tokenCredits: Math.max(0, delta) } } };
  }
  if (credits >= -delta) {
    return {
      guard: { $gte: -delta },
      update: {
        $inc: { tokenCredits: delta },
        /** Some engines reject an empty `$set` */
        ...(Object.keys(setValues).length > 0 && { $set: setValues }),
      },
    };
  }
  return { guard: { $lt: -delta }, update: { $set: { ...setValues, tokenCredits: 0 } } };
}

export function createTransactionMethods(
  mongoose: typeof import('mongoose'),
  txMethods: {
    getMultiplier: (params: MultiplierParams) => number;
    getCacheMultiplier: (params: CacheMultiplierParams) => number | null;
  },
  { getRemoteCharges }: ChargeDeps = {},
): {
  updateBalance: ({
    user,
    incrementValue,
    setValues,
    balanceConfig,
    debit,
    holdId,
  }: {
    user: string;
    incrementValue: number;
    setValues?: Omit<IBalanceUpdate, 'tokenCredits'>;
    balanceConfig?: TxData['balance'];
    debit?: IBalanceDebit;
    holdId?: string;
  }) => Promise<BalanceDebitResult>;
  bulkInsertTransactions: (docs: TransactionData[]) => Promise<void>;
  findBalanceByUser: (
    user: string,
    options?: { includeReservedCredits?: boolean; applyReset?: boolean },
  ) => Promise<IBalance | null>;
  initializeNullBalance: (
    user: string,
    input: { tokenCredits: number; sync?: IBalanceUpdate },
  ) => Promise<IBalance | null>;
  upsertBalanceFields: (
    user: string,
    fields: IBalanceUpdate,
    insertOnly?: IBalanceUpdate,
  ) => Promise<IBalance | null>;
  getTransactions: (filter: QueryFilter<ITransaction>) => Promise<ITransaction[]>;
  deleteTransactions: (
    filter: QueryFilter<ITransaction>,
  ) => Promise<import('mongodb').DeleteResult>;
  deleteBalancesForUser: (userId: string) => Promise<import('mongodb').DeleteResult>;
  deleteBalances: (filter: QueryFilter<IBalance>) => Promise<import('mongodb').DeleteResult>;
  createTransaction: (_txData: TxData) => Promise<TransactionResult | undefined>;
  reserveBalance: (request: BalanceReservationRequest) => Promise<BalanceReservationResult | null>;
  renewBalanceReservation: (params: BalanceReservationRenewal) => Promise<void>;
  takeBalanceReservation: (params: BalanceReservationTransfer) => Promise<boolean>;
  releaseBalanceReservation: (params: BalanceReservationRelease) => Promise<void>;
  createStructuredTransaction: (_txData: TxData) => Promise<TransactionResult | undefined>;
  getUserUsageSummary: (params: {
    startDate?: Date;
    endDate?: Date;
    limit: number;
    offset: number;
  }) => Promise<UserUsageSummaryResult>;
} {
  /** Calculate and set the tokenValue for a transaction */
  function calculateTokenValue(txn: InternalTxDoc) {
    const { valueKey, tokenType, model, endpointTokenConfig, inputTokenCount } = txn;
    const multiplier = Math.abs(
      txMethods.getMultiplier({
        valueKey,
        tokenType: tokenType as 'prompt' | 'completion' | undefined,
        model,
        endpointTokenConfig: endpointTokenConfig ?? undefined,
        inputTokenCount,
      }),
    );
    txn.rate = multiplier;
    txn.tokenValue = (txn.rawAmount ?? 0) * multiplier;
    if (txn.context && txn.tokenType === 'completion' && txn.context === 'incomplete') {
      txn.tokenValue = Math.ceil((txn.tokenValue ?? 0) * cancelRate);
      txn.rate = (txn.rate ?? 0) * cancelRate;
    }
  }

  /** Calculate token value for structured tokens */
  function calculateStructuredTokenValue(txn: InternalTxDoc) {
    if (!txn.tokenType) {
      txn.tokenValue = txn.rawAmount;
      return;
    }

    const { model, endpointTokenConfig, inputTokenCount } = txn;
    const etConfig = endpointTokenConfig ?? undefined;

    if (txn.tokenType === 'prompt') {
      const inputMultiplier = txMethods.getMultiplier({
        tokenType: 'prompt',
        model,
        endpointTokenConfig: etConfig,
        inputTokenCount,
      });
      const writeMultiplier =
        txMethods.getCacheMultiplier({
          cacheType: 'write',
          model,
          endpointTokenConfig: etConfig,
          inputTokenCount,
        }) ?? inputMultiplier;
      const readMultiplier =
        txMethods.getCacheMultiplier({
          cacheType: 'read',
          model,
          endpointTokenConfig: etConfig,
          inputTokenCount,
        }) ?? inputMultiplier;

      const inputAbs = Math.abs(txn.inputTokens ?? 0);
      const writeAbs = Math.abs(txn.writeTokens ?? 0);
      const write1hAbs = Math.min(Math.abs(txn.write1hTokens ?? 0), writeAbs);
      const write12hAbs = Math.min(Math.abs(txn.write12hTokens ?? 0), writeAbs - write1hAbs);
      const readAbs = Math.abs(txn.readTokens ?? 0);
      const write1hMultiplier =
        write1hAbs > 0
          ? (txMethods.getCacheMultiplier({
              cacheType: 'write1h',
              model,
              endpointTokenConfig: etConfig,
              inputTokenCount,
            }) ?? writeMultiplier)
          : writeMultiplier;

      /** Missing TTL pricing retains the existing write/input fallback. */
      const write12hMultiplier =
        write12hAbs > 0
          ? (txMethods.getCacheMultiplier({
              cacheType: 'write12h',
              model,
              endpointTokenConfig: etConfig,
              inputTokenCount,
            }) ?? writeMultiplier)
          : writeMultiplier;

      txn.rateDetail = {
        input: inputMultiplier,
        write: writeMultiplier,
        read: readMultiplier,
        ...(write1hAbs > 0 && { write1h: write1hMultiplier }),
        ...(write12hAbs > 0 && { write12h: write12hMultiplier }),
      };

      const totalPromptTokens = inputAbs + writeAbs + readAbs;
      const promptValue =
        inputAbs * Math.abs(inputMultiplier) +
        (writeAbs - write1hAbs - write12hAbs) * Math.abs(writeMultiplier) +
        write1hAbs * Math.abs(write1hMultiplier) +
        write12hAbs * Math.abs(write12hMultiplier) +
        readAbs * Math.abs(readMultiplier);

      txn.rate =
        totalPromptTokens > 0 ? promptValue / totalPromptTokens : Math.abs(inputMultiplier);

      txn.tokenValue = -(
        inputAbs * inputMultiplier +
        (writeAbs - write1hAbs - write12hAbs) * writeMultiplier +
        write1hAbs * write1hMultiplier +
        write12hAbs * write12hMultiplier +
        readAbs * readMultiplier
      );

      txn.rawAmount = -totalPromptTokens;
    } else if (txn.tokenType === 'completion') {
      const multiplier = txMethods.getMultiplier({
        tokenType: txn.tokenType,
        model,
        endpointTokenConfig: etConfig,
        inputTokenCount,
      });
      txn.rate = Math.abs(multiplier);
      txn.tokenValue = -Math.abs(txn.rawAmount ?? 0) * multiplier;
      txn.rawAmount = -Math.abs(txn.rawAmount ?? 0);
    }

    if (txn.context && txn.tokenType === 'completion' && txn.context === 'incomplete') {
      txn.tokenValue = Math.ceil((txn.tokenValue ?? 0) * cancelRate);
      txn.rate = (txn.rate ?? 0) * cancelRate;
      if (txn.rateDetail) {
        txn.rateDetail = Object.fromEntries(
          Object.entries(txn.rateDetail).map(([k, v]) => [k, v * cancelRate]),
        );
      }
    }
  }

  /**
   * Applies `incrementValue` to a user's balance, which never goes below zero.
   *
   * The write is guarded on whether the balance covers the cost, not on the exact value read: it
   * increments while the balance covers it and sets zero while it does not. Concurrent updates
   * therefore all commit, and only one that moves the balance across the cost between the read and
   * the write makes the attempt repeat. Plain operators keep it portable to engines without
   * pipeline updates. Always returns an IBalance or throws after exhausting retries.
   *
   * With a `debit` the same write notes its id and matches only while it is not there, so that
   * a debit whose answer was lost can be sent again until then and is applied once.
   *
   * With a `holdId` the same write lowers that reservation by what is spent, so that credits are
   * never both held and gone, and the result says what is still held. A reservation that has ended
   * changes nothing.
   */
  async function updateBalance({
    user,
    incrementValue,
    setValues,
    balanceConfig,
    debit,
    holdId,
  }: {
    user: string;
    incrementValue: number;
    setValues?: Omit<IBalanceUpdate, 'tokenCredits'>;
    balanceConfig?: TxData['balance'];
    debit?: IBalanceDebit;
    holdId?: string;
  }): Promise<BalanceDebitResult> {
    const remote = getRemoteCharges?.();
    if (remote) return remote.debit(user, -incrementValue, holdId);
    const Balance = mongoose.models.Balance as Model<IBalance>;
    const maxRetries = 10;
    let delay = 50;
    let lastError: Error | null = null;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        const record = await Balance.findOne({ user })
          .sort(oldestFirst)
          .select([...(debit ? ['+appliedDebits'] : []), ...(holdId ? ['+reservations'] : [])])
          .lean<IBalance & { _id: Types.ObjectId }>();
        if (!record) {
          await upsertBalanceRecord(
            user,
            {},
            initialDebitBalance(balanceConfig) ?? { tokenCredits: 0 },
          );
          continue;
        }

        const reservation = record.reservations?.find(({ id }) => id === holdId);
        const known = record.appliedDebits ?? [];
        if (debit && known.some(({ id }) => id === debit.id)) {
          return { ...record, ...(holdId && { held: reservation?.amount ?? 0 }) };
        }

        const { guard, update } = balanceWrite(record.tokenCredits, incrementValue, setValues);
        const note = debit && debitNote(debit, known, attempt === 1);
        const hold = holdNote(reservation, -incrementValue);
        const updated = await Balance.findOneAndUpdate(
          { _id: record._id, tokenCredits: guard, ...note?.guard, ...hold?.guard },
          {
            ...update,
            ...note?.update,
            ...hold?.update,
            ...(hold && { $inc: { ...update.$inc, ...hold.increments } }),
          },
          { returnDocument: 'after', ...hold?.options },
        ).lean<IBalance & { _id: Types.ObjectId }>();
        if (updated) {
          return { ...updated, ...(holdId && { held: hold?.left ?? reservation?.amount ?? 0 }) };
        }
        lastError = new Error(`Concurrency conflict for user ${user} on attempt ${attempt}.`);
      } catch (error) {
        logger.error(`[updateBalance] Error during attempt ${attempt} for user ${user}:`, error);
        lastError = error instanceof Error ? error : new Error(String(error));
      }

      if (attempt < maxRetries) {
        const jitter = Math.random() * delay * 0.5;
        await new Promise((resolve) => setTimeout(resolve, delay + jitter));
        delay = Math.min(delay * 2, 2000);
      }
    }

    logger.error(
      `[updateBalance] Balance change of ${incrementValue} credits was not applied for user ${user} after ${maxRetries} attempts.`,
    );
    throw (
      lastError ??
      new Error(
        `Failed to update balance for user ${user} after maximum retries due to persistent conflicts.`,
      )
    );
  }

  function isDuplicateKeyError(error: unknown): boolean {
    return error instanceof Error && 'code' in error && (error as { code: number }).code === 11000;
  }

  /** Every row that was not inserted is one with an id that is there already. */
  function isRecordedBefore(error: unknown): boolean {
    if (!(error instanceof mongoose.mongo.MongoBulkWriteError)) return false;
    const { writeErrors } = error;
    const failed = Array.isArray(writeErrors) ? writeErrors : [writeErrors];
    return failed.length > 0 && failed.every(({ code }) => code === 11000);
  }

  /**
   * Records the ledger transaction of an applied auto-refill, then clears its marker. The
   * transaction id is fixed when the refill is applied, so replaying a marker left by a failed or
   * interrupted attempt records the transaction at most once.
   */
  async function settleAutoRefill(
    balanceId: Types.ObjectId,
    user: Types.ObjectId,
    { transactionId, rawAmount, context }: IBalancePendingRefill,
  ): Promise<boolean> {
    try {
      const Transaction = mongoose.models.Transaction;
      const transaction = new Transaction({
        _id: transactionId,
        user,
        tokenType: 'credits',
        context: context ?? 'autoRefill',
        rawAmount,
      });
      calculateTokenValue(transaction);
      await transaction.save();
    } catch (error) {
      if (!isDuplicateKeyError(error)) {
        logger.error('[Balance.reserve] Failed to record auto-refill transaction', error);
        return false;
      }
    }

    try {
      const Balance = mongoose.models.Balance as Model<IBalance>;
      await Balance.updateOne(
        { _id: balanceId, 'pendingRefill.transactionId': transactionId },
        { $unset: { pendingRefill: 1 } },
      );
      return true;
    } catch (error) {
      logger.error('[Balance.reserve] Failed to clear recorded auto-refill', error);
      return false;
    }
  }

  /**
   * Applies a due auto-refill with a write fenced on every value the refill decision read, and
   * leaves a ledger marker in that same write. Returns false when the fence missed.
   */
  async function applyAutoRefill(
    record: IBalance & { _id: Types.ObjectId },
    now: Date,
  ): Promise<boolean> {
    const Balance = mongoose.models.Balance as Model<IBalance>;
    const reset = record.refillMode === 'reset';
    const credits = reset
      ? record.refillAmount
      : Math.max(0, (record.tokenCredits ?? 0) + record.refillAmount);
    const pendingRefill: IBalancePendingRefill = {
      transactionId: new mongoose.Types.ObjectId(),
      rawAmount: reset ? credits - (record.tokenCredits ?? 0) : record.refillAmount,
      ...(reset ? { context: 'balanceReset' as const } : {}),
    };
    const result = await Balance.updateOne(
      {
        _id: record._id,
        tokenCredits: record.tokenCredits ?? null,
        reservedCredits: record.reservedCredits ?? null,
        lastRefill: record.lastRefill ?? null,
        pendingRefill: null,
        autoRefillEnabled: record.autoRefillEnabled,
        refillAmount: record.refillAmount,
        refillMode: record.refillMode ?? null,
        refillIntervalValue: record.refillIntervalValue ?? null,
        refillIntervalUnit: record.refillIntervalUnit ?? null,
        refillAnchor: record.refillAnchor ?? null,
      },
      {
        $set: {
          tokenCredits: credits,
          lastRefill: now,
          allotment: record.refillAmount,
          allottedAt: now,
          pendingRefill,
        },
      },
    );
    if (result.matchedCount !== 1) {
      return false;
    }
    logger.debug('[Balance.reserve] Auto-refill applied', {
      user: record.user,
      rawAmount: record.refillAmount,
    });
    await settleAutoRefill(record._id, record.user, pendingRefill);
    return true;
  }

  /**
   * Removes reservations and their credits from the running total, one atomic update per
   * reservation sent as a single bulk write, so each is removed only while it is still held at the
   * amount read and the rest proceed when one has changed. With `expiredBy`, a reservation is
   * removed only while it is still expired at that instant, so one renewed after it was read
   * survives. Resolves to how many were removed.
   */
  async function removeReservations(
    filter: QueryFilter<IBalance>,
    reservations: Array<Pick<IBalanceReservation, 'id' | 'amount'>>,
    expiredBy?: Date,
  ): Promise<number> {
    const Balance = mongoose.models.Balance as Model<IBalance>;
    const expiry = expiredBy ? { expiresAt: { $lte: expiredBy } } : {};
    const removals: AnyBulkWriteOperation<IBalance>[] = reservations.map(({ id, amount }) => ({
      updateOne: {
        filter: { ...filter, reservations: { $elemMatch: { id, amount, ...expiry } } },
        update: { $pull: { reservations: { id } }, $inc: { reservedCredits: -amount } },
      },
    }));
    const { matchedCount } = await tenantSafeBulkWrite(
      Balance,
      removals as AnyBulkWriteOperation[],
      { ordered: false },
    );
    return matchedCount;
  }

  /**
   * Applies `fields` to the user's balance record, creating the record when the user has none.
   * A created record is keyed by the user id, so creators racing on a missing record converge on
   * one document instead of each inserting their own; `insertOnly` applies only on creation.
   */
  async function upsertBalanceRecord(
    user: string,
    fields: IBalanceUpdate,
    insertOnly: IBalanceUpdate = {},
  ): Promise<IBalance | null> {
    const Balance = mongoose.models.Balance as Model<IBalance>;
    const { user: _fieldsUser, ...set } = fields;
    const setOnInsert = Object.fromEntries(
      Object.entries(insertOnly).filter(([key]) => key !== 'user' && !(key in set)),
    );
    const updatesExisting = Object.keys(set).length > 0;

    const existing = updatesExisting
      ? await Balance.findOneAndUpdate(
          { user },
          { $set: set },
          { returnDocument: 'after', sort: oldestFirst },
        ).lean<IBalance>()
      : await Balance.findOne({ user })
          .sort(oldestFirst)
          .lean<IBalance & { _id: Types.ObjectId }>();
    if (existing) {
      return existing;
    }

    const create = () =>
      Balance.findOneAndUpdate(
        { _id: user },
        { ...(updatesExisting ? { $set: set } : {}), $setOnInsert: { ...setOnInsert, user } },
        { upsert: true, returnDocument: 'after' },
      ).lean<IBalance & { _id: Types.ObjectId }>();
    try {
      return await create();
    } catch (error) {
      if (!isDuplicateKeyError(error)) {
        throw error;
      }
      return create();
    }
  }

  /**
   * Admits one request against the credits that in-flight requests have not reserved, and holds
   * its amount until released or expired.
   *
   * Admission is one conditional `$push`/`$inc`: it matches only while `tokenCredits` is at least
   * the value read and `reservedCredits` still leaves room for the amount, so concurrent
   * admissions of a funded balance all commit, and an admission that lost the credits re-reads.
   * A due auto-refill is applied first by its own fenced write, at most once per admission, so a
   * refill interval that is due again the instant it is applied still refills once. Reset mode
   * replaces the allowance whenever due, even before exhaustion, while retaining reservations.
   * Returns null
   * when the user has no balance record and no `initialBalance` was given.
   */
  async function reserveBalance({
    user,
    reservationId,
    amount,
    expiresAt,
    initialBalance,
    refillPolicy,
  }: BalanceReservationRequest): Promise<BalanceReservationResult | null> {
    const remote = getRemoteCharges?.();
    if (remote) return remote.reserve({ user, reservationId, amount, expiresAt });
    const Balance = mongoose.models.Balance as Model<IBalance>;
    let delay = 10;
    let refilled = false;

    for (let attempt = 1; attempt <= maxReservationAttempts; attempt++) {
      const record = await Balance.findOne({ user })
        .sort(oldestFirst)
        .select('+reservations +reservedCredits +pendingRefill')
        .lean<IBalance & { _id: Types.ObjectId }>();
      if (!record) {
        if (!initialBalance) {
          return null;
        }
        await upsertBalanceRecord(user, {}, initialBalance);
        continue;
      }

      if (
        refillPolicy != null &&
        (record.autoRefillEnabled !== refillPolicy.autoRefillEnabled ||
          (refillPolicy.autoRefillEnabled === true &&
            ((record.refillMode ?? 'add') !== (refillPolicy.refillMode ?? 'add') ||
              record.refillAmount !== refillPolicy.refillAmount ||
              record.refillIntervalValue !== refillPolicy.refillIntervalValue ||
              record.refillIntervalUnit !== refillPolicy.refillIntervalUnit ||
              (record.refillAnchor ?? null) !== (refillPolicy.refillAnchor ?? null))))
      ) {
        await upsertBalanceRecord(user, refillPolicy);
        continue;
      }

      const now = new Date();
      const refillSettled =
        record.pendingRefill == null ||
        (await settleAutoRefill(record._id, record.user, record.pendingRefill));

      const expired = (record.reservations ?? []).filter(
        (reservation) => reservation.expiresAt <= now,
      );
      if (expired.length > 0) {
        await removeReservations({ _id: record._id }, expired, now);
        continue;
      }

      const credits = record.tokenCredits ?? 0;
      const balance = credits - (record.reservedCredits ?? 0);
      /** Held by an earlier try whose answer was lost. */
      const earlier = record.reservations?.find(({ id }) => id === reservationId);
      if (earlier) return { reserved: true, balance: balance + earlier.amount };
      if (
        refillSettled &&
        !refilled &&
        (record.refillMode === 'reset' || balance - amount <= 0) &&
        isBalanceRefillDue(record, now)
      ) {
        refilled = await applyAutoRefill(record, now);
        continue;
      }

      const reserved = balance >= amount;
      if (!reserved || !(amount > 0)) {
        return { reserved, balance };
      }

      const held = Math.ceil(amount);
      let result: Awaited<ReturnType<typeof Balance.updateOne>>;
      try {
        result = await Balance.updateOne(
          {
            _id: record._id,
            tokenCredits: { $gte: credits },
            'reservations.id': { $ne: reservationId },
            $or: [
              { reservedCredits: { $lte: credits - amount } },
              { reservedCredits: { $exists: false } },
            ],
          },
          {
            $push: { reservations: { id: reservationId, amount: held, expiresAt } },
            $inc: { reservedCredits: held },
          },
        );
      } catch (error) {
        /** The write may have committed before its acknowledgement was lost; the caller never
         * receives a handle to release it, so remove it here rather than leave it to expire. */
        await removeReservations({ _id: record._id }, [{ id: reservationId, amount: held }]).catch(
          (cleanupError) => {
            logger.error('[Balance.reserve] Failed to remove an unacknowledged reservation', {
              user,
              error: cleanupError,
            });
          },
        );
        throw error;
      }
      if (result.matchedCount === 1) {
        return { reserved, balance };
      }

      if (attempt < maxReservationAttempts) {
        await new Promise((resolve) => setTimeout(resolve, delay + Math.random() * delay));
        delay = Math.min(delay * 2, 500);
      }
    }

    throw new Error(`Balance reservation for user ${user} exceeded its retry bound.`);
  }

  /** Extends an in-flight reservation's expiry; a reservation already released or pruned stays gone. */
  async function renewBalanceReservation({
    user,
    reservationId,
    expiresAt,
  }: BalanceReservationRenewal): Promise<void> {
    const remote = getRemoteCharges?.();
    if (remote) return remote.renew({ user, reservationId, expiresAt });
    const Balance = mongoose.models.Balance as Model<IBalance>;
    await Balance.updateOne(
      { user, 'reservations.id': reservationId },
      { $set: { 'reservations.$[held].expiresAt': expiresAt } },
      { arrayFilters: [{ 'held.id': reservationId }] },
    );
  }

  /**
   * Gives an in-flight reservation to another holder, under a new id and expiry. Resolves to
   * `false` when it was released, pruned or taken over before.
   */
  async function takeBalanceReservation({
    user,
    reservationId,
    nextId,
    expiresAt,
  }: BalanceReservationTransfer): Promise<boolean> {
    const remote = getRemoteCharges?.();
    if (remote) return remote.take({ user, reservationId, nextId, expiresAt });
    const Balance = mongoose.models.Balance as Model<IBalance>;
    const { matchedCount } = await Balance.updateOne(
      { user, 'reservations.id': reservationId },
      { $set: { 'reservations.$[held].id': nextId, 'reservations.$[held].expiresAt': expiresAt } },
      { arrayFilters: [{ 'held.id': reservationId }] },
    );
    if (matchedCount === 1) return true;
    /** Taken by an earlier try whose answer was lost. */
    return (await Balance.exists({ user, 'reservations.id': nextId })) != null;
  }

  /**
   * Releases an in-flight reservation; releasing an unknown or already pruned id is a no-op.
   * Charges of the run may have lowered it, so when it is not held at `amount` any more, what it
   * holds now is read and released. It is never raised, so naming less than it holds frees nothing.
   */
  async function releaseBalanceReservation({
    user,
    reservationId,
    amount,
  }: BalanceReservationRelease): Promise<void> {
    if (!(amount > 0)) {
      return;
    }
    const remote = getRemoteCharges?.();
    if (remote) return remote.release({ user, reservationId, amount });
    let held = Math.ceil(amount);
    for (let attempt = 1; attempt <= maxReservationAttempts; attempt++) {
      if ((await removeReservations({ user }, [{ id: reservationId, amount: held }])) > 0) return;
      const Balance = mongoose.models.Balance as Model<IBalance>;
      const record = await Balance.findOne({ user, 'reservations.id': reservationId })
        .select('+reservations')
        .lean<IBalance>();
      const current = record?.reservations?.find(({ id }) => id === reservationId);
      if (!current || current.amount > held) return;
      held = current.amount;
    }
    throw new Error(`Balance reservation of user ${user} was not released.`);
  }

  /**
   * The run's key is noted here, because only this process has the run's context. Each row gets
   * its id here as well, so that sending it again records nothing twice.
   */
  async function recordRemotely(
    remote: RemoteCharges,
    user: string,
    docs: RemoteTransaction[],
  ): Promise<void> {
    const stamped = docs.map((doc) => ({
      ...doc,
      _id: String(doc._id ?? new mongoose.Types.ObjectId()),
    }));
    stamped.forEach(stampKey);
    await remote.record(user, stamped);
  }

  /** Writes one computed transaction. */
  async function record(transaction: HydratedDocument<ITransaction>): Promise<void> {
    const remote = getRemoteCharges?.();
    if (!remote) {
      await transaction.save();
      return;
    }
    const { user, _id, ...doc } = transaction.toObject();
    await recordRemotely(remote, String(user), [{ ...doc, _id: String(_id) }]);
  }

  /**
   * Creates a transaction and updates the balance.
   */
  async function createTransaction(_txData: TxData): Promise<TransactionResult | undefined> {
    const { balance, transactions, ...txData } = _txData;
    if (txData.rawAmount != null && isNaN(txData.rawAmount)) {
      return;
    }

    if (transactions?.enabled === false) {
      return;
    }

    const Transaction = mongoose.models.Transaction;
    const transaction = new Transaction(txData);
    transaction.endpointTokenConfig = txData.endpointTokenConfig;
    transaction.inputTokenCount = txData.inputTokenCount;
    calculateTokenValue(transaction);

    await record(transaction);
    if (!balance?.enabled) {
      return;
    }

    const incrementValue = transaction.tokenValue as number;
    const balanceResponse = await updateBalance({
      user: transaction.user as string,
      incrementValue,
      balanceConfig: transaction.tokenType === 'credits' ? undefined : balance,
    });

    return {
      rate: transaction.rate as number,
      user: transaction.user.toString() as string,
      balance: balanceResponse.tokenCredits,
      [transaction.tokenType as string]: incrementValue,
    } as TransactionResult;
  }

  /**
   * Creates a structured transaction and updates the balance.
   */
  async function createStructuredTransaction(
    _txData: TxData,
  ): Promise<TransactionResult | undefined> {
    const { balance, transactions, ...txData } = _txData;
    if (transactions?.enabled === false) {
      return;
    }

    const Transaction = mongoose.models.Transaction;
    const transaction = new Transaction(txData);
    transaction.endpointTokenConfig = txData.endpointTokenConfig;
    transaction.inputTokenCount = txData.inputTokenCount;
    transaction.write1hTokens = txData.write1hTokens;
    transaction.write12hTokens = txData.write12hTokens;

    calculateStructuredTokenValue(transaction);

    await record(transaction);

    if (!balance?.enabled) {
      return;
    }

    const incrementValue = transaction.tokenValue as number;

    const balanceResponse = await updateBalance({
      user: transaction.user as string,
      incrementValue,
      balanceConfig: transaction.tokenType === 'credits' ? undefined : balance,
    });

    return {
      rate: transaction.rate as number,
      user: transaction.user.toString() as string,
      balance: balanceResponse.tokenCredits,
      [transaction.tokenType as string]: incrementValue,
    } as TransactionResult;
  }

  /**
   * Queries and retrieves transactions based on a given filter.
   */
  async function getTransactions(filter: QueryFilter<ITransaction>): Promise<ITransaction[]> {
    try {
      const Transaction = mongoose.models.Transaction;
      return await Transaction.find(filter).lean<ITransaction[]>();
    } catch (error) {
      logger.error('Error querying transactions:', error);
      throw error;
    }
  }

  /**
   * Retrieves a user's balance record. With `includeReservedCredits`, `reservedCredits` is the
   * total of the reservations that have not expired, so a reservation left by a crashed request
   * stops counting at its expiry even before a reservation write prunes it. A due reset is
   * applied before returning the reading; inactive periods do not accumulate allowances.
   */
  async function findBalanceByUser(
    user: string,
    options?: { includeReservedCredits?: boolean; applyReset?: boolean },
  ): Promise<IBalance | null> {
    const Balance = mongoose.models.Balance as Model<IBalance>;
    const read = () =>
      Balance.findOne({ user })
        .sort(oldestFirst)
        .select(options?.includeReservedCredits ? '+reservations +pendingRefill' : '+pendingRefill')
        .lean<IBalance & { _id: Types.ObjectId }>();
    let record = await read();
    if (!record) {
      return null;
    }
    if (
      options?.applyReset !== false &&
      record.refillMode === 'reset' &&
      (record.pendingRefill != null || isBalanceRefillDue(record, new Date()))
    ) {
      // Reuse the fenced admission path without holding any credits for a balance read.
      await reserveBalance({ user, reservationId: '', amount: 0, expiresAt: new Date() });
      record = await read();
      if (!record) {
        return null;
      }
    }
    const now = new Date();
    const { reservations, reservedCredits: _held, pendingRefill: _pending, ...balance } = record;
    if (!options?.includeReservedCredits) {
      return balance as IBalance;
    }
    const reservedCredits = (reservations ?? []).reduce(
      (sum, reservation) => (reservation.expiresAt > now ? sum + reservation.amount : sum),
      0,
    );
    return { ...balance, reservedCredits } as IBalance;
  }

  /** Upserts balance fields for a user; `insertOnly` fields apply only when the record is created. */
  async function upsertBalanceFields(
    user: string,
    fields: IBalanceUpdate,
    insertOnly?: IBalanceUpdate,
  ): Promise<IBalance | null> {
    const record = await upsertBalanceRecord(user, fields, insertOnly);
    if (record?.refillMode === 'reset' && isBalanceRefillDue(record, new Date())) {
      return findBalanceByUser(user);
    }
    return record;
  }

  /** Deletes transactions matching a filter. */
  async function deleteTransactions(
    filter: QueryFilter<ITransaction>,
  ): Promise<import('mongodb').DeleteResult> {
    const Transaction = mongoose.models.Transaction;
    return Transaction.deleteMany(filter);
  }

  async function deleteBalancesForUser(userId: string) {
    return deleteBalances({ user: new mongoose.Types.ObjectId(userId) });
  }

  /** Deletes balance records matching a filter. */
  async function deleteBalances(
    filter: QueryFilter<IBalance>,
  ): Promise<import('mongodb').DeleteResult> {
    const Balance = mongoose.models.Balance as Model<IBalance>;
    return Balance.deleteMany(filter);
  }

  /** Rejects when the rows could not be written; the caller says what was not charged. */
  async function bulkInsertTransactions(docs: TransactionData[]): Promise<void> {
    if (!docs.length) {
      return;
    }
    const remote = getRemoteCharges?.();
    if (remote) {
      const [{ user }] = docs;
      if (docs.some((doc) => doc.user !== user)) {
        throw new Error('The transactions of one charge must name one user');
      }
      return await recordRemotely(remote, user, docs);
    }
    const Transaction = mongoose.models.Transaction;
    if (!docs.every(({ _id }) => _id)) {
      await Transaction.insertMany(docs);
      return;
    }
    try {
      /** Unordered, so that a row recorded before does not keep the others out. */
      await Transaction.insertMany(docs, { ordered: false, throwOnValidationError: true });
    } catch (error) {
      if (!isRecordedBefore(error)) throw error;
    }
  }

  /**
   * Aggregates per-user spend (the negative, debit portion of `tokenValue`) over an
   * optional date range, sorted highest-spend first. Credits/refills (positive
   * `tokenValue`) are excluded — this reports cost, not net balance change.
   */
  async function getUserUsageSummary({
    startDate,
    endDate,
    limit,
    offset,
  }: {
    startDate?: Date;
    endDate?: Date;
    limit: number;
    offset: number;
  }): Promise<UserUsageSummaryResult> {
    const Transaction = mongoose.models.Transaction;
    const createdAt: { $gte?: Date; $lte?: Date } = {};
    if (startDate) {
      createdAt.$gte = startDate;
    }
    if (endDate) {
      createdAt.$lte = endDate;
    }

    const partition = tenantPartitionFilter('getUserUsageSummary');
    const match: Record<string, unknown> = { ...partition, tokenValue: { $lt: 0 } };
    if (startDate || endDate) {
      match.createdAt = createdAt;
    }

    const [result] = await Transaction.aggregate([
      { $match: match },
      {
        $group: {
          _id: '$user',
          totalCost: { $sum: { $abs: '$tokenValue' } },
          transactionCount: { $sum: 1 },
        },
      },
      { $sort: { totalCost: -1, _id: 1 } },
      {
        $facet: {
          items: [
            { $skip: offset },
            { $limit: limit },
            {
              $lookup: {
                from: 'users',
                pipeline: [{ $match: partition }, { $project: { name: 1, email: 1 } }],
                localField: '_id',
                foreignField: '_id',
                as: 'userDoc',
              },
            },
            { $unwind: { path: '$userDoc', preserveNullAndEmptyArrays: true } },
            {
              $project: {
                _id: 0,
                user: { $toString: '$_id' },
                name: '$userDoc.name',
                email: '$userDoc.email',
                totalCost: 1,
                transactionCount: 1,
              },
            },
          ],
          totalCount: [{ $count: 'count' }],
        },
      },
    ]);

    return {
      items: (result?.items ?? []) as UserUsageSummaryItem[],
      total: result?.totalCount?.[0]?.count ?? 0,
    };
  }

  /** Null also matches legacy missing credit; a miss must never upsert or restore spent credit. */
  async function initializeNullBalance(
    user: string,
    { tokenCredits, sync }: { tokenCredits: number; sync?: IBalanceUpdate },
  ): Promise<IBalance | null> {
    const Balance = mongoose.models.Balance as Model<IBalance>;
    return Balance.findOneAndUpdate(
      { user, tokenCredits: null },
      { $set: { tokenCredits, ...(sync && Object.keys(sync).length > 0 ? sync : {}) } },
      { returnDocument: 'after', sort: oldestFirst },
    ).lean<IBalance & { _id: Types.ObjectId }>();
  }

  return {
    initializeNullBalance,
    updateBalance,
    bulkInsertTransactions,
    findBalanceByUser,
    upsertBalanceFields,
    getTransactions,
    deleteTransactions,
    deleteBalancesForUser,
    deleteBalances,
    createTransaction,
    reserveBalance,
    renewBalanceReservation,
    takeBalanceReservation,
    releaseBalanceReservation,
    createStructuredTransaction,
    getUserUsageSummary,
  };
}

export type TransactionMethods = ReturnType<typeof createTransactionMethods>;
